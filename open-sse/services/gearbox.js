import { extractPromptState } from "./systemoneRouter.js";

export const GEARBOX_LEVELS = Object.freeze(["L0", "L1", "L2", "L3", "L4"]);

const MAX_UPSHIFT_SESSIONS = 2000;
const UPSHIFT_SESSION_TTL_MS = 30 * 60_000;
const sessionUpshiftStore = new Map();

const L0_SIDE_CHANNEL_VALUES = new Set(["heartbeat", "ping", "health", "healthcheck"]);
const L1_SIDE_CHANNEL_VALUES = new Set(["1", "true", "title", "autocomplete", "compact", "summary", "classify"]);
const HEARTBEAT_PROMPT_RE = /^(?:ping|health\s*check|healthcheck|heartbeat)\b/i;
const SIDE_CHANNEL_PROMPT_RE = /\b(?:generate a short title|summarize this conversation|extract keywords|classify)\b/i;
const HEAVY_SIGNAL_RE = /\b(?:refactor|architecture|migration|concurrency|security|audit|debug|stack\s*trace|root\s*cause|deadlock|race\s*condition|proof|theorem|optimize)\b/gi;
const CODE_OR_TRACE_RE = /```|Error:|Exception:|\bat\s+\S+:\d+/;

const HEAVY_TIER_RE = /(?:^|[-_/:.])(pro-max|ultra|opus|fable|astra|sol|o1|o3|o4|reasoner|thinking|max)(?:$|[-_/:.])/;
const LIGHT_TIER_RE = /(?:^|[-_/:.])(flash|mini|nano|haiku|lite|small|8b|7b|3b|free)(?:$|[-_/:.])/;
const MID_TIER_RE = /(?:^|[-_/:.])(sonnet|pro|medium|plus|gpt-5|gpt-4o|deepseek|qwen)(?:$|[-_/:.])/;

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

export function classifyTaskGravity({ body, headers, modelMarker, sessionId } = {}) {
  const downshift = detectSideChannelDownshift(body, headers);
  if (downshift.downshifted) {
    return {
      level: downshift.targetLevel,
      score: downshift.targetLevel === "L0" ? 0 : 1,
      reason: downshift.reason,
      downshifted: true,
      upshifted: false,
    };
  }

  const explicitHeader = normalizeGearLevel(getHeaderValue(headers, "x-9r-gear"));
  const explicitMarker = normalizeGearLevel(modelMarker);
  const explicitLevel = explicitHeader || explicitMarker;
  if (explicitLevel) {
    const idx = GEARBOX_LEVELS.indexOf(explicitLevel);
    return {
      level: explicitLevel,
      score: idx,
      reason: explicitHeader ? `header:x-9r-gear=${explicitHeader}` : `marker:${explicitMarker}`,
      downshifted: false,
      upshifted: false,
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

  const upshiftState = getGearboxUpshiftState(sessionId);
  const upshiftSteps = upshiftState?.upshiftSteps || 0;
  const finalIdx = Math.min(4, baseIdx + upshiftSteps);
  const upshifted = finalIdx > baseIdx;

  return {
    level: GEARBOX_LEVELS[finalIdx],
    score,
    reason: upshifted ? `heuristic+upshift(+${upshiftSteps})` : "heuristic",
    downshifted: false,
    upshifted,
  };
}

export function scoreModelTier(modelStr) {
  const lower = String(modelStr || "").toLowerCase();
  if (LIGHT_TIER_RE.test(lower)) return 1;
  if (HEAVY_TIER_RE.test(lower)) return 4;
  if (MID_TIER_RE.test(lower)) return 2;
  return 2;
}

export function selectGearboxModels({ models, level, stickyModel, preferDownshift } = {}) {
  if (!Array.isArray(models)) return [];
  if (models.length <= 1) return [...models];

  const effectiveLevel = preferDownshift ? "L1" : (normalizeGearLevel(level) || "L2");
  const isTierMatch = (tier) => {
    if (effectiveLevel === "L0" || effectiveLevel === "L1") return tier <= 1;
    if (effectiveLevel === "L2") return tier === 2;
    return tier >= 3;
  };

  return models
    .map((model, index) => ({
      model,
      index,
      matched: isTierMatch(scoreModelTier(model)),
    }))
    .sort((a, b) => {
      if (a.matched !== b.matched) return a.matched ? -1 : 1;
      if (stickyModel && !preferDownshift) {
        if (a.model === stickyModel && b.model !== stickyModel) return -1;
        if (b.model === stickyModel && a.model !== stickyModel) return 1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.model);
}
