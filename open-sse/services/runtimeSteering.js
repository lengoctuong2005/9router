import { redactSecretText } from "../utils/secretRedactor.js";

export const RING_BUFFER_MAX_TOKENS = 300;

const MAX_SESSIONS = 1000;
const MAX_PENDING_DIRECTIVES = 8;
const MAX_DIRECTIVE_CHARS = 2000;
const DEFAULT_TTL_MS = 15 * 60_000;
const MAX_THRASH_WINDOW = 10;
const THRASH_REPEAT_THRESHOLD = 3;
const THRASH_ABORT_THRESHOLD = 5;
const REASONING_SPIN_TOKENS = 4000;
const REASONING_ABORT_TOKENS = 8000;

function getStore() {
  if (!globalThis._9routerRuntimeSteering) {
    globalThis._9routerRuntimeSteering = new Map();
  }
  return globalThis._9routerRuntimeSteering;
}

function normalizeSessionId(sessionId) {
  return typeof sessionId === "string" ? sessionId.trim() : "";
}

export function estimateTokens(text) {
  const s = String(text || "");
  return s ? Math.ceil(s.length / 4) : 0;
}

function getOrCreateSession(sessionId) {
  const store = getStore();
  let entry = store.get(sessionId);
  if (entry) {
    store.delete(sessionId);
    store.set(sessionId, entry);
    return entry;
  }
  if (store.size >= MAX_SESSIONS) {
    const oldestKey = store.keys().next().value;
    if (oldestKey !== undefined) {
      store.delete(oldestKey);
    }
  }
  entry = { chunks: [], tokens: 0, updatedAt: 0, directives: [], thrash: { editTargets: [], errorSigs: [] } };
  store.set(sessionId, entry);
  return entry;
}

export function pushRingTokens(sessionId, text, { role = "assistant", now = Date.now() } = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    return { sessionId: "", tokens: 0, chunkCount: 0 };
  }
  let redacted = redactSecretText(String(text || ""));
  if (!redacted) {
    const existing = getStore().get(sid);
    return {
      sessionId: sid,
      tokens: existing ? existing.tokens : 0,
      chunkCount: existing ? existing.chunks.length : 0,
    };
  }
  if (estimateTokens(redacted) > RING_BUFFER_MAX_TOKENS) {
    redacted = redacted.slice(-(RING_BUFFER_MAX_TOKENS * 4));
  }
  const entry = getOrCreateSession(sid);
  const chunkTokens = estimateTokens(redacted);
  entry.chunks.push({
    role: String(role || "assistant"),
    text: redacted,
    tokens: chunkTokens,
    ts: now,
  });
  let total = entry.chunks.reduce((sum, c) => sum + c.tokens, 0);
  while (total > RING_BUFFER_MAX_TOKENS && entry.chunks.length > 1) {
    const removed = entry.chunks.shift();
    total -= removed.tokens;
  }
  if (total > RING_BUFFER_MAX_TOKENS && entry.chunks.length === 1) {
    const only = entry.chunks[0];
    only.text = only.text.slice(-(RING_BUFFER_MAX_TOKENS * 4));
    only.tokens = estimateTokens(only.text);
    total = only.tokens;
  }
  entry.tokens = total;
  entry.updatedAt = now;
  return { sessionId: sid, tokens: entry.tokens, chunkCount: entry.chunks.length };
}

function sanitizeSteeringText(text) {
  return redactSecretText(String(text || ""))
    .replace(/<\/?(?:operator_steering|runtime_tail_context)\b[^>]*>/gi, "[STRIPPED_TAG]");
}

export function getRingSnapshot(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    return { sessionId: "", text: "", tokens: 0, updatedAt: 0 };
  }
  const entry = getStore().get(sid);
  if (!entry) {
    return { sessionId: sid, text: "", tokens: 0, updatedAt: 0 };
  }
  const joined = redactSecretText(entry.chunks.map((c) => c.text).join("\n"));
  return {
    sessionId: sid,
    text: joined,
    tokens: entry.tokens,
    updatedAt: entry.updatedAt,
  };
}

export function enqueueSteeringDirective(
  sessionId,
  directive,
  { source = "operator", ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}
) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("Invalid sessionId");
    err.statusCode = 400;
    throw err;
  }
  if (typeof directive !== "string" || !directive.trim() || directive.length > MAX_DIRECTIVE_CHARS) {
    const err = new Error("Invalid directive");
    err.statusCode = 400;
    throw err;
  }
  const redacted = redactSecretText(directive.trim());
  if (!redacted) {
    const err = new Error("Invalid directive");
    err.statusCode = 400;
    throw err;
  }
  const entry = getOrCreateSession(sid);
  entry.directives = entry.directives.filter((d) => d.expiresAt > now);
  if (entry.directives.length >= MAX_PENDING_DIRECTIVES) {
    entry.directives.shift();
  }
  const ttl = Math.max(1000, Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : DEFAULT_TTL_MS);
  entry.directives.push({
    directive: redacted,
    source: String(source || "operator").slice(0, 64),
    createdAt: now,
    expiresAt: now + ttl,
  });
  return {
    queued: true,
    sessionId: sid,
    count: entry.directives.length,
    directive: redacted,
  };
}

export function peekSteeringDirectives(sessionId, now = Date.now()) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return [];
  const entry = getStore().get(sid);
  if (!entry) return [];
  return entry.directives.filter((d) => d.expiresAt > now).map((d) => ({ ...d }));
}

export function consumeSteeringDirectives(sessionId, now = Date.now()) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return [];
  const entry = getStore().get(sid);
  if (!entry) return [];
  const active = entry.directives.filter((d) => d.expiresAt > now).map((d) => ({ ...d }));
  entry.directives = [];
  return active;
}

export function formatOperatorSteeringBlock(directives) {
  const list = Array.isArray(directives) ? directives : [];
  if (list.length === 0) return "";
  const lines = [];
  for (const item of list) {
    if (typeof item === "string") {
      const clean = sanitizeSteeringText(item).trim();
      if (clean) lines.push(`- ${clean}`);
    } else if (item && typeof item.directive === "string" && item.directive.trim()) {
      const clean = sanitizeSteeringText(item.directive).trim();
      if (clean) lines.push(`- [${item.source || "operator"}] ${clean}`);
    }
  }
  if (lines.length === 0) return "";
  return `<operator_steering>\n${lines.join("\n")}\n</operator_steering>`;
}

export function computeThrashIndex(
  sessionId,
  { editTarget = "", errorSig = "", reasoningTokens = 0, toolCallsCount = 0 } = {}
) {
  const sid = normalizeSessionId(sessionId);
  const target = typeof editTarget === "string" ? editTarget.trim() : "";
  const rawSig = typeof errorSig === "string" ? errorSig.trim() : "";
  const sig = rawSig ? redactSecretText(rawSig).slice(0, 200) : "";
  const rTokens = Number.isFinite(Number(reasoningTokens)) ? Math.max(0, Number(reasoningTokens)) : 0;
  const tCalls = Number.isFinite(Number(toolCallsCount)) ? Math.max(0, Number(toolCallsCount)) : 0;

  let editCount = 0;
  let errorCount = 0;

  if (sid) {
    const entry = getOrCreateSession(sid);
    if (!entry.thrash) {
      entry.thrash = { editTargets: [], errorSigs: [] };
    }
    if (target) {
      entry.thrash.editTargets.push(target);
      if (entry.thrash.editTargets.length > MAX_THRASH_WINDOW) {
        entry.thrash.editTargets.shift();
      }
      for (const t of entry.thrash.editTargets) {
        if (t === target) editCount += 1;
      }
    }
    if (sig) {
      entry.thrash.errorSigs.push(sig);
      if (entry.thrash.errorSigs.length > MAX_THRASH_WINDOW) {
        entry.thrash.errorSigs.shift();
      }
      for (const s of entry.thrash.errorSigs) {
        if (s === sig) errorCount += 1;
      }
    }
  }

  const editThrash = editCount >= THRASH_REPEAT_THRESHOLD;
  const errorThrash = errorCount >= THRASH_REPEAT_THRESHOLD;
  const reasoningSpin = rTokens >= REASONING_SPIN_TOKENS && tCalls === 0;

  const editScore = editCount >= 2 ? Math.min(1, 0.35 + (editCount - 2) * 0.35) : 0;
  const errorScore = errorCount >= 1 ? Math.min(1, 0.2 + (errorCount - 1) * 0.25) : 0;
  const reasoningScore = tCalls === 0 && rTokens > 0
    ? (reasoningSpin
      ? Math.min(1, 0.75 + ((rTokens - REASONING_SPIN_TOKENS) / REASONING_SPIN_TOKENS) * 0.25)
      : Math.min(0.5, (rTokens / REASONING_SPIN_TOKENS) * 0.5))
    : 0;

  const score = Math.min(1, Number((editScore + errorScore + reasoningScore).toFixed(4)));
  const thrashing = editThrash || errorThrash || reasoningSpin;

  if (!thrashing) {
    return { score, thrashing: false, reason: null, recommendedAction: null };
  }

  const reasons = [];
  if (editThrash) reasons.push(`repeated_edit_target:${target}(${editCount})`);
  if (errorThrash) reasons.push(`repeated_error_sig(${errorCount})`);
  if (reasoningSpin) reasons.push(`reasoning_spin(${rTokens})`);

  const severe =
    reasons.length >= 2 ||
    editCount >= THRASH_ABORT_THRESHOLD ||
    errorCount >= THRASH_ABORT_THRESHOLD ||
    (reasoningSpin && rTokens >= REASONING_ABORT_TOKENS);

  return {
    score,
    thrashing: true,
    reason: reasons.join("; "),
    recommendedAction: severe ? "abort" : "escalate",
  };
}

export function clearSteeringSession(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { cleared: false, sessionId: "" };
  const cleared = getStore().delete(sid);
  return { cleared, sessionId: sid };
}

export function resetAllSteeringState() {
  getStore().clear();
}
