import { extractPromptState } from "./systemoneRouter.js";

export const GEARBOX_LEVELS = Object.freeze(["L0", "L1", "L2", "L3", "L4"]);
export const GEARBOX_LEVEL_TO_EFFORT = Object.freeze({
  L0: "none",
  L1: "low",
  L2: "medium",
  L3: "high",
  L4: "xhigh",
});

export function gearboxLevelToEffort(level) {
  return GEARBOX_LEVEL_TO_EFFORT[level] || "medium";
}
export const GEARBOX_PHASES = Object.freeze({
  ARCHITECT: "architect",
  MECHANIC: "mechanic",
  SCOUT: "scout",
});

const MAX_UPSHIFT_SESSIONS = 2000;
const UPSHIFT_SESSION_TTL_MS = 30 * 60_000;
const sessionUpshiftStore = new Map();

const L0_SIDE_CHANNEL_VALUES = new Set(["heartbeat", "ping", "health", "healthcheck"]);
const L1_SIDE_CHANNEL_VALUES = new Set(["1", "true", "title", "autocomplete", "compact", "summary", "classify"]);
const ARCHITECT_L4_PHASES = new Set(["architect", "architecture", "design", "audit"]);
const ARCHITECT_L3_PHASES = new Set(["plan", "planning", "review", "critic", "verify"]);
const MECHANIC_PHASES = new Set(["mechanic", "implement", "edit", "patch", "build", "fix", "code", "exec"]);
const SCOUT_PHASES = new Set(["scout", "explore", "search", "read", "triage"]);
const MECHANIC_TOOL_RE = /^(?:edit|write|multiedit|notebookedit|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|file_write|file_patch|file_insert|file_batch|cmd_run|bash|run_command|run_shell_command)$/i;
const SCOUT_TOOL_RE = /^(?:read|read_file|view_file|view_file_outline|file_read|glob|grep|grep_search|fs_search|fs_outline|repo_pulse|ls|list_directory)$/i;
const HEARTBEAT_PROMPT_RE = /^(?:ping|health\s*check|healthcheck|heartbeat)\b/i;
const SIDE_CHANNEL_PROMPT_RE = /\b(?:generate a short title|summarize this conversation|extract keywords|classify)\b/i;
const HEAVY_SIGNAL_RE = /\b(?:refactor|architecture|migration|concurrency|security|audit|debug|stack\s*trace|root\s*cause|deadlock|race\s*condition|proof|theorem|optimize)\b/gi;
const CODE_OR_TRACE_RE = /```|Error:|Exception:|\bat\s+\S+:\d+/;

const GEMINI4_DECISION_RE = /(?:^|[-_/:.])gemini-decision-1(?:$|[-_/:.])/;
const GEMINI4_HYDROGEN_RE = /(?:^|[-_/:.])gemini-4-hydrogen(?:$|[-_/:.])/;
const GEMINI4_ARGON_RE = /(?:^|[-_/:.])gemini-(?:4-argon|pro-orchestrator-argon|pro-orchestrator-g1-pro)(?:$|[-_/:.])/;
const GEMINI4_NEON_RE = /(?:^|[-_/:.])gemini-(?:4-neon|pro-orchestrator-neon)(?:$|[-_/:.])/;
const GEMINI4_CARBON_RE = /(?:^|[-_/:.])gemini-(?:4-carbon|pro-orchestrator)(?:$|[-_/:.])/;

const HEAVY_TIER_RE = /(?:^|[-_/:.])(pro-max|ultra|opus|fable|astra|sol|o1|o3|o4|reasoner|thinking|max)(?:$|[-_/:.])/;
const LIGHT_TIER_RE = /(?:^|[-_/:.])(flash|mini|nano|haiku|lite|small|8b|7b|3b|free)(?:$|[-_/:.])/;
const MID_TIER_RE = /(?:^|[-_/:.])(sonnet|pro|medium|plus|gpt-5|gpt-4o|deepseek|qwen)(?:$|[-_/:.])/;
const ASYNC_BATCH_VALUES = new Set(["async_batch", "async-batch", "batch", "async", "background", "flex"]);
const INTERACTIVE_VALUES = new Set(["interactive", "sync", "realtime", "real-time"]);
const TRUTHY_HEADER_VALUES = new Set(["1", "true", "yes"]);

function getHeaderValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name);
  }
  if (typeof headers === "object") {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && v != null) {
        return Array.isArray(v) ? String(v[0]) : String(v);
      }
    }
  }
  return null;
}

function isSingleTurnNoTools(body) {
  if (!body || typeof body !== "object") return true;
  if (Array.isArray(body.tools) && body.tools.length > 0) return false;
  if (Array.isArray(body.functions) && body.functions.length > 0) return false;
  if (Array.isArray(body.request?.tools) && body.request.tools.length > 0) return false;
  const geminiContents = Array.isArray(body.contents)
    ? body.contents
    : (Array.isArray(body.request?.contents) ? body.request.contents : null);
  const messages = Array.isArray(body.messages)
    ? body.messages
    : (Array.isArray(body.input) ? body.input : geminiContents);
  if (!messages) return true;
  let userCount = 0;
  for (const msg of messages) {
    if (msg?.role === "assistant" || msg?.role === "model") return false;
    if (msg?.role === "user" || !msg?.role) userCount += 1;
    if (userCount > 1) return false;
  }
  return true;
}

function normalizeGearLevel(raw) {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return GEARBOX_LEVELS.includes(upper) ? upper : null;
}

function pruneExpiredUpshiftSessions(now) {
  for (const [key, entry] of sessionUpshiftStore.entries()) {
    if (now - entry.updatedAt > UPSHIFT_SESSION_TTL_MS) {
      sessionUpshiftStore.delete(key);
    }
  }
}

export function detectSideChannelDownshift(body, headers) {
  const headerVal = getHeaderValue(headers, "x-9r-side-channel");
  if (typeof headerVal === "string") {
    const normalized = headerVal.trim().toLowerCase();
    if (L0_SIDE_CHANNEL_VALUES.has(normalized)) {
      return { downshifted: true, targetLevel: "L0", reason: `header:x-9r-side-channel=${normalized}` };
    }
    if (L1_SIDE_CHANNEL_VALUES.has(normalized)) {
      return { downshifted: true, targetLevel: "L1", reason: `header:x-9r-side-channel=${normalized}` };
    }
  }

  if (isSingleTurnNoTools(body)) {
    const text = extractPromptState(body, 305);
    if (text.length > 0 && text.length <= 300) {
      if (HEARTBEAT_PROMPT_RE.test(text)) {
        return { downshifted: true, targetLevel: "L0", reason: "prompt:heartbeat" };
      }
      if (SIDE_CHANNEL_PROMPT_RE.test(text)) {
        return { downshifted: true, targetLevel: "L1", reason: "prompt:side-channel" };
      }
    }
  }

  return { downshifted: false, targetLevel: null, reason: null };
}

export function getGearboxUpshiftState(sessionId, now = Date.now()) {
  if (!sessionId || typeof sessionId !== "string") return null;
  const entry = sessionUpshiftStore.get(sessionId);
  if (!entry) return null;
  if (now - entry.updatedAt > UPSHIFT_SESSION_TTL_MS) {
    sessionUpshiftStore.delete(sessionId);
    return null;
  }
  sessionUpshiftStore.delete(sessionId);
  sessionUpshiftStore.set(sessionId, entry);
  return { ...entry };
}

export function recordGearboxOutcome({ sessionId, success, errorType, emptyOutput, now = Date.now() } = {}) {
  if (!sessionId || typeof sessionId !== "string") return null;

  if (success === true && !emptyOutput) {
    sessionUpshiftStore.delete(sessionId);
    return { sessionId, failureStreak: 0, upshiftSteps: 0, lastErrorType: null, updatedAt: now };
  }

  const existing = getGearboxUpshiftState(sessionId, now);
  if (!existing && sessionUpshiftStore.size >= MAX_UPSHIFT_SESSIONS) {
    pruneExpiredUpshiftSessions(now);
    if (sessionUpshiftStore.size >= MAX_UPSHIFT_SESSIONS) {
      const oldestKey = sessionUpshiftStore.keys().next().value;
      if (oldestKey !== undefined) sessionUpshiftStore.delete(oldestKey);
    }
  }

  const failureStreak = (existing?.failureStreak || 0) + 1;
  const upshiftSteps = Math.min(4, failureStreak);
  const next = {
    sessionId,
    failureStreak,
    upshiftSteps,
    lastErrorType: errorType || null,
    updatedAt: now,
  };
  sessionUpshiftStore.delete(sessionId);
  sessionUpshiftStore.set(sessionId, next);
  return { ...next };
}

export function clearGearboxState() {
  sessionUpshiftStore.clear();
}

function normalizePhaseToolName(name) {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  return trimmed.startsWith("mcp__") ? (trimmed.split("__").pop() || trimmed) : trimmed;
}

function collectRecentToolNames(body) {
  const items = Array.isArray(body?.messages)
    ? body.messages
    : (Array.isArray(body?.input) ? body.input : null);
  if (!items || items.length < 2) return [];
  const names = [];
  const start = Math.max(0, items.length - 6);
  for (let i = start; i < items.length; i++) {
    const m = items[i];
    if (!m || typeof m !== "object") continue;
    if (m.type === "function_call" && typeof m.name === "string") {
      names.push(normalizePhaseToolName(m.name));
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const tn = tc?.function?.name || tc?.name;
        if (typeof tn === "string") names.push(normalizePhaseToolName(tn));
      }
    }
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === "tool_use" && typeof b.name === "string") {
          names.push(normalizePhaseToolName(b.name));
        }
      }
    }
  }
  return names;
}

export function detectTaskPhase({ body, headers } = {}) {
  const headerVal = getHeaderValue(headers, "x-9r-phase");
  if (typeof headerVal === "string" && headerVal.trim()) {
    const norm = headerVal.trim().toLowerCase();
    if (ARCHITECT_L4_PHASES.has(norm)) {
      return {
        phase: norm,
        role: GEARBOX_PHASES.ARCHITECT,
        targetLevel: "L4",
        reason: `header:x-9r-phase=${norm}`,
      };
    }
    if (ARCHITECT_L3_PHASES.has(norm)) {
      return {
        phase: norm,
        role: GEARBOX_PHASES.ARCHITECT,
        targetLevel: "L3",
        reason: `header:x-9r-phase=${norm}`,
      };
    }
    if (MECHANIC_PHASES.has(norm)) {
      return {
        phase: norm,
        role: GEARBOX_PHASES.MECHANIC,
        targetLevel: "L2",
        reason: `header:x-9r-phase=${norm}`,
      };
    }
    if (SCOUT_PHASES.has(norm)) {
      return {
        phase: norm,
        role: GEARBOX_PHASES.SCOUT,
        targetLevel: "L1",
        reason: `header:x-9r-phase=${norm}`,
      };
    }
  }

  const recentTools = collectRecentToolNames(body);
  if (recentTools.length > 0) {
    const promptText = extractPromptState(body, 2000);
    const hasHeavyPrompt = Boolean(promptText.match(HEAVY_SIGNAL_RE)?.length >= 2);
    if (!hasHeavyPrompt) {
      const hasMechanicTool = recentTools.some((t) => MECHANIC_TOOL_RE.test(t));
      if (hasMechanicTool) {
        return {
          phase: "mechanic",
          role: GEARBOX_PHASES.MECHANIC,
          targetLevel: "L2",
          reason: "auto:phase-mechanic",
        };
      }
      const allScoutTools = recentTools.every((t) => SCOUT_TOOL_RE.test(t));
      if (allScoutTools) {
        return {
          phase: "scout",
          role: GEARBOX_PHASES.SCOUT,
          targetLevel: "L1",
          reason: "auto:phase-scout",
        };
      }
    }
  }

  return { phase: null, role: null, targetLevel: null, reason: null };
}

export function classifyTaskGravity({ body, headers, modelMarker, sessionId } = {}) {
  const downshift = detectSideChannelDownshift(body, headers);
  if (downshift.downshifted) {
    return {
      level: downshift.targetLevel,
      score: downshift.targetLevel === "L0" ? 0 : 1,
      reason: downshift.reason,
      phase: null,
      role: null,
      downshifted: true,
      upshifted: false,
    };
  }

  const explicitHeader = normalizeGearLevel(getHeaderValue(headers, "x-9r-gear"));
  const explicitMarker = normalizeGearLevel(modelMarker);
  const explicitLevel = explicitHeader || explicitMarker;
  const phaseInfo = detectTaskPhase({ body, headers });
  if (explicitLevel) {
    const idx = GEARBOX_LEVELS.indexOf(explicitLevel);
    return {
      level: explicitLevel,
      score: idx,
      reason: explicitHeader ? `header:x-9r-gear=${explicitHeader}` : `marker:${explicitMarker}`,
      phase: phaseInfo.phase,
      role: phaseInfo.role,
      downshifted: false,
      upshifted: false,
    };
  }

  const upshiftState = getGearboxUpshiftState(sessionId);
  const upshiftSteps = upshiftState?.upshiftSteps || 0;

  if (phaseInfo.role && phaseInfo.targetLevel) {
    const baseIdx = GEARBOX_LEVELS.indexOf(phaseInfo.targetLevel);
    const finalIdx = Math.min(4, Math.max(0, baseIdx + upshiftSteps));
    const upshifted = finalIdx > baseIdx;
    return {
      level: GEARBOX_LEVELS[finalIdx],
      score: finalIdx,
      reason: upshifted ? `${phaseInfo.reason}+upshift(+${upshiftSteps})` : phaseInfo.reason,
      phase: phaseInfo.phase,
      role: phaseInfo.role,
      downshifted: phaseInfo.role === GEARBOX_PHASES.SCOUT && !upshifted,
      upshifted,
    };
  }

  const text = extractPromptState(body, 12000);
  const toolCount = Array.isArray(body?.tools)
    ? body.tools.length
    : (Array.isArray(body?.request?.tools) ? body.request.tools.length : 0);
  const geminiContents = Array.isArray(body?.contents)
    ? body.contents
    : (Array.isArray(body?.request?.contents) ? body.request.contents : null);
  const turnCount = Array.isArray(body?.messages)
    ? body.messages.length
    : (Array.isArray(body?.input)
      ? body.input.length
      : (geminiContents ? geminiContents.length : (text ? 1 : 0)));

  let score = 0;
  if (text.length > 4000) score += 3;
  else if (text.length > 1200) score += 2;
  else if (text.length > 250) score += 1;

  if (toolCount >= 5) score += 3;
  else if (toolCount >= 1) score += 2;

  if (turnCount >= 8) score += 2;
  else if (turnCount >= 4) score += 1;

  const heavyMatches = text.match(HEAVY_SIGNAL_RE);
  if (heavyMatches) {
    score += heavyMatches.length >= 4 ? 4 : (heavyMatches.length >= 2 ? 3 : 2);
  }
  if (CODE_OR_TRACE_RE.test(text)) {
    score += 1;
  }

  let baseIdx = 1;
  if (score === 0 && text.length <= 40 && toolCount === 0 && turnCount <= 1) {
    baseIdx = 0;
  } else if (score <= 1) {
    baseIdx = 1;
  } else if (score <= 3) {
    baseIdx = 2;
  } else if (score <= 6) {
    baseIdx = 3;
  } else {
    baseIdx = 4;
  }

  const finalIdx = Math.min(4, baseIdx + upshiftSteps);
  const upshifted = finalIdx > baseIdx;

  return {
    level: GEARBOX_LEVELS[finalIdx],
    score,
    reason: upshifted ? `heuristic+upshift(+${upshiftSteps})` : "heuristic",
    phase: null,
    role: null,
    downshifted: false,
    upshifted,
  };
}

export function scoreModelTier(modelStr) {
  const lower = String(modelStr || "").replace(/\([^()]+\)\s*$/, "").toLowerCase();
  if (GEMINI4_DECISION_RE.test(lower)) return 0;
  if (GEMINI4_HYDROGEN_RE.test(lower)) return 1;
  if (GEMINI4_ARGON_RE.test(lower)) return 2;
  if (GEMINI4_NEON_RE.test(lower)) return 3;
  if (GEMINI4_CARBON_RE.test(lower)) return 4;
  if (LIGHT_TIER_RE.test(lower)) return 1;
  if (HEAVY_TIER_RE.test(lower)) return 4;
  if (MID_TIER_RE.test(lower)) return 2;
  return 2;
}

export function selectGearboxModels({ models, level, stickyModel, preferDownshift } = {}) {
  if (!Array.isArray(models)) return [];
  if (models.length <= 1) return [...models];

  const effectiveLevel = preferDownshift ? "L1" : (normalizeGearLevel(level) || "L2");
  const targetTier = GEARBOX_LEVELS.indexOf(effectiveLevel);
  const isTierMatch = (tier) => {
    if (effectiveLevel === "L0" || effectiveLevel === "L1") return tier <= 1;
    if (effectiveLevel === "L2") return tier === 2 || tier === 3;
    return tier >= 3;
  };

  return models
    .map((model, index) => {
      const tier = scoreModelTier(model);
      return {
        model,
        index,
        matched: isTierMatch(tier),
        distance: Math.abs(tier - targetTier),
      };
    })
    .sort((a, b) => {
      if (a.matched !== b.matched) return a.matched ? -1 : 1;
      if (a.matched && a.distance !== b.distance) return a.distance - b.distance;
      if (stickyModel && !preferDownshift) {
        if (a.model === stickyModel && b.model !== stickyModel) return -1;
        if (b.model === stickyModel && a.model !== stickyModel) return 1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.model);
}

export function resolveSlaClass({ body, headers } = {}) {
  const slaHeader = getHeaderValue(headers, "x-9r-sla");
  if (typeof slaHeader === "string" && slaHeader.trim()) {
    const norm = slaHeader.trim().toLowerCase();
    if (ASYNC_BATCH_VALUES.has(norm)) return "async_batch";
    if (INTERACTIVE_VALUES.has(norm)) return "interactive";
  }

  for (const hName of ["x-9r-batch", "x-9r-background"]) {
    const val = getHeaderValue(headers, hName);
    if (typeof val === "string" && TRUTHY_HEADER_VALUES.has(val.trim().toLowerCase())) {
      return "async_batch";
    }
  }

  if (body && typeof body === "object") {
    if (body.background === true || body.batch === true || body.async === true) {
      return "async_batch";
    }
    for (const field of [body.sla, body.service_tier, body.metadata?.sla]) {
      if (typeof field === "string" && ASYNC_BATCH_VALUES.has(field.trim().toLowerCase())) {
        return "async_batch";
      }
    }
    if (body.metadata?.batch === true || body.metadata?.background === true) {
      return "async_batch";
    }
    if (typeof body.model === "string" && /\[(batch|async[_-]?batch|background)\]$/i.test(body.model.trim())) {
      return "async_batch";
    }
  }

  return "interactive";
}

export function selectSlaAwareModels({ models, body, headers, stickyModel } = {}) {
  if (!Array.isArray(models)) return [];
  if (models.length <= 1) return [...models];

  const sla = resolveSlaClass({ body, headers });
  if (sla === "interactive") {
    if (stickyModel && models.includes(stickyModel)) {
      return [stickyModel, ...models.filter((m) => m !== stickyModel)];
    }
    return [...models];
  }

  return models
    .map((model, index) => ({
      model,
      index,
      tier: scoreModelTier(model),
    }))
    .sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.index - b.index))
    .map((entry) => entry.model);
}