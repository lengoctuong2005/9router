/**
 * Shared combo (model combo) handling with fallback support
 */

import { checkFallbackError, formatRetryAfter } from "./accountFallback.js";
import { classifyClaudeError } from "../utils/claudeCloaking.js";
import { unavailableResponse } from "../utils/error.js";
import { CAPABILITY_TIER, createCapabilityRanker } from "./capacityAdapter.js";
import { parseModel } from "./model.js";
import { extractTextContent } from "../translator/formats/gemini.js";
import {
  peekStreamForContent,
  reconstructStream,
  isNoRetryFinish,
  createStitchingStream,
  buildContinuationBody,
  raceHedgedCandidates,
} from "./emptyFailover.js";
import {
  classifyTaskGravity,
  detectSideChannelDownshift,
  detectTaskPhase,
  getGearboxUpshiftState,
  recordGearboxOutcome,
  resolveSlaClass,
  selectGearboxModels,
  selectSlaAwareModels,
} from "./gearbox.js";
import { rankModelsWithBandit, recordBanditOutcome } from "./banditRouter.js";
import { FORMATS } from "../translator/formats.js";
import {
  getStickyComboModel,
  setStickyComboModel,
  clearStickyComboSession,
  orderModelsByChoice,
} from "./systemoneRouter.js";
import { handleFusionAgenticChat } from "./fusionAgentic.js";
import { getCachedOrExecute, buildRequestDedupKey } from "./localDedupCache.js";

const COMBO_CB_FAILURE_THRESHOLD = 3;
const COMBO_CB_WINDOW_MS = 60_000;
const COMBO_CB_TIERS_MS = [300_000, 900_000, 1_800_000];
const COMBO_CB_PROBE_LEASE_MS = 60_000;

function getComboCircuitMap() {
  return (globalThis._9routerComboModelCircuit ??= new Map());
}

export function peekComboModelCircuit(modelKey, now = Date.now()) {
  if (!modelKey) return { skip: false, state: "closed", halfOpen: false };
  const entry = getComboCircuitMap().get(modelKey);
  if (!entry) return { skip: false, state: "closed", halfOpen: false };
  if (entry.openUntil > now) {
    return { skip: true, state: "open", halfOpen: false, openUntil: entry.openUntil, tier: entry.tier };
  }
  if (entry.openUntil > 0 && entry.openUntil <= now) {
    if (entry.probingUntil > now) {
      return { skip: true, state: "probing", halfOpen: false, probingUntil: entry.probingUntil, tier: entry.tier };
    }
    return { skip: false, state: "half-open", halfOpen: true, tier: entry.tier };
  }
  return { skip: false, state: "closed", halfOpen: false };
}

export function checkComboModelCircuit(modelKey, now = Date.now()) {
  if (!modelKey) return { skip: false, state: "closed", halfOpen: false };
  const entry = getComboCircuitMap().get(modelKey);
  if (!entry) return { skip: false, state: "closed", halfOpen: false };
  if (entry.openUntil > now) {
    return { skip: true, state: "open", halfOpen: false, openUntil: entry.openUntil, tier: entry.tier };
  }
  if (entry.openUntil > 0 && entry.openUntil <= now) {
    if (entry.probingUntil > now) {
      return { skip: true, state: "probing", halfOpen: false, probingUntil: entry.probingUntil, tier: entry.tier };
    }
    entry.probingUntil = now + COMBO_CB_PROBE_LEASE_MS;
    return { skip: false, state: "half-open", halfOpen: true, probingUntil: entry.probingUntil, tier: entry.tier };
  }
  return { skip: false, state: "closed", halfOpen: false };
}

export function releaseComboModelProbe(modelKey) {
  if (!modelKey) return;
  const entry = getComboCircuitMap().get(modelKey);
  if (entry && entry.probingUntil > 0) {
    entry.probingUntil = 0;
  }
}

export function recordComboModelFailure(modelKey, now = Date.now()) {
  if (!modelKey) return null;
  const map = getComboCircuitMap();
  const entry = map.get(modelKey) || { failures: 0, firstFailureAt: now, openUntil: 0, probingUntil: 0, tier: 0 };
  if (entry.probingUntil > 0 || entry.openUntil > 0) {
    const cooldown = COMBO_CB_TIERS_MS[Math.min(entry.tier, COMBO_CB_TIERS_MS.length - 1)];
    entry.openUntil = now + cooldown;
    entry.probingUntil = 0;
    entry.tier = Math.min(entry.tier + 1, COMBO_CB_TIERS_MS.length - 1);
    entry.failures = COMBO_CB_FAILURE_THRESHOLD;
    entry.firstFailureAt = now;
  } else {
    if (now - entry.firstFailureAt > COMBO_CB_WINDOW_MS) {
      entry.failures = 0;
      entry.firstFailureAt = now;
    }
    entry.failures += 1;
    if (entry.failures >= COMBO_CB_FAILURE_THRESHOLD) {
      const cooldown = COMBO_CB_TIERS_MS[Math.min(entry.tier, COMBO_CB_TIERS_MS.length - 1)];
      entry.openUntil = now + cooldown;
      entry.probingUntil = 0;
      entry.tier = Math.min(entry.tier + 1, COMBO_CB_TIERS_MS.length - 1);
    }
  }
  map.set(modelKey, entry);
  return entry;
}

export function recordComboModelSuccess(modelKey) {
  if (!modelKey) return;
  getComboCircuitMap().delete(modelKey);
}

export function getComboCircuitSnapshot() {
  const out = {};
  for (const [k, v] of getComboCircuitMap().entries()) {
    out[k] = { ...v };
  }
  return out;
}

export function resetComboCircuitsForTests() {
  getComboCircuitMap().clear();
}

// Peek a 2xx combo response for real content. Returns null for non-SSE responses (leave
// them untouched). For SSE, returns { outcome: "content"|"empty", finishReason, response }
// where `response` is a faithful replay of the original stream (head buffer + live reader).
async function peekComboResponse(result, log, signal = null) {
  const ct = (result.headers.get("content-type") || "").toLowerCase();
  if (!result.body || !ct.includes("text/event-stream")) return null;
  const peeked = await peekStreamForContent(result.body, { signal });
  if (peeked.aborted || !peeked.reader) {
    return { outcome: "aborted", finishReason: peeked.finishReason, timedOut: false, aborted: true, response: null };
  }
  const response = new Response(reconstructStream(peeked.head, peeked.reader, peeked.pendingRead), {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers,
  });
  return { outcome: peeked.outcome, finishReason: peeked.finishReason, timedOut: peeked.timedOut, response };
}

// Prefixes used when flattening tool turns into plain prose for panel models.
const TOOL_CALL_PREFIX = "[Called tools: ";
const TOOL_RESULT_PREFIX = "[Tool result: ";

// Flatten tool turns into prose so panel models keep the context but can't loop
// on tools: drop the request's tools, turn tool/function results into assistant
// text, and inline assistant tool_calls names instead of the structured field.
function flattenToolHistory(messages) {
  return messages
    .filter((msg) => msg)
    .map((msg) => {
      if (msg.role === "tool" || msg.role === "function") {
        return { role: "assistant", content: `${TOOL_RESULT_PREFIX}${extractTextContent(msg.content) || String(msg.content ?? "")}]` };
      }
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        const { tool_calls, ...rest } = msg;
        const names = tool_calls.map((c) => c?.function?.name || c?.name || "tool").join(", ");
        const base = extractTextContent(rest.content) || (typeof rest.content === "string" ? rest.content : "");
        return { ...rest, content: `${base}${base ? "\n" : ""}${TOOL_CALL_PREFIX}${names}]` };
      }
      if (Array.isArray(msg.content)) {
        const hasToolUse = msg.content.some((c) => c.type === "tool_use");
        const hasToolResult = msg.content.some((c) => c.type === "tool_result");
        if (hasToolUse || hasToolResult) {
          const textParts = [];
          const toolNames = [];
          const toolResults = [];
          for (const block of msg.content) {
            if (block.type === "text" && block.text) textParts.push(block.text);
            if (block.type === "tool_use") toolNames.push(block.name || "tool");
            if (block.type === "tool_result") toolResults.push(extractTextContent(block.content) || String(block.content ?? ""));
          }
          const { ...rest } = msg;
          let newContent = textParts.join("\n");
          if (toolNames.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_CALL_PREFIX}${toolNames.join(", ")}]`;
          }
          if (toolResults.length > 0) {
            newContent = `${newContent}${newContent ? "\n" : ""}${TOOL_RESULT_PREFIX}${toolResults.join("\n")}]`;
          }
          return { ...rest, content: newContent };
        }
      }
      return msg;
    });
}

// Stable ties preserve fallback and round-robin order.
export function reorderByCapabilities(models, required, comboLookup = null, rank = null) {
  if (!required?.size || !Array.isArray(models) || models.length <= 1) return models;
  const tierOf = rank || createCapabilityRanker(required, comboLookup);
  const reordered = models
    .map((model) => ({ model, tier: tierOf(model) }))
    .sort((a, b) => a.tier - b.tier)
    .map(({ model }) => model);
  return reordered.every((m, i) => m === models[i]) ? models : reordered;
}

// Defer the original attempts, including their branch-specific adapter and sticky state.
function planComboAttempts(models, run, onFailure, comboLookup, rank, deferUnsupported) {
  const attempts = models.map((model) => ({ model, run, onFailure }));
  if (!rank || !comboLookup) return attempts;
  const split = models.findIndex((model) => rank(model) === CAPABILITY_TIER.UNSUPPORTED);
  const capable = split < 0 ? models.length : split;
  if (!deferUnsupported && capable < 2) return attempts;

  // Nested fallbacks follow all capable siblings but precede this combo's last resorts.
  let insertAt = capable;
  const defer = (later) => {
    attempts.splice(insertAt, 0, ...later);
    insertAt += later.length;
  };
  for (let i = 0; i < capable; i++) {
    if (Object.hasOwn(comboLookup, models[i])) attempts[i].defer = defer;
  }
  if (deferUnsupported) {
    for (let i = capable; i < attempts.length; i++) attempts[i].lastResort = true;
  }
  return attempts;
}

/**
 * Track rotation state per combo (for round-robin strategy)
 * @type {Map<string, { index: number, consecutiveUseCount: number }>}
 */
const comboRotationState = new Map();

// Trailing run of items after the last assistant/model turn = the current user
// turn. It may span several messages (e.g. text + image split across blocks),
// so we return all of them. History media (older turns) must not pin the combo
// to a vision model — those get stripped + placeholdered downstream instead.
function trailingUserItems(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const isAssistant = (r) => r === "assistant" || r === "model";
  let i = arr.length - 1;
  while (i >= 0 && !isAssistant(arr[i]?.role)) i--;
  return arr.slice(i + 1);
}

// Detect which capabilities a request needs. Modalities (vision/pdf) are scanned
// only on the current user turn; "search" is request-wide (lives in tools).
// Returns a Set of: "vision" | "pdf" | "search".
export function detectRequiredCapabilities(body) {
  const required = new Set();
  if (!body || typeof body !== "object") return required;

  const addByMime = (mime) => {
    if (typeof mime !== "string") return;
    if (mime.startsWith("image/")) required.add("vision");
    else if (mime === "application/pdf") required.add("pdf");
    else if (mime.startsWith("audio/")) required.add("audioInput");
    else if (mime.startsWith("video/")) required.add("videoInput");
  };

  const scanBlock = (b) => {
    if (!b || typeof b !== "object") return;
    const t = b.type;
    if (t === "image_url" || t === "image" || t === "input_image") required.add("vision");
    if (t === "input_audio" || t === "audio_url" || t === "audio") required.add("audioInput");
    if (t === "input_video" || t === "video_url" || t === "video") required.add("videoInput");
    if (t === "file" || t === "document" || t === "input_file") {
      // Infer modality from embedded mime when available; fall back to pdf for generic files.
      let fmime = null;
      if (b.input_audio?.format) fmime = `audio/${b.input_audio.format}`;
      else if (b.file?.file_data) fmime = String(b.file.file_data).match(/^data:([^;,]+)/)?.[1];
      else if (b.source?.media_type) fmime = b.source.media_type;
      else if (b.source?.data) fmime = String(b.source.data).match(/^data:([^;,]+)/)?.[1];
      if (fmime) addByMime(fmime);
      else required.add("pdf");
    }
    // gemini parts: inlineData/fileData carry a mime
    addByMime(b.inlineData?.mimeType || b.fileData?.mimeType);
  };

  const scanContent = (content) => {
    if (Array.isArray(content)) for (const b of content) scanBlock(b);
  };

  const scanMessage = (m) => {
    if (!m || typeof m !== "object") return;

    // Ollama / Hermes images array (strings or objects)
    if (Array.isArray(m.images) && m.images.length > 0) {
      required.add("vision");
    }

    // Vercel AI SDK / Hermes attachments / experimental_attachments
    const attachments = m.experimental_attachments || m.attachments;
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        if (!att) continue;
        const mime = att.contentType || att.mediaType || (typeof att.url === "string" && att.url.match(/^data:([^;,]+)/)?.[1]);
        if (mime) addByMime(mime);
        else if (att.url || att.data) required.add("vision");
      }
    }

    // Direct message-level modality properties
    if (m.image_url || m.image) required.add("vision");
    if (m.audio_url || m.audio) required.add("audioInput");

    // Scan array content blocks
    scanContent(m.content);

    // Scan string content for embedded data URIs
    if (typeof m.content === "string") {
      if (m.content.includes("data:image/")) required.add("vision");
      else if (m.content.includes("data:audio/")) required.add("audioInput");
      else if (m.content.includes("data:application/pdf")) required.add("pdf");
    }
  };

  // Modalities: current user turn only (trailing user run across each known shape).
  for (const m of trailingUserItems(body.messages)) scanMessage(m);              // openai / claude / hermes / ollama
  for (const it of trailingUserItems(body.input)) scanContent(it.content);       // responses
  const contents = body.contents || body.request?.contents;                      // gemini / antigravity
  for (const c of trailingUserItems(contents)) scanContent(c.parts);

  // search: temporarily disabled in auto-switch (feature not wired yet).

  return required;
}

function normalizeStickyLimit(stickyLimit) {
  const parsed = Number.parseInt(stickyLimit, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function rotateModelsFromIndex(models, currentIndex) {
  const rotatedModels = [...models];
  for (let i = 0; i < currentIndex; i++) {
    const moved = rotatedModels.shift();
    rotatedModels.push(moved);
  }
  return rotatedModels;
}

/**
 * Get rotated model list based on strategy
 * @param {string[]} models - Array of model strings
 * @param {string} comboName - Name of the combo
 * @param {string} strategy - "fallback" or "round-robin"
 * @param {number|string} [stickyLimit=1] - Requests per combo model before switching
 * @returns {string[]} Rotated models array
 */
export function getRotatedModels(models, comboName, strategy, stickyLimit = 1) {
  if (!models || models.length <= 1 || strategy !== "round-robin") {
    return models;
  }

  const rotationKey = comboName || "__default__";
  const normalizedStickyLimit = normalizeStickyLimit(stickyLimit);
  const existingState = comboRotationState.get(rotationKey);
  const state = typeof existingState === "number"
    ? { index: existingState, consecutiveUseCount: 0 }
    : (existingState || { index: 0, consecutiveUseCount: 0 });

  const currentIndex = state.index % models.length;
  const rotatedModels = rotateModelsFromIndex(models, currentIndex);
  const nextUseCount = state.consecutiveUseCount + 1;

  if (nextUseCount >= normalizedStickyLimit) {
    comboRotationState.set(rotationKey, {
      index: (currentIndex + 1) % models.length,
      consecutiveUseCount: 0,
    });
  } else {
    comboRotationState.set(rotationKey, {
      index: currentIndex,
      consecutiveUseCount: nextUseCount,
    });
  }

  return rotatedModels;
}

/**
 * Reset in-memory rotation state when combo/settings change
 * @param {string} [comboName] - Combo name to reset; omit to clear all
 */
export function resetComboRotation(comboName) {
  if (comboName) {
    comboRotationState.delete(comboName);
    clearStickyComboSession(comboName);
  } else {
    comboRotationState.clear();
    clearStickyComboSession();
  }
}

/**
 * Get combo models from combos data
 * @param {string} modelStr - Model string to check
 * @param {Array|Object} combosData - Array of combos or object with combos
 * @returns {string[]|null} Array of models or null if not a combo
 */
export function getComboModelsFromData(modelStr, combosData) {
  // Don't check if it's in provider/model format
  if (modelStr.includes("/")) return null;
  
  // Handle both array and object formats
  const combos = Array.isArray(combosData) ? combosData : (combosData?.combos || []);
  
  const combo = combos.find(c => c.name === modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    return combo.models;
  }
  return null;
}

/**
 * Detect whether a 2xx JSON response contains zero usable content
 * (e.g. empty assistant message with in_progress/incomplete)
 * so combo fallback can continue to the next model.
 */
export function isZeroContentResponse(data) {
  if (!data || typeof data !== "object") return false;

  // OpenAI chat format
  if (Array.isArray(data.choices)) {
    if (data.choices.length === 0) return true;
    const choice = data.choices[0];
    if (!choice) return true;

    const msg = choice.message || choice.delta;
    const content = msg?.content;
    const hasContent = typeof content === "string" ? content.trim().length > 0 : (Array.isArray(content) && content.length > 0);
    const hasToolCalls = (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) || Boolean(msg?.function_call);
    const hasReasoning = typeof msg?.reasoning_content === "string" ? msg.reasoning_content.trim().length > 0 : false;

    const finish = choice.finish_reason;
    const isNormalFinish = finish === "stop" || finish === "length" || finish === "tool_calls" || finish === "function_call";

    if (!hasContent && !hasToolCalls && !hasReasoning && (!isNormalFinish || finish === "in_progress" || finish === "incomplete")) {
      return true;
    }
  }

  // Anthropic messages format
  if (Array.isArray(data.content)) {
    const hasContent = data.content.some((c) => (c.type === "text" && c.text?.trim().length > 0) || c.type === "tool_use");
    const stopReason = data.stop_reason;
    if (!hasContent && (!stopReason || stopReason === "in_progress" || stopReason === "incomplete")) {
      return true;
    }
  }

  return false;
}

/**
 * Handle combo chat with fallback
 * @param {Object} options
 * @param {Object} options.body - Request body
 * @param {string[]} options.models - Array of model strings to try
 * @param {Function} options.handleSingleModel - Function to handle single model: (body, modelStr) => Promise<Response>
 * @param {Object} options.log - Logger object
 * @param {string} [options.comboName] - Name of the combo (for round-robin tracking)
 * @param {string} [options.comboStrategy] - Strategy: "fallback", "round-robin", or "smart"
 * @param {number|string} [options.comboStickyLimit=1] - Requests per combo model before switching
 * @param {boolean} [options.autoSwitch=true] - Capability auto-switching
 * @param {Object} [options.comboLookup] - Combo members by name for this request
 * @param {Function} [options.capabilityRank] - Shared adapter and routing rank for this branch
 * @param {Function} [options.deferUnsupported] - Queue last-resort attempts behind capable siblings
 * @param {string|null} [options.sessionId=null] - Client session identifier for prompt cache retention
 * @param {string} [options.smartPolicy="smart"] - Policy: "smart" (adaptive ≥80%), "strict" (lock 1st model), "per-turn", or "custom"
 * @param {boolean} [options.sessionSticky=true] - Keep chosen model across session requests to retain prompt cache
 * @param {number} [options.confidenceThreshold=0.8] - Minimum confidence required for model switch (0-1)
 * @param {Function|null} [options.resolveSmartChoice=null] - Smart router resolver callback: (body, models) => Promise<{ choice, probabilities, confidence } | null>
 * @returns {Promise<Response>}
 */
function detectContinuationFormat(body) {
  if (Array.isArray(body?.input)) return "responses";
  if (Array.isArray(body?.contents) || Array.isArray(body?.request?.contents)) return "gemini";
  if (
    Array.isArray(body?.messages) &&
    body.messages.some(
      (m) =>
        Array.isArray(m?.content) &&
        m.content.some((b) => b?.type === "tool_use" || b?.type === "tool_result")
    )
  ) {
    return FORMATS.CLAUDE;
  }
  if (typeof body?.system === "string" || Array.isArray(body?.system)) {
    return FORMATS.CLAUDE;
  }
  return FORMATS.OPENAI;
}

function attachMidStreamStitching({ response, body, remainingModels, handleSingleModel, streamStitching, clientSignal, log }) {
  if (streamStitching === false || !Array.isArray(remainingModels) || remainingModels.length === 0) {
    return response;
  }
  const format = detectContinuationFormat(body);
  return createStitchingStream(response, {
    signal: clientSignal,
    onMidStreamDrop: async ({ accumulatedText }) => {
      const contBody = buildContinuationBody(body, accumulatedText, { format });
      for (const nextModel of remainingModels) {
        const gate = peekComboModelCircuit(nextModel);
        if (gate.skip) continue;
        try {
          const nextRes = await handleSingleModel(contBody, nextModel, clientSignal ? { signal: clientSignal } : undefined);
          if (nextRes?.ok && nextRes.body) {
            recordComboModelSuccess(nextModel);
            return nextRes;
          }
        } catch (err) {
          log?.warn?.("COMBO", `Mid-stream stitch candidate ${nextModel} failed: ${err?.message || err}`);
        }
      }
      return null;
    },
  });
}

export async function handleComboChat({
  body,
  models,
  handleSingleModel,
  log,
  comboName,
  comboStrategy,
  comboStickyLimit = 1,
  autoSwitch = true,
  comboLookup = null,
  capabilityRank = null,
  deferUnsupported = null,
  sessionId = null,
  headers = null,
  gearMarker = null,
  gearboxAuto = false,
  hedgedRacing = false,
  hedgeDelayMs = 450,
  streamStitching = true,
  clientSignal = null,
  smartPolicy = "smart",
  sessionSticky = true,
  confidenceThreshold = 0.8,
  resolveSmartChoice = null,
  judgeModel = null,
  repoRoot = null,
  worktreeBaseDir = null,
  gitExec = null,
  tuning = null,
  enableDedupCache = false,
  cacheScope = null,
  slaAware = true,
  banditRouting = false,
  driftChecker = null,
  banditDb = null,
}) {
  if (comboStrategy === "fusion-agentic") {
    return handleFusionAgenticChat({
      body,
      models,
      handleSingleModel,
      log,
      comboName,
      judgeModel,
      repoRoot,
      worktreeBaseDir,
      ...(gitExec ? { gitExec } : {}),
      tuning,
    });
  }

  const runCombo = async () => {
  let rotatedModels = models;
  let activeStickyModel = null;
  const phaseInfo = detectTaskPhase({ body, headers });
  const stickySessionId = phaseInfo?.role && sessionId ? `${sessionId}:${phaseInfo.role}` : sessionId;

  if (comboStrategy === "smart") {
    const policy = (typeof smartPolicy === "string" ? smartPolicy : "smart").toLowerCase();
    const isPerTurn = policy === "per-turn" || sessionSticky === false;
    const isStrict = policy === "strict";

    let switchThreshold = 0.8;
    if (policy === "custom") {
      const custom = Number(confidenceThreshold);
      if (Number.isFinite(custom) && custom > 0) switchThreshold = custom;
    } else if (policy === "smart-switch-70") switchThreshold = 0.7;
    else if (policy === "smart-switch-90") switchThreshold = 0.9;
    else if (policy.startsWith("smart-switch") || policy === "smart") {
      const custom = Number(confidenceThreshold);
      if (Number.isFinite(custom) && custom > 0) switchThreshold = custom;
    }

    if (!isPerTurn && stickySessionId) {
      activeStickyModel = getStickyComboModel(comboName, stickySessionId, models);
    }

    if (activeStickyModel) {
      if (isStrict) {
        // Strict Lock: re-use sticky model without invoking System One (0ms, 0 extra tokens)
        rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
        log.info("COMBO", `smart-router [strict] locked session "${stickySessionId}" → ${activeStickyModel}`);
      } else if (typeof resolveSmartChoice === "function") {
        // Smart Switch (Adaptive): check if the user's task drastically shifted
        try {
          const smartResult = await resolveSmartChoice(body, models);
          const newChoice = smartResult?.choice;
          const conf = typeof smartResult?.confidence === "number" ? smartResult.confidence : null;

          if (newChoice && newChoice !== activeStickyModel && models.includes(newChoice) && conf !== null && conf >= switchThreshold) {
            // Task changed with high confidence: switch model and update session
            rotatedModels = orderModelsByChoice(models, smartResult);
            log.info("COMBO", `smart-router [smart-switch] task changed → switched from ${activeStickyModel} to ${newChoice} (confidence: ${conf} >= ${switchThreshold})`);
            if (stickySessionId && !smartResult?.downshifted) {
              setStickyComboModel(comboName, stickySessionId, newChoice);
              activeStickyModel = newChoice;
            }
          } else {
            // Stay on current model to preserve warm prompt cache
            rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
            log.info("COMBO", `smart-router [smart-switch] retained prompt cache model "${activeStickyModel}"`);
          }
        } catch (err) {
          // Fail open to active sticky model
          rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
          log.warn("COMBO", `smart-router error, retained model "${activeStickyModel}"`, { error: err?.message || String(err) });
        }
      } else {
        rotatedModels = [activeStickyModel, ...models.filter((m) => m !== activeStickyModel)];
      }
    } else if (typeof resolveSmartChoice === "function") {
      // Turn 1 or per-turn: evaluate System One to select initial model
      try {
        const smartResult = await resolveSmartChoice(body, models);
        const conf = typeof smartResult?.confidence === "number" ? smartResult.confidence : null;

        if (smartResult?.choice && models.includes(smartResult.choice)) {
          if (switchThreshold > 0 && conf !== null && conf < switchThreshold) {
            log.info("COMBO", `smart-router confidence (${conf}) below threshold (${switchThreshold}), fallback to order: [${models.join(", ")}]`);
          } else {
            rotatedModels = orderModelsByChoice(models, smartResult);
            log.info("COMBO", `smart-router selected ${smartResult.choice} (confidence: ${conf ?? "N/A"})`);
            if (!isPerTurn && stickySessionId && !smartResult?.downshifted) {
              setStickyComboModel(comboName, stickySessionId, smartResult.choice);
              activeStickyModel = smartResult.choice;
            }
          }
        } else {
          log.info("COMBO", `smart-router no decision, fallback to order: [${models.join(", ")}]`);
        }
      } catch (err) {
        log.warn("COMBO", `smart-router error, fallback to order: [${models.join(", ")}]`, { error: err?.message || String(err) });
      }
    }
  } else {
    // Apply rotation strategy if enabled
    rotatedModels = getRotatedModels(models, comboName, comboStrategy, comboStickyLimit);
  }

  let rank = null;
  // Auto-switch: float models that satisfy the request's required capabilities to the front.
  if (autoSwitch) {
    const required = detectRequiredCapabilities(body);
    if (required.size > 0) {
      rank = capabilityRank || createCapabilityRanker(required, comboLookup);
      const reordered = reorderByCapabilities(rotatedModels, required, comboLookup, rank);
      if (reordered[0] !== rotatedModels[0]) {
        log.info("COMBO", `auto-switch for [${[...required].join(",")}] → ${reordered[0]}`);
      }
      rotatedModels = reordered;
    }
  }

  const upshiftState = sessionId ? getGearboxUpshiftState(sessionId) : null;
  const sideChannel = detectSideChannelDownshift(body, headers);
  const explicitGear = gearMarker || (headers && typeof headers.get === "function"
    ? headers.get("x-9r-gear")
    : Object.entries(headers || {}).find(([k]) => k.toLowerCase() === "x-9r-gear")?.[1]) || null;
  const explicitPhase = Boolean(phaseInfo?.reason?.startsWith("header:x-9r-phase="));
  if (gearboxAuto || explicitGear || sideChannel.downshifted || explicitPhase || (upshiftState && upshiftState.upshiftSteps > 0)) {
    const gravity = classifyTaskGravity({ body, headers, modelMarker: gearMarker, sessionId });
    rotatedModels = selectGearboxModels({
      models: rotatedModels,
      level: gravity.level,
      stickyModel: activeStickyModel,
      preferDownshift: gravity.downshifted,
    });
    log.info("COMBO", `gearbox [${gravity.level}] (${gravity.reason}) → ${rotatedModels[0]}`);
  }

  if (slaAware !== false && resolveSlaClass({ body, headers }) === "async_batch") {
    rotatedModels = selectSlaAwareModels({
      models: rotatedModels,
      body,
      headers,
      stickyModel: activeStickyModel,
    });
  }

  let banditApplied = false;
  if ((banditRouting || comboStrategy === "bandit") && rotatedModels.length > 1) {
    try {
      const ranked = rankModelsWithBandit({
        models: rotatedModels,
        contextBucket: comboName || "default",
        slaClass: resolveSlaClass({ body, headers }),
        driftChecker,
        db: banditDb,
      }).map((r) => r.model);
      if (ranked.length > 0) {
        rotatedModels = ranked;
        banditApplied = true;
      }
    } catch {}
  }
  if (!banditApplied && typeof driftChecker === "function" && rotatedModels.length > 1) {
    const healthy = [];
    const penalized = [];
    for (const m of rotatedModels) {
      let isPenalized = false;
      try {
        const slash = typeof m === "string" ? m.indexOf("/") : -1;
        const provider = slash > 0 ? m.slice(0, slash) : "";
        const outcome = driftChecker(m, { provider, model: m, contextBucket: comboName || "default" });
        isPenalized = Boolean(outcome === true || outcome?.penalize || outcome?.penalized);
      } catch {}
      if (isPenalized) penalized.push(m);
      else healthy.push(m);
    }
    if (healthy.length > 0 && penalized.length > 0) {
      rotatedModels = [...healthy, ...penalized];
    }
  }

  const circuitChecks = rotatedModels.map((m) => ({ m, c: peekComboModelCircuit(m) }));
  const activeModels = circuitChecks.filter((x) => !x.c.skip).map((x) => x.m);
  let candidateModels = activeModels.length > 0 ? activeModels : rotatedModels;
  if (rank && comboLookup) {
    candidateModels = reorderByCapabilities(candidateModels, detectRequiredCapabilities(body), comboLookup, rank);
  }
  const canRace = candidateModels.length >= 2
    && !(rank && candidateModels.slice(0, 2).some((m) => rank(m) === CAPABILITY_TIER.UNSUPPORTED));

  if (hedgedRacing && canRace) {
    const hedgedPair = candidateModels.slice(0, 2);
    const racedModels = [];
    const race = await raceHedgedCandidates({
      models: hedgedPair,
      hedgeDelayMs,
      signal: clientSignal,
      dispatchCandidate: (m, sig) => {
        racedModels.push(m);
        return handleSingleModel(structuredClone(body), m, { signal: sig });
      },
      isSuccessResponse: (res) => Boolean(res?.ok),
    });
    const racedSet = new Set(racedModels);
    const tailModels = candidateModels.filter((m) => !racedSet.has(m));
    if (race.ok && race.response) {
      let racePeeked = race.peeked ? { ...race.peeked, response: race.response } : null;
      if (!racePeeked) {
        try {
          racePeeked = await peekComboResponse(race.response, log, clientSignal);
        } catch {
          racePeeked = null;
        }
      }
      if (racePeeked?.aborted) {
        return new Response(JSON.stringify({ error: { message: "Request aborted" } }), {
          status: 499,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (!racePeeked) {
        const contentType = race.response.headers?.get?.("content-type") || "";
        let raceZeroContent = false;
        if (candidateModels.length > 1 && contentType.includes("application/json")) {
          try {
            const peekBody = await race.response.clone().json();
            raceZeroContent = isZeroContentResponse(peekBody);
          } catch {}
        }
        if (!raceZeroContent) {
          recordComboModelSuccess(race.model);
          if (sessionId) recordGearboxOutcome({ sessionId, success: true });
          return race.response;
        }
        race.response.body?.cancel?.().catch(() => {});
      } else if (racePeeked.outcome === "content") {
        recordComboModelSuccess(race.model);
        if (sessionId) recordGearboxOutcome({ sessionId, success: true });
        return attachMidStreamStitching({
          response: racePeeked.response,
          body,
          remainingModels: tailModels,
          handleSingleModel,
          streamStitching,
          clientSignal,
          log,
        });
      } else if (isNoRetryFinish(racePeeked.finishReason) || tailModels.length === 0) {
        if (sessionId && !isNoRetryFinish(racePeeked.finishReason)) {
          recordGearboxOutcome({ sessionId, success: false, emptyOutput: true, errorType: racePeeked.finishReason || "no-content" });
        }
        return racePeeked.response;
      } else {
        racePeeked.response.body?.cancel?.().catch(() => {});
      }
    } else if (Array.isArray(race.responses) && race.responses.length > 0) {
      let nonFallbackRes = null;
      for (let rIdx = 0; rIdx < race.responses.length; rIdx++) {
        const failRes = race.responses[rIdx];
        const failModel = racedModels[rIdx] || hedgedPair[rIdx];
        if (!failRes) continue;
        let errText = failRes.statusText || "";
        try {
          const eb = await failRes.clone().json();
          errText = eb?.error?.message || eb?.error || eb?.message || errText;
        } catch {}
        if (typeof errText !== "string") {
          try { errText = JSON.stringify(errText); } catch { errText = String(errText); }
        }
        const isBudgetDenied = failRes.headers?.get?.("x-9r-budget-denied") === "1";
        if (isBudgetDenied && failRes.status === 503) {
          for (const extraRes of race.responses) {
            if (extraRes && extraRes !== failRes) extraRes.body?.cancel?.().catch(() => {});
          }
          return failRes;
        }
        const isLocalConcurrency = failRes.headers?.get?.("x-9r-local-concurrency") === "1";
        const { provider } = parseModel(failModel);
        const { shouldFallback, requestScoped } = checkFallbackError(failRes.status, errText, 0, provider);
        if (!isBudgetDenied && !isLocalConcurrency && (failRes.status >= 500 || failRes.status === 429 || failRes.status === 408 || failRes.status === 0 || (shouldFallback && failRes.status !== 400 && failRes.status !== 401 && failRes.status !== 403))) {
          recordComboModelFailure(failModel);
        }
        if (!shouldFallback && !requestScoped && !nonFallbackRes) {
          nonFallbackRes = failRes;
        } else if (tailModels.length === 0 && !nonFallbackRes) {
          nonFallbackRes = failRes;
        } else {
          failRes.body?.cancel?.().catch(() => {});
        }
      }
      if (nonFallbackRes && (tailModels.length === 0 || !checkFallbackError(nonFallbackRes.status, "", 0, "").shouldFallback)) {
        if (sessionId) recordGearboxOutcome({ sessionId, success: false, errorType: String(nonFallbackRes.status) });
        for (const extraRes of race.responses) {
          if (extraRes && extraRes !== nonFallbackRes) extraRes.body?.cancel?.().catch(() => {});
        }
        return nonFallbackRes;
      }
      for (const extraRes of race.responses) {
        extraRes?.body?.cancel?.().catch(() => {});
      }
    }
    if (sessionId) {
      recordGearboxOutcome({ sessionId, success: false, errorType: race.errors?.[0]?.message || "hedged-failed" });
    }
    if (tailModels.length === 0) {
      const msg = race.errors?.[0]?.message || "All combo models unavailable";
      return new Response(JSON.stringify({ error: { message: msg } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    candidateModels = tailModels;
  }

  let lastError = null;
  let earliestRetryAfter = null;
  let lastStatus = null;
  let requestScopedResult = null;
  let lastRetryAfterHeader = null;
  let sawLocalConcurrency = false;

  const recordBandit = (model, success, attemptStart) => {
    try {
      recordBanditOutcome({
        contextBucket: comboName || "default",
        model,
        success,
        latencyMs: Date.now() - attemptStart,
        db: banditDb,
      });
    } catch {}
  };

  const clearSticky = activeStickyModel && stickySessionId ? (model) => {
    if (model === activeStickyModel) clearStickyComboSession(comboName, stickySessionId);
  } : null;
  const attempts = planComboAttempts(candidateModels, handleSingleModel, clearSticky, comboLookup, rank, deferUnsupported);
  for (let i = 0; i < attempts.length; i++) {
    if (clientSignal?.aborted) {
      return new Response(JSON.stringify({ error: { message: "Request aborted" } }), {
        status: 499,
        headers: { "Content-Type": "application/json" },
      });
    }
    const { model: modelStr, run, defer, onFailure, lastResort } = attempts[i];
    // Hand off only after visiting children, so their last resorts keep depth-first order.
    if (deferUnsupported && lastResort) {
      deferUnsupported(attempts.slice(i));
      break;
    }
    const isLastCandidate = i === attempts.length - 1;
    const gate = checkComboModelCircuit(modelStr);
    if (gate.skip && !isLastCandidate && activeModels.length > 0) {
      continue;
    }
    const probeAcquired = gate.halfOpen === true;
    let circuitSettled = false;
    let handedOff = false;
    const deferLater = defer && ((later) => {
      handedOff = true;
      defer(later);
    });
    const attemptStart = Date.now();
    log.info("COMBO", `Trying model ${i + 1}/${attempts.length}: ${modelStr}`);

    try {
      const candidateBody = structuredClone(body);
      const callOpts = clientSignal ? { signal: clientSignal } : null;
      const result = deferLater
        ? await run(candidateBody, modelStr, callOpts, deferLater)
        : callOpts
          ? await run(candidateBody, modelStr, callOpts)
          : await run(candidateBody, modelStr);

      // Success (2xx). A 2xx is necessary but NOT sufficient: Gemini aborts (e.g.
      // MALFORMED_FUNCTION_CALL) still return 200 and stream empty content, which would
      // otherwise be delivered as a successful empty answer with no failover.
      // Peek the stream for real content before committing to this candidate.
      if (result.ok) {
        const isLastModel = i === attempts.length - 1;
        let peeked = null;
        if (!isLastModel) {
          try {
            peeked = await peekComboResponse(result, log, clientSignal);
          } catch (peekErr) {
            result.body?.cancel?.().catch(() => {});
            log.warn("COMBO", `empty-peek error on ${modelStr}, returning empty SSE: ${peekErr?.message || peekErr}`);
            recordBandit(modelStr, false, attemptStart);
            return new Response("data: [DONE]\n\n", {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          if (peeked?.aborted) {
            return new Response(JSON.stringify({ error: { message: "Request aborted" } }), {
              status: 499,
              headers: { "Content-Type": "application/json" },
            });
          }
        }

        if (!peeked) {
          if (!isLastModel) {
            const contentType = result.headers?.get?.("content-type") || "";
            if (contentType.includes("application/json")) {
              try {
                const peekBody = await result.clone().json();
                if (isZeroContentResponse(peekBody)) {
                  result.body?.cancel?.().catch(() => {});
                  log.warn("COMBO", `Model ${modelStr} returned HTTP 200 with zero usable content, falling back to next model`);
                  onFailure?.(modelStr);
                  lastError = "Zero usable content";
                  // A deferred fallback still needs a failure signal at the parent boundary.
                  lastStatus = deferUnsupported ? 502 : 200;
                  recordBandit(modelStr, false, attemptStart);
                  continue;
                }
              } catch {
                // Ignore JSON parse errors
              }
            }
          }

          recordComboModelSuccess(modelStr);
          if (sessionId && i === 0) recordGearboxOutcome({ sessionId, success: true });
          circuitSettled = true;
          log.info("COMBO", `Model ${modelStr} succeeded`);
          recordBandit(modelStr, true, attemptStart);
          return result;
        }

        if (peeked.outcome === "content") {
          recordComboModelSuccess(modelStr);
          if (sessionId && i === 0) recordGearboxOutcome({ sessionId, success: true });
          circuitSettled = true;
          log.info("COMBO", `Model ${modelStr} succeeded${peeked.timedOut ? " (peek deadline; committed)" : ""}`);
          recordBandit(modelStr, true, attemptStart);
          return attachMidStreamStitching({
            response: peeked.response,
            body,
            remainingModels: attempts.slice(i + 1).filter((a) => a.run === handleSingleModel).map((a) => a.model),
            handleSingleModel,
            streamStitching,
            clientSignal,
            log,
          });
        }

        // Empty generation. Fall through to the next candidate unless this is a legitimately
        // empty class (content filter) or the last candidate — in which case return the
        // (empty) response as-is, preserving prior behaviour rather than manufacturing a 5xx.
        const reasonLabel = peeked.finishReason || "no-content";
        const isLast = i === attempts.length - 1;
        if (isNoRetryFinish(peeked.finishReason) || isLast) {
          if (sessionId && !isNoRetryFinish(peeked.finishReason)) {
            recordGearboxOutcome({ sessionId, success: false, emptyOutput: true, errorType: reasonLabel });
          }
          log.warn("COMBO", `Model ${modelStr} returned empty (${reasonLabel}) — ${isNoRetryFinish(peeked.finishReason) ? "no-retry class" : "last candidate"}, returning as-is`);
          recordBandit(modelStr, false, attemptStart);
          return peeked.response;
        }

        log.warn("COMBO", `Model ${modelStr} returned empty (${reasonLabel}) — falling through to next candidate`);
        if (sessionId && i === 0) {
          recordGearboxOutcome({ sessionId, success: false, emptyOutput: true, errorType: reasonLabel });
        }
        onFailure?.(modelStr);
        // Drain/close the discarded stream in the background so its usage logging still runs.
        peeked.response.body?.cancel?.().catch(() => {});
        lastError = `empty generation (${reasonLabel})`;
        if (!lastStatus) lastStatus = 502;
        recordBandit(modelStr, false, attemptStart);
        continue;
      }

      // If the model that failed was the session-sticky model, clear it so next turns re-evaluate
      onFailure?.(modelStr);

      // Extract error info from response
      let errorText = result.statusText || "";
      let retryAfter = null;
      try {
        const errorBody = await result.clone().json();
        errorText = errorBody?.error?.message || errorBody?.error || errorBody?.message || errorText;
        retryAfter = errorBody?.retryAfter || null;
      } catch {
        // Ignore JSON parse errors
      }

      // Track earliest retryAfter across all combo models
      if (retryAfter && (!earliestRetryAfter || new Date(retryAfter) < new Date(earliestRetryAfter))) {
        earliestRetryAfter = retryAfter;
      }

      // Normalize error text to string (Worker-safe)
      if (typeof errorText !== "string") {
        try { errorText = JSON.stringify(errorText); } catch { errorText = String(errorText); }
      }

      const isBudgetDenied = result.headers?.get?.("x-9r-budget-denied") === "1";
      const isLocalConcurrency = result.headers?.get?.("x-9r-local-concurrency") === "1";
      if (isBudgetDenied && result.status === 503) {
        return result;
      }
      if (isLocalConcurrency) {
        const retryAfterHdr = result.headers?.get?.("retry-after");
        if (retryAfterHdr && !lastRetryAfterHeader) lastRetryAfterHeader = retryAfterHdr;
        sawLocalConcurrency = true;
      }

      if (result.status === 499 || clientSignal?.aborted) {
        return result.status === 499
          ? result
          : new Response(JSON.stringify({ error: { message: "Request aborted" } }), {
              status: 499,
              headers: { "Content-Type": "application/json" },
            });
      }

      const { provider } = parseModel(modelStr);
      const claudeError = provider === "claude"
        ? classifyClaudeError(result.status, errorText, result.headers)
        : null;
      const { shouldFallback, cooldownMs, requestScoped } = claudeError
        ? {
            shouldFallback: !claudeError.requestScoped,
            cooldownMs: claudeError.cooldownMs || 0,
            requestScoped: claudeError.requestScoped === true,
          }
        : checkFallbackError(result.status, errorText, 0, provider);

      const isClientAuthOrBadRequest = result.status === 400 || result.status === 401 || result.status === 403;
      const isUpstreamOutage = !handedOff && !isBudgetDenied && !isLocalConcurrency && (result.status >= 500 || result.status === 429 || result.status === 408 || result.status === 0 || (!isClientAuthOrBadRequest && shouldFallback));
      if (isUpstreamOutage) {
        recordComboModelFailure(modelStr);
        circuitSettled = true;
      } else if (probeAcquired && result.status > 0 && result.status < 500 && !isLocalConcurrency && !isBudgetDenied && result.status !== 408 && result.status !== 429 && result.status !== 499) {
        recordComboModelSuccess(modelStr);
        circuitSettled = true;
      }

      if (!shouldFallback && !requestScoped) {
        log.warn("COMBO", `Model ${modelStr} failed (no fallback)`, { status: result.status });
        recordBandit(modelStr, false, attemptStart);
        return result;
      }

      // A request-scoped 4xx (validation failure, unsupported parameter, context
      // overflow) says this member cannot serve THIS request — not that the
      // credential is unhealthy. Members run on different providers with
      // different validation, so the next member may well serve it. Advance
      // without a cooldown, and without waiting: there is nothing to recover.
      // checkFallbackError() reports no account fallback here on purpose (a
      // request-scoped fault must not evict a healthy account from rotation).
      if (requestScoped) {
        log.warn("COMBO", `Model ${modelStr} rejected the request (${result.status}), trying next`, { status: result.status });
        lastError = errorText || String(result.status);
        if (!lastStatus) lastStatus = result.status;
        if (!requestScopedResult) requestScopedResult = result;
        recordBandit(modelStr, false, attemptStart);
        continue;
      }

      // For transient errors (503/502/504), wait for cooldown before falling through
      // so a briefly-overloaded provider gets a chance to recover rather than being
      // skipped immediately (fixes: combo falls through on transient 503)
      if (cooldownMs && cooldownMs > 0 && cooldownMs <= 5000 &&
          (result.status === 503 || result.status === 502 || result.status === 504)) {
        log.info("COMBO", `Model ${modelStr} transient ${result.status}, waiting ${cooldownMs}ms before next`);
        await new Promise(r => setTimeout(r, cooldownMs));
      }

      // Fallback to next model
      lastError = errorText || String(result.status);
      if (!lastStatus) lastStatus = result.status;
      if (sessionId && i === 0) {
        recordGearboxOutcome({ sessionId, success: false, errorType: String(result.status || lastError) });
      }
      log.warn("COMBO", `Model ${modelStr} failed, trying next`, { status: result.status });
      recordBandit(modelStr, false, attemptStart);
    } catch (error) {
      if (clientSignal?.aborted || error?.name === "AbortError") {
        return new Response(JSON.stringify({ error: { message: "Request aborted" } }), {
          status: 499,
          headers: { "Content-Type": "application/json" },
        });
      }
      recordComboModelFailure(modelStr);
      circuitSettled = true;
      onFailure?.(modelStr);
      lastError = error.message || String(error);
      if (!lastStatus) lastStatus = 500;
      if (sessionId && i === 0) {
        recordGearboxOutcome({ sessionId, success: false, errorType: lastError });
      }
      log.warn("COMBO", `Model ${modelStr} threw error, trying next`, { error: lastError });
      recordBandit(modelStr, false, attemptStart);
    } finally {
      if (probeAcquired && !circuitSettled) {
        releaseComboModelProbe(modelStr);
      }
    }
  }

  // At least one member rejected the request itself. Hand back that member's own
  // response — status and body — rather than the synthesized envelope below: the
  // synthesized one reaches the client as a 200 carrying an error object, which
  // reads as an empty success, and it buries the member that named the real cause.
  // This is also what the caller saw before combos advanced on these errors.
  if (requestScopedResult) {
    log.warn("COMBO", `No model served the request; returning the first request-scoped failure (${requestScopedResult.status})`);
    return requestScopedResult;
  }

  // All models failed
  // Use 503 (Service Unavailable) rather than 406 (Not Acceptable) — 406 implies
  // the request itself is invalid, but here the providers are simply unavailable
  // or have no active credentials. 503 is more accurate and retryable by clients.
  const allDisabled = lastError && lastError.toLowerCase().includes("no credentials");
  const status = allDisabled ? 503 : (lastStatus || 503);
  const msg = lastError || "All combo models unavailable";

  if (earliestRetryAfter) {
    const retryHuman = formatRetryAfter(earliestRetryAfter);
    log.warn("COMBO", `All models failed | ${msg} (${retryHuman})`);
    return unavailableResponse(status, msg, earliestRetryAfter, retryHuman);
  }

  log.warn("COMBO", `All models failed | ${msg}`);
  const finalHeaders = { "Content-Type": "application/json" };
  if (lastRetryAfterHeader) finalHeaders["Retry-After"] = lastRetryAfterHeader;
  if (sawLocalConcurrency && status === 429) finalHeaders["x-9r-local-concurrency"] = "1";
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    { status, headers: finalHeaders }
  );
  };

  if (enableDedupCache === true) {
    const scope = cacheScope || headers?.get?.("authorization") || headers?.authorization || sessionId || "local";
    const key = buildRequestDedupKey({ model: comboName || body?.model, body, scope });
    return getCachedOrExecute({
      key,
      body,
      headers,
      scope,
      execute: runCombo,
    });
  }

  return runCombo();
}

/**
 * Extract assistant text from a non-stream completion across formats
 * (OpenAI chat, Claude messages, Gemini, OpenAI Responses). Returns "" if none.
 * Panel responses are already translated to the client format by chatCore, so the
 * leaf content→string step reuses the translator's own extractTextContent.
 */
function extractPanelText(json) {
  if (!json || typeof json !== "object") return "";

  // OpenAI chat completion
  const choice = json.choices?.[0];
  if (choice) {
    const msg = choice.message ?? choice.delta ?? {};
    const t = extractTextContent(msg.content);
    if (t.trim()) return t;
    if (typeof choice.text === "string" && choice.text.trim()) return choice.text;
  }

  // Claude messages (text blocks share OpenAI's {type:"text"} shape)
  const claudeText = extractTextContent(json.content);
  if (claudeText.trim()) return claudeText;

  // Gemini (parts carry .text without a type discriminator)
  const parts = json.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const t = parts.map((p) => p?.text || "").join("");
    if (t.trim()) return t;
  }

  // OpenAI Responses API
  if (Array.isArray(json.output)) {
    const t = json.output
      .flatMap((o) => (Array.isArray(o.content) ? o.content.map((c) => c?.text || "") : []))
      .join("");
    if (t.trim()) return t;
  }

  return "";
}

/**
 * Append a synthesized user turn to whichever message array the request format uses.
 * Preserves the original conversation + system prompt so the judge has full context.
 */
function appendUserTurn(body, text) {
  const next = { ...body };
  if (Array.isArray(body.messages)) {
    next.messages = [...body.messages, { role: "user", content: text }];
  } else if (Array.isArray(body.input)) {
    next.input = [...body.input, { role: "user", content: text }];
  } else if (Array.isArray(body.contents)) {
    next.contents = [...body.contents, { role: "user", parts: [{ text }] }];
  } else {
    next.messages = [{ role: "user", content: text }];
  }
  return next;
}

/**
 * Build the judge directive. Per OpenRouter's Fusion design, the judge does NOT
 * merge — it analyzes (consensus / contradictions / partial coverage / unique
 * insights / blind spots) then writes one answer grounded in that analysis.
 * ~3/4 of fusion's quality lift comes from this synthesis step.
 *
 * Sources are anonymized ("Source N") so the judge weighs substance, not the
 * reputation of a model brand.
 */
function buildJudgePrompt(answers) {
  const panel = answers
    .map((a, i) => `[Source ${i + 1}]\n${a.text}`)
    .join("\n\n");

  return [
    `You are the JUDGE in a model-fusion panel. ${answers.length} expert models independently answered the user's most recent request. Their responses are below, anonymized by source.`,
    "",
    "Do NOT mention that multiple models were used, and do NOT refer to the sources. Produce ONE authoritative final answer addressed directly to the user.",
    "",
    "First, internally analyze the panel along these dimensions: consensus (points most sources agree on — treat as higher-confidence), contradictions (where they disagree — resolve with your own judgment), partial coverage, unique insights only one source surfaced, and blind spots every source missed. Then write the best possible final answer grounded in that analysis — more complete and correct than any single response, with no filler.",
    "",
    "=== PANEL RESPONSES ===",
    panel,
    "=== END PANEL RESPONSES ===",
    "",
    "Now write the final answer to the user's original request.",
  ].join("\n");
}

// Fusion tuning. Overridable per-combo via settings.comboStrategies[name].
const FUSION_DEFAULTS = {
  minPanel: 2,             // answers needed before stragglers get a grace window
  stragglerGraceMs: 8000,  // wait this long for laggards once quorum is reached
  panelHardTimeoutMs: 90000, // absolute cap so one hung model can't stall forever
};

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ __timeout: true }), ms);
    t.unref?.();
    Promise.resolve(promise)
      .then((v) => { clearTimeout(t); resolve(v); })
      .catch((e) => { clearTimeout(t); resolve({ __error: e }); });
  });
}

function collectPanel(calls, { minPanel, stragglerGraceMs, panelHardTimeoutMs }) {
  return new Promise((resolve) => {
    const out = new Array(calls.length);
    let settled = 0;
    let ok = 0;
    let finished = false;
    let graceTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(out);
    };
    const hardTimer = setTimeout(finish, panelHardTimeoutMs);
    hardTimer.unref?.();
    calls.forEach((p, i) => {
      Promise.resolve(p)
        .then((v) => { out[i] = v; })
        .catch((e) => { out[i] = { __error: e }; })
        .finally(() => {
          if (finished) return;
          settled++;
          if (out[i] && out[i].ok) ok++;
          if (settled === calls.length) return finish();
          if (ok >= minPanel && !graceTimer) {
            graceTimer = setTimeout(finish, stragglerGraceMs);
            graceTimer.unref?.();
          }
        });
    });
  });
}

/**
 * Handle a fusion combo: fan the prompt out to every panel model in parallel,
 * then a judge model synthesizes one final answer from all panel responses.
 *
 * Panel calls are forced non-streaming with tools stripped (the judge needs
 * complete prose to synthesize). The judge call keeps the client's original
 * stream flag + tools, so streaming and downstream tool use still work.
 *
 * Speed: quorum-grace collection caps the straggler penalty. Quality: the judge
 * runs the consensus/contradiction/blind-spot analysis before writing.
 *
 * Degrades gracefully: 0 panel answers -> 503, exactly 1 -> return it directly.
 *
 * @param {Object} options
 * @param {Object} options.body - Request body (client format)
 * @param {string[]} options.models - Panel model strings
 * @param {Function} options.handleSingleModel - (body, modelStr) => Promise<Response>
 * @param {Object} options.log - Logger
 * @param {string} [options.comboName] - Combo name (logging)
 * @param {string} [options.judgeModel] - Judge model; falls back to panel[0]
 * @param {Object} [options.tuning] - Override FUSION_DEFAULTS (minPanel, grace, timeout)
 * @returns {Promise<Response>}
 */
export async function handleFusionChat({ body, models, handleSingleModel, log, comboName, judgeModel, tuning }) {
  const panel = Array.isArray(models) ? models.filter(Boolean) : [];
  if (panel.length === 0) {
    return new Response(
      JSON.stringify({ error: { message: "Fusion combo has no models" } }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  // A single-model fusion has nothing to fuse — just answer directly.
  if (panel.length === 1) {
    return handleSingleModel(body, panel[0]);
  }

  const cfg = { ...FUSION_DEFAULTS, ...(tuning || {}) };
  const minPanel = Math.min(Math.max(2, cfg.minPanel), panel.length);
  const judge = judgeModel && judgeModel.trim() ? judgeModel.trim() : panel[0];
  log.info("FUSION", `Combo "${comboName}" | panel=${panel.length} [${panel.join(", ")}] | judge=${judge} | quorum=${minPanel}`);

  // 1. Fan out to the panel in parallel: non-streaming, tools stripped (we want prose).
  const { tools, tool_choice, stream_options, ...rest } = body;
  // Fusion runs panel models non-streaming; drop stream_options too, or providers
  // like DeepSeek reject it with "stream_options should be set along with stream = true".
  // See issue #3024.
  const panelBody = { ...rest, stream: false };

  // Flatten tool turns to prose so panel models keep context without emitting tool_calls.
  if (Array.isArray(panelBody.messages)) {
    panelBody.messages = flattenToolHistory(panelBody.messages);
  } else if (Array.isArray(panelBody.input)) {
    panelBody.input = flattenToolHistory(panelBody.input);
  }

  const t0 = Date.now();
  const calls = panel.map((m) => {
    const rawPromise = Promise.resolve(handleSingleModel(panelBody, m, true));
    return {
      rawPromise,
      timed: withTimeout(rawPromise, cfg.panelHardTimeoutMs),
    };
  });
  const settled = await collectPanel(calls.map((c) => c.timed), { ...cfg, minPanel });
  log.info("FUSION", `fan-out collected in ${Date.now() - t0}ms`);

  const answers = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    const model = panel[i];
    if (!res || res.__timeout) {
      calls[i].rawPromise.then((lateRes) => lateRes?.body?.cancel?.().catch(() => {})).catch(() => {});
      log.warn("FUSION", !res ? `Panel ${model} dropped (straggler/timeout)` : `Panel ${model} timed out`);
      continue;
    }
    if (res.__error) { log.warn("FUSION", `Panel ${model} threw`, { error: res.__error?.message || String(res.__error) }); continue; }
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      log.warn("FUSION", `Panel ${model} failed`, { status: res.status });
      continue;
    }
    try {
      const json = await res.json();
      const text = extractPanelText(json);
      if (text) {
        answers.push({ model, text });
        log.info("FUSION", `Panel ${model} ok (${text.length} chars)`);
      } else {
        log.warn("FUSION", `Panel ${model} returned empty content`);
      }
    } catch (e) {
      log.warn("FUSION", `Panel ${model} unparseable`, { error: e.message || String(e) });
    }
  }

  // 3. Degrade gracefully when the panel is too thin to fuse.
  if (answers.length === 0) {
    log.warn("FUSION", "All panel models failed");
    return new Response(
      JSON.stringify({ error: { message: "All fusion panel models failed" } }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }
  if (answers.length === 1) {
    log.info("FUSION", `Only ${answers[0].model} succeeded — answering directly (no fusion)`);
    return handleSingleModel(body, answers[0].model);
  }

  // 4. Judge analyzes + writes one final answer (streams to client if requested).
  const judgeBody = appendUserTurn(body, buildJudgePrompt(answers));
  log.info("FUSION", `Judging ${answers.length} answers with ${judge}`);
  return handleSingleModel(judgeBody, judge);
}

export {
  getStickyComboModel,
  setStickyComboModel,
  clearStickyComboSession,
  orderModelsByChoice,
} from "./systemoneRouter.js";
export { handleFusionAgenticChat } from "./fusionAgentic.js";
