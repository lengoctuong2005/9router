/**
 * Capacity Adapter — global fallback pools of models per input-modality capability
 * (vision / pdf / audioInput / videoInput).
 *
 * The pool models are appended as extra fallback candidates behind whatever models
 * were already going to be tried (a combo's members, or a single target model).
 * combo.js's existing reorderByCapabilities then floats a capable pool model to the
 * front only when none of the original models can handle the request — so this
 * never overrides a combo that already has a member covering the capability.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { redactSecretsInValue, redactSecretText } from "../utils/secretRedactor.js";

const CAPABILITY_KEYS = ["vision", "pdf", "audioInput", "videoInput"];
const HARD_CAPS = new Set(CAPABILITY_KEYS);
const DEFAULT_FALLBACK_MODEL = "oc/mimo-v2.6-flash-free";
const upgradeLegacyModel = (m) => (m === "oc/mimo-v2.5-free" ? DEFAULT_FALLBACK_MODEL : m);

// Normalize a capability entry to { enabled, roundRobin, models }. Backward-compat:
// accept the legacy array form [{model, enabled}] (treated as enabled, fallback).
function normalizeCapEntry(entry) {
  if (Array.isArray(entry)) {
    return { enabled: true, roundRobin: false, models: entry.map((e) => upgradeLegacyModel(e?.model || e)).filter(Boolean) };
  }
  if (entry && typeof entry === "object") {
    return {
      enabled: entry.enabled !== false,
      roundRobin: !!entry.roundRobin,
      models: Array.isArray(entry.models) ? entry.models.map(upgradeLegacyModel).filter(Boolean) : [],
    };
  }
  return { enabled: false, roundRobin: false, models: [] };
}

// Resolve one capability's full config. Enabled pools with no models fall back
// to DEFAULT_FALLBACK_MODEL so the toggle is never a no-op.
export function getCapacityAdapterConfig(cap, settings) {
  const entry = normalizeCapEntry(settings?.capacityAdapter?.[cap]);
  if (entry.enabled && entry.models.length === 0) {
    return { ...entry, models: [DEFAULT_FALLBACK_MODEL] };
  }
  return entry;
}

// Flatten enabled models across all capability pools, in priority order, deduped.
export function getCapacityAdapterModels(settings) {
  const seen = new Set();
  const models = [];
  for (const cap of CAPABILITY_KEYS) {
    const { enabled, models: pool } = getCapacityAdapterConfig(cap, settings);
    if (!enabled) continue;
    for (const m of pool) {
      if (!seen.has(m)) {
        seen.add(m);
        models.push(m);
      }
    }
  }
  return models;
}

// Strategy for a capability: "round-robin" when enabled+roundRobin, else "fallback".
export function getCapacityAdapterStrategy(cap, settings) {
  const { enabled, roundRobin } = getCapacityAdapterConfig(cap, settings);
  return enabled && roundRobin ? "round-robin" : "fallback";
}

// Strategy from the request's required capabilities: picks the first capability
// whose adapter pool is enabled and can satisfy a hard requirement.
export function getActiveAdapterStrategy(requiredCapabilities, settings) {
  const hard = [...(requiredCapabilities || [])].filter((c) => HARD_CAPS.has(c));
  for (const cap of hard) {
    const { enabled, models } = getCapacityAdapterConfig(cap, settings);
    if (!enabled || models.length === 0) continue;
    return getCapacityAdapterStrategy(cap, settings);
  }
  return "fallback";
}

function modelSatisfies(modelStr, requiredHard) {
  const slash = modelStr.indexOf("/");
  const provider = slash > 0 ? modelStr.slice(0, slash) : "";
  const model = slash > 0 ? modelStr.slice(slash + 1) : modelStr;
  const caps = getCapabilitiesForModel(provider, model);
  return requiredHard.every((c) => caps[c] === true);
}

// Prepend capacity-adapter models as priority candidates when NONE of the
// original models (combo members, or the single target model) can satisfy the
// request's required capabilities. Adapter models go FIRST (priority); the
// original models follow as fallback. Leaves `models` untouched when the
// original list already covers it (combo.js's reorderByCapabilities handles
// that case via autoSwitch).
export function augmentModelsWithCapacityAdapter(models, requiredCapabilities, settings) {
  const hard = [...(requiredCapabilities || [])].filter((c) => HARD_CAPS.has(c));
  if (hard.length === 0 || !Array.isArray(models) || models.length === 0) return models;
  if (models.some((m) => modelSatisfies(m, hard))) return models;

  const pool = getCapacityAdapterModels(settings).filter((m) => !models.includes(m) && modelSatisfies(m, hard));
  if (pool.length === 0) return models;
  return [...pool, ...models];
}

const CHARS_PER_TOKEN = 4; // rough estimate; avoids pulling in a tokenizer dependency
const HEAD_KEEP = 6;      // messages after system kept verbatim before dropping the middle

function blockLength(content) {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    return content.reduce((sum, b) => sum + (typeof b?.text === "string" ? b.text.length : 50), 0);
  }
  return 0;
}

// Trim history to fit a (possibly smaller) context window by dropping the MIDDLE.
// Preserves: all system/instruction messages (head), and the trailing user run
// carrying the media the switch happened for (tail). Older middle turns between
// the head instructions and the current turn are dropped first.
const BRIDGE_PREFIX = "[CONTEXT_SUMMARY_BRIDGE]";
const GOAL_RE = /\b(?:goal|objective|want to|need to|please|implement|fix|add|create|build|refactor|update|investigate|migrate|support)\b/i;
const DECISION_RE = /\b(?:decided|decision|chose|chosen|will use|using|approach|switched to|agreed|selected|keep|preserve)\b/i;
const ERROR_RE = /\b(?:error|exception|failed|failure|enoent|eacces|econnrefused|typeerror|referenceerror|syntaxerror|timeout|crash|fatal|panic)\b/i;
const FILE_PATH_RE = /(?:^|[\s`"'(])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10})(?=$|[\s`"'),:;])|\b([A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|py|sh|yml|yaml|sql|css|html))\b/g;

function extractTurnText(msg) {
  if (!msg) return "";
  if (typeof msg === "string") return msg;
  const parts = [];
  const content = msg.content ?? msg.parts;
  if (typeof content === "string") {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block) continue;
      if (typeof block === "string") parts.push(block);
      else if (typeof block.text === "string") parts.push(block.text);
      else if (typeof block.content === "string") parts.push(block.content);
      else if (block.functionCall?.name) parts.push(`${block.functionCall.name}(${JSON.stringify(block.functionCall.args || {})})`);
      else if (block.functionResponse?.name) parts.push(`${block.functionResponse.name}: ${JSON.stringify(block.functionResponse.response || {})}`);
      else if (block.name) parts.push(`${block.name}(${JSON.stringify(block.input || {})})`);
    }
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc?.function?.name) parts.push(`${tc.function.name}(${tc.function.arguments || ""})`);
    }
  }
  return parts.join("\n");
}

function pushUnique(arr, val, limit, maxLen) {
  if (arr.length >= limit || !val) return;
  const cleaned = redactSecretText(String(val)).replace(/\s+/g, " ").trim().slice(0, maxLen);
  if (cleaned && !arr.includes(cleaned)) arr.push(cleaned);
}

function extractStructuredSummary(dropped, archiveRef) {
  const goals = [];
  const decisions = [];
  const filesTouched = [];
  const errorsObserved = [];

  for (const msg of dropped) {
    const role = msg?.role;
    const text = extractTurnText(msg);
    if (!text) continue;

    for (const match of text.matchAll(FILE_PATH_RE)) {
      pushUnique(filesTouched, match[1] || match[2], 12, 100);
    }

    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (ERROR_RE.test(line)) pushUnique(errorsObserved, line, 5, 140);
      if ((role === "user" || !role) && GOAL_RE.test(line)) pushUnique(goals, line, 5, 120);
      if ((role === "assistant" || role === "model") && DECISION_RE.test(line)) pushUnique(decisions, line, 5, 120);
    }

    if (role === "user" && goals.length === 0 && lines[0]) {
      pushUnique(goals, lines[0], 5, 120);
    }

    const content = msg?.content ?? msg?.parts;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.is_error && typeof block.content === "string") {
          pushUnique(errorsObserved, block.content, 5, 140);
        }
      }
    }
  }

  return {
    goals,
    decisions,
    filesTouched,
    errorsObserved,
    droppedTurns: dropped.length,
    archiveRef,
  };
}

function archiveDroppedTurns(dropped, opts) {
  try {
    const turns = redactSecretsInValue(dropped);
    const digest = createHash("sha256").update(JSON.stringify(turns)).digest("hex");
    const payload = {
      version: 1,
      digest,
      createdAt: new Date().toISOString(),
      droppedTurns: turns.length,
      turns,
    };

    if (typeof opts?.archiveMiddleTurns === "function") {
      const res = opts.archiveMiddleTurns(payload);
      if (typeof res?.then === "function") {
        res.catch(() => {});
        return `sha256:${digest.slice(0, 24)}`;
      }
      if (typeof res === "string" && res) return res;
      if (res && typeof res === "object") {
        const ref = res.archiveRef || res.ref || res.path;
        if (typeof ref === "string" && ref) return ref;
      }
      return `sha256:${digest.slice(0, 24)}`;
    }

    const shadowRoot = process.env.NINEROUTER_SHADOW_ROOT;
    const dataDir = process.env.DATA_DIR;
    const archiveDir = shadowRoot
      ? path.join(shadowRoot, "summary-bridges")
      : dataDir
        ? path.join(dataDir, "shadow-backup", "summary-bridges")
        : null;

    if (!archiveDir) return null;

    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    const archivePath = path.join(archiveDir, `${digest.slice(0, 24)}.json`);
    fs.writeFileSync(archivePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    return archivePath;
  } catch {
    return null;
  }
}

function fitBridgeToBudget(summary, maxChars) {
  if (maxChars < BRIDGE_PREFIX.length) return null;
  const format = (obj) => `${BRIDGE_PREFIX}${JSON.stringify(obj)}`;
  let candidate = format(summary);
  if (candidate.length <= maxChars) return candidate;

  const trimmed = {
    goals: [...summary.goals],
    decisions: [...summary.decisions],
    filesTouched: [...summary.filesTouched],
    errorsObserved: [...summary.errorsObserved],
    droppedTurns: summary.droppedTurns,
    archiveRef: summary.archiveRef,
  };

  for (const field of ["errorsObserved", "decisions", "filesTouched", "goals"]) {
    while (trimmed[field].length > 0) {
      trimmed[field].pop();
      candidate = format(trimmed);
      if (candidate.length <= maxChars) return candidate;
    }
  }

  if (trimmed.archiveRef !== null) {
    trimmed.archiveRef = null;
    candidate = format(trimmed);
    if (candidate.length <= maxChars) return candidate;
  }

  const minimal = format({ droppedTurns: summary.droppedTurns });
  if (minimal.length <= maxChars) return minimal;

  return BRIDGE_PREFIX;
}

export function stripHistoryForContext(body, contextWindow, opts = {}) {
  const key = Array.isArray(body.messages) ? "messages"
    : Array.isArray(body.input) ? "input"
    : Array.isArray(body.contents) ? "contents"
    : null;
  if (!key) return body;
  const arr = body[key];
  if (!arr || arr.length === 0) return body;

  const isSystem = (r) => r === "system" || r === "developer";
  const systemMsgs = arr.filter((m) => isSystem(m?.role));
  const rest = arr.filter((m) => !isSystem(m?.role));
  if (rest.length === 0) return body;

  const isAssistant = (r) => r === "assistant" || r === "model";
  let i = rest.length - 1;
  while (i >= 0 && !isAssistant(rest[i]?.role)) i--;
  const tail = rest.slice(i + 1);          // current user turn (has media) — always kept
  const older = rest.slice(0, i + 1);      // everything before it
  if (older.length === 0) return body;

  const contentOf = (m) => m.content ?? m.parts;
  // Cap at 80% of the adapter model's context window — leaves room for the response.
  const budgetChars = (contextWindow || 200000) * 0.8 * CHARS_PER_TOKEN;

  // Prefer keeping the first HEAD_KEEP messages (initial instructions/context) verbatim;
  // only trim further if even that exceeds the adapter model's context window.
  const headKept = older.slice(0, HEAD_KEEP);
  let total = systemMsgs.concat(headKept, tail).reduce((s, m) => s + blockLength(contentOf(m)), 0);

  // If head + tail overflow, drop head turns from the end (closest to middle) first.
  let head = headKept;
  while (total > budgetChars && head.length > 0) {
    const dropped = head.pop();
    total -= blockLength(contentOf(dropped));
  }

  if (head.length === older.length) return body;

  const reserveForBridge = Math.min(240, Math.floor(budgetChars * 0.25));
  while (head.length > 0 && total + reserveForBridge > budgetChars && budgetChars >= reserveForBridge * 2) {
    const extra = head.pop();
    total -= blockLength(contentOf(extra));
  }

  const droppedTurns = older.slice(head.length);
  const archiveRef = archiveDroppedTurns(droppedTurns, opts);
  const summary = extractStructuredSummary(droppedTurns, archiveRef);
  const available = Math.max(0, Math.floor(budgetChars - total));
  const bridgeText = fitBridgeToBudget(summary, available);

  if (!bridgeText) {
    return { ...body, [key]: [...systemMsgs, ...head, ...tail] };
  }

  const bridgeMsg = key === "contents"
    ? { role: "user", parts: [{ text: bridgeText }] }
    : { role: "user", content: bridgeText };

  return { ...body, [key]: [...systemMsgs, ...head, bridgeMsg, ...tail] };
}

// Wrap a handleSingleModel callback so calls to a capacity-adapter model strip
// history to fit its context window first. No-op passthrough when the pool is empty.
export function withCapacityAdapterStripping(handleSingleModel, adapterModels, opts = {}) {
  const adapterSet = new Set(adapterModels);
  if (adapterSet.size === 0) return handleSingleModel;
  return (body, modelStr, ...rest) => {
    if (adapterSet.has(modelStr)) {
      const slash = modelStr.indexOf("/");
      const provider = slash > 0 ? modelStr.slice(0, slash) : "";
      const model = slash > 0 ? modelStr.slice(slash + 1) : modelStr;
      const { contextWindow } = getCapabilitiesForModel(provider, model);
      body = stripHistoryForContext(body, contextWindow, opts);
    }
    return handleSingleModel(body, modelStr, ...rest);
  };
}
