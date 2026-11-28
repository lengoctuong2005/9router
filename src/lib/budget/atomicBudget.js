import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import { getAdapter } from "../db/driver.js";
import { parseJson, stringifyJson } from "../db/helpers/jsonCol.js";

if (!globalThis._9routerBudgetAlertEmitter) {
  globalThis._9routerBudgetAlertEmitter = new EventEmitter();
  globalThis._9routerBudgetAlertEmitter.setMaxListeners(50);
}

export const budgetAlertEmitter = globalThis._9routerBudgetAlertEmitter;

const SESSION_KV_SCOPE = "atomic_budget_sessions";
const WINDOW_MS = 60 * 1000;
const DEFAULT_TRIP_TTL_MS = 5 * 60 * 1000;
const DEFAULT_VERIFY_RESERVE_PCT = 0.15;
const DEFAULT_RPM_LIMIT = 60;
const DEFAULT_ERROR_REPEAT_LIMIT = 4;

function createLedgerState() {
  return {
    hydrated: false,
    adapter: null,
    date: "",
    globalSpentUsd: 0,
    byApiKeySpent: Object.create(null),
    bySessionSpent: Object.create(null),
    pendingGlobalUsd: 0,
    pendingByApiKey: Object.create(null),
    pendingBySession: Object.create(null),
    reservations: new Map(),
    rpmWindows: new Map(),
    costWindows: new Map(),
    errorStreaks: new Map(),
    trippedScopes: new Map(),
  };
}

function getState() {
  if (!globalThis._9routerAtomicBudget) {
    globalThis._9routerAtomicBudget = createLedgerState();
  }
  return globalThis._9routerAtomicBudget;
}

export function resetAtomicBudgetState() {
  globalThis._9routerAtomicBudget = createLedgerState();
}

export function invalidateAtomicBudget() {
  const state = getState();
  state.hydrated = false;
}

function getLocalDateKey(timestamp) {
  const d = timestamp ? new Date(timestamp) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function normalizeApiKeyId(apiKey) {
  return typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : "local-no-key";
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v == null ? null : String(v);
  }
  return null;
}

export function isVerifyPhaseRequest(headers) {
  const phase = String(getHeader(headers, "x-9r-phase") || "").trim().toLowerCase();
  if (phase === "verify") return true;
  const flag = String(getHeader(headers, "x-9r-verify") || "").trim().toLowerCase();
  return flag === "1" || flag === "true";
}

export function parseSessionBudgetHeader(headers) {
  const raw = getHeader(headers, "x-9r-session-budget-usd");
  if (raw == null || raw === "") return 0;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function resolveReservePct(settings) {
  const raw = settings?.verificationReservePct;
  if (raw === undefined || raw === null) return DEFAULT_VERIFY_RESERVE_PCT;
  const val = Number(raw);
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.min(0.95, val);
}

function emitBudgetAlert(payload) {
  const event = { ...payload, timestamp: new Date().toISOString() };
  try {
    budgetAlertEmitter.emit("alert", event);
  } catch {}
  return event;
}

export async function ensureBudgetHydrated() {
  const db = await getAdapter();
  const date = getLocalDateKey();
  const state = getState();
  if (state.hydrated && state.adapter === db && state.date === date) {
    return state;
  }

  const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [date]);
  const day = row ? parseJson(row.data, {}) : {};

  let globalSpentUsd = Number(day.cost || 0);
  const byApiKeySpent = Object.create(null);
  for (const v of Object.values(day.byApiKey || {})) {
    const keyId = normalizeApiKeyId(v?.apiKey);
    byApiKeySpent[keyId] = (byApiKeySpent[keyId] || 0) + Number(v?.cost || 0);
  }

  try {
    const usageRepo = await import("../db/repos/usageRepo.js");
    const cachedSummary = await usageRepo.getTodayCostSummaryCached?.();
    if (cachedSummary && Number.isFinite(cachedSummary.totalCostUsd)) {
      if (cachedSummary.totalCostUsd > globalSpentUsd) {
        globalSpentUsd = cachedSummary.totalCostUsd;
      }
      if (cachedSummary.byApiKey && typeof cachedSummary.byApiKey === "object") {
        for (const [k, v] of Object.entries(cachedSummary.byApiKey)) {
          const keyId = normalizeApiKeyId(k);
          const c = Number(v?.costUsd || 0);
          if (c > (byApiKeySpent[keyId] || 0)) {
            byApiKeySpent[keyId] = c;
          }
        }
      }
    }
  } catch {}

  const bySessionSpent = Object.create(null);
  try {
    const kvRows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [SESSION_KV_SCOPE]);
    for (const kr of kvRows) {
      const parsed = parseJson(kr.value, null);
      if (parsed && parsed.date === date && Number.isFinite(parsed.costUsd)) {
        bySessionSpent[kr.key] = parsed.costUsd;
      }
    }
  } catch {}

  if (state.date && state.date !== date) {
    state.pendingGlobalUsd = 0;
    state.pendingByApiKey = Object.create(null);
    state.pendingBySession = Object.create(null);
    state.reservations.clear();
  }

  state.adapter = db;
  state.date = date;
  state.globalSpentUsd = globalSpentUsd;
  state.byApiKeySpent = byApiKeySpent;
  state.bySessionSpent = bySessionSpent;
  state.hydrated = true;
  return state;
}

export function syncUsageToBudgetLedger({ dateKey, apiKey, costUsd = 0, sessionId = null, adapter = null }) {
  const state = getState();
  const today = getLocalDateKey();
  const targetDate = dateKey || today;
  const cost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;

  if (!state.hydrated || (adapter && state.adapter !== adapter) || state.date !== targetDate) {
    if (targetDate === today) {
      state.hydrated = false;
    }
    return;
  }

  state.globalSpentUsd += cost;
  const keyId = normalizeApiKeyId(apiKey);
  state.byApiKeySpent[keyId] = (state.byApiKeySpent[keyId] || 0) + cost;

  if (sessionId) {
    state.bySessionSpent[sessionId] = (state.bySessionSpent[sessionId] || 0) + cost;
    persistSessionSpend(adapter || state.adapter, sessionId, targetDate, state.bySessionSpent[sessionId]);
  }

  if (cost > 0) {
    const now = Date.now();
    const scopeKey = sessionId || keyId;
    const win = state.costWindows.get(scopeKey) || [];
    win.push({ ts: now, costUsd: cost });
    state.costWindows.set(scopeKey, win.filter((e) => now - e.ts < WINDOW_MS));
  }
}

function checkLayerCap({ layer, limit, spent, pending, estimatedCost, isVerify, reservePct }) {
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const effectiveCap = isVerify ? limit : limit * (1 - reservePct);
  const current = spent + pending;
  const projected = current + estimatedCost;
  if (current >= effectiveCap || (estimatedCost > 0 && projected > effectiveCap)) {
    return {
      layer,
      limit,
      effectiveCap,
      spent,
      pending,
      projected,
      isVerify,
    };
  }
  return null;
}

export async function reserveBudgetSlot({
  settings = {},
  apiKey = null,
  sessionId = null,
  headers = null,
  estimatedCostUsd = 0,
} = {}) {
  const state = await ensureBudgetHydrated();
  const keyId = normalizeApiKeyId(apiKey);
  const isVerify = isVerifyPhaseRequest(headers);
  const reservePct = resolveReservePct(settings);
  const est = Number.isFinite(estimatedCostUsd) && estimatedCostUsd > 0 ? estimatedCostUsd : 0;

  const headerSessionLimit = parseSessionBudgetHeader(headers);
  const settingsSessionLimit = Number(settings.sessionBudgetUsd || 0);
  const sessionLimit = headerSessionLimit > 0 ? headerSessionLimit : (Number.isFinite(settingsSessionLimit) && settingsSessionLimit > 0 ? settingsSessionLimit : 0);
  const effectiveSessionId = sessionId || (headerSessionLimit > 0 ? "ephemeral-session" : null);

  const globalLimit = Number(settings.dailyBudgetUsd || 0);
  const rawPerKeyLimit = settings.perKeyDailyBudgetUsd ?? settings.perKeyBudgetUsd ?? 0;
  const perKeyLimit = Number(rawPerKeyLimit || 0);

  const globalViolation = checkLayerCap({
    layer: "global_daily",
    limit: globalLimit,
    spent: state.globalSpentUsd,
    pending: state.pendingGlobalUsd,
    estimatedCost: est,
    isVerify,
    reservePct,
  });
  if (globalViolation) {
    emitBudgetAlert({ type: "budget_exceeded", ...globalViolation, apiKey: keyId, sessionId: effectiveSessionId });
    return { allowed: false, ...globalViolation };
  }

  const keyViolation = checkLayerCap({
    layer: "per_key_daily",
    limit: perKeyLimit,
    spent: state.byApiKeySpent[keyId] || 0,
    pending: state.pendingByApiKey[keyId] || 0,
    estimatedCost: est,
    isVerify,
    reservePct,
  });
  if (keyViolation) {
    emitBudgetAlert({ type: "budget_exceeded", ...keyViolation, apiKey: keyId, sessionId: effectiveSessionId });
    return { allowed: false, ...keyViolation };
  }

  if (effectiveSessionId && sessionLimit > 0) {
    const sessionViolation = checkLayerCap({
      layer: "session",
      limit: sessionLimit,
      spent: state.bySessionSpent[effectiveSessionId] || 0,
      pending: state.pendingBySession[effectiveSessionId] || 0,
      estimatedCost: est,
      isVerify,
      reservePct,
    });
    if (sessionViolation) {
      emitBudgetAlert({ type: "budget_exceeded", ...sessionViolation, apiKey: keyId, sessionId: effectiveSessionId });
      return { allowed: false, ...sessionViolation };
    }
  }

  const reservationId = crypto.randomUUID();
  state.pendingGlobalUsd += est;
  state.pendingByApiKey[keyId] = (state.pendingByApiKey[keyId] || 0) + est;
  if (effectiveSessionId) {
    state.pendingBySession[effectiveSessionId] = (state.pendingBySession[effectiveSessionId] || 0) + est;
  }
  state.reservations.set(reservationId, {
    id: reservationId,
    keyId,
    sessionId: effectiveSessionId,
    reservedCostUsd: est,
    date: state.date,
    createdAt: Date.now(),
  });

  return {
    allowed: true,
    reservationId,
    isVerify,
    reservedCostUsd: est,
  };
}

export function reconcileBudgetSlot(reservationId, actualCostUsd = 0, { recordSpend = true } = {}) {
  if (!reservationId) return null;
  const state = getState();
  const res = state.reservations.get(reservationId);
  if (!res) return null;

  state.reservations.delete(reservationId);

  const reserved = res.reservedCostUsd || 0;
  state.pendingGlobalUsd = Math.max(0, state.pendingGlobalUsd - reserved);
  if (state.pendingByApiKey[res.keyId] !== undefined) {
    state.pendingByApiKey[res.keyId] = Math.max(0, state.pendingByApiKey[res.keyId] - reserved);
  }
  if (res.sessionId && state.pendingBySession[res.sessionId] !== undefined) {
    state.pendingBySession[res.sessionId] = Math.max(0, state.pendingBySession[res.sessionId] - reserved);
  }

  const actual = Number.isFinite(actualCostUsd) && actualCostUsd > 0 ? actualCostUsd : 0;
  if (recordSpend && actual > 0 && res.date === state.date) {
    state.globalSpentUsd += actual;
    state.byApiKeySpent[res.keyId] = (state.byApiKeySpent[res.keyId] || 0) + actual;
    if (res.sessionId) {
      state.bySessionSpent[res.sessionId] = (state.bySessionSpent[res.sessionId] || 0) + actual;
      persistSessionSpend(state.adapter, res.sessionId, state.date, state.bySessionSpent[res.sessionId]);
    }
    const now = Date.now();
    const scopeKey = res.sessionId || res.keyId;
    const win = state.costWindows.get(scopeKey) || [];
    win.push({ ts: now, costUsd: actual });
    state.costWindows.set(scopeKey, win.filter((e) => now - e.ts < WINDOW_MS));
  }

  return {
    reservationId,
    releasedCostUsd: reserved,
    actualCostUsd: actual,
  };
}

function persistSessionSpend(adapter, sessionId, date, costUsd) {
  if (!adapter || !sessionId) return;
  try {
    adapter.run(
      `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
      [SESSION_KV_SCOPE, sessionId, stringifyJson({ date, costUsd })]
    );
  } catch {}
}

function extractTrailingToolErrorSignature(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : (Array.isArray(body?.input) ? body.input : null);
  if (!msgs || msgs.length === 0) return null;
  const last = msgs[msgs.length - 1];
  if (!last) return null;

  if (last.role === "tool" && last.content != null) {
    const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
    if (/\b(error|exception|failed|enoent|econnrefused|traceback)\b/i.test(text)) {
      return text.slice(0, 200);
    }
    return null;
  }

  if (Array.isArray(last.content)) {
    for (let i = last.content.length - 1; i >= 0; i--) {
      const part = last.content[i];
      if (part?.type === "tool_result" && part?.is_error) {
        const text = typeof part.content === "string" ? part.content : JSON.stringify(part.content ?? "");
        return text.slice(0, 200) || "tool_result_error";
      }
    }
  }
  return null;
}

export function recordToolErrorSignature(scopeKey, signature, limit = DEFAULT_ERROR_REPEAT_LIMIT, now = Date.now()) {
  if (!scopeKey) return { tripped: false, consecutive: 0 };
  const state = getState();
  const normalized = signature == null ? "" : String(signature).trim();
  if (!normalized) {
    state.errorStreaks.delete(scopeKey);
    return { tripped: false, consecutive: 0 };
  }

  const prev = state.errorStreaks.get(scopeKey);
  const consecutive = prev && prev.signature === normalized ? prev.consecutive + 1 : 1;
  state.errorStreaks.set(scopeKey, { signature: normalized, consecutive });

  const effectiveLimit = Number.isFinite(limit) && limit > 0 ? limit : 0;
  if (effectiveLimit > 0 && consecutive >= effectiveLimit) {
    const trip = {
      tripped: true,
      reason: "runaway_tool_error_loop",
      scopeKey,
      consecutive,
      limit: effectiveLimit,
      signature: normalized,
      trippedAt: now,
      expiresAt: now + DEFAULT_TRIP_TTL_MS,
    };
    state.trippedScopes.set(scopeKey, trip);
    emitBudgetAlert({ type: "runaway_kill_switch", ...trip });
    return trip;
  }

  return { tripped: false, consecutive, signature: normalized };
}

export function resetToolErrorSignature(scopeKey) {
  if (!scopeKey) return;
  const state = getState();
  state.errorStreaks.delete(scopeKey);
  state.trippedScopes.delete(scopeKey);
}

export function checkRunawayGuard({
  settings = {},
  apiKey = null,
  sessionId = null,
  body = null,
  now = Date.now(),
} = {}) {
  const state = getState();
  const keyId = normalizeApiKeyId(apiKey);
  const scopeKey = sessionId || keyId;

  const existingTrip = state.trippedScopes.get(scopeKey);
  if (existingTrip) {
    const expiresAt = existingTrip.expiresAt ?? ((existingTrip.trippedAt ?? 0) + DEFAULT_TRIP_TTL_MS);
    if (now < expiresAt) {
      return existingTrip;
    }
    state.trippedScopes.delete(scopeKey);
    state.errorStreaks.delete(scopeKey);
  }

  const errLimit = settings.runawayErrorRepeatLimit !== undefined
    ? Number(settings.runawayErrorRepeatLimit)
    : DEFAULT_ERROR_REPEAT_LIMIT;
  if (body) {
    const sig = extractTrailingToolErrorSignature(body);
    if (sig) {
      const errRes = recordToolErrorSignature(scopeKey, sig, errLimit, now);
      if (errRes.tripped) return errRes;
    } else {
      resetToolErrorSignature(scopeKey);
    }
  }

  const rpmLimit = settings.runawayRpmLimit !== undefined
    ? Number(settings.runawayRpmLimit)
    : DEFAULT_RPM_LIMIT;
  if (Number.isFinite(rpmLimit) && rpmLimit > 0) {
    const win = (state.rpmWindows.get(scopeKey) || []).filter((ts) => now - ts < WINDOW_MS);
    if (win.length >= rpmLimit) {
      state.rpmWindows.set(scopeKey, win);
      const trip = {
        tripped: true,
        reason: "runaway_rpm_exceeded",
        scopeKey,
        rpm: win.length,
        limit: rpmLimit,
      };
      emitBudgetAlert({ type: "runaway_kill_switch", ...trip });
      return trip;
    }
    win.push(now);
    state.rpmWindows.set(scopeKey, win);
  }

  const velocityLimit = Number(settings.runawayCostVelocityUsdPerMin || 0);
  if (Number.isFinite(velocityLimit) && velocityLimit > 0) {
    const costWin = (state.costWindows.get(scopeKey) || []).filter((e) => now - e.ts < WINDOW_MS);
    state.costWindows.set(scopeKey, costWin);
    const windowCost = costWin.reduce((sum, e) => sum + e.costUsd, 0);
    if (windowCost >= velocityLimit) {
      const trip = {
        tripped: true,
        reason: "runaway_cost_velocity",
        scopeKey,
        windowCostUsd: windowCost,
        limit: velocityLimit,
      };
      emitBudgetAlert({ type: "runaway_kill_switch", ...trip });
      return trip;
    }
  }

  return { tripped: false, scopeKey };
}

export function getAtomicBudgetSnapshot() {
  const state = getState();
  return {
    hydrated: state.hydrated,
    date: state.date,
    globalSpentUsd: state.globalSpentUsd,
    pendingGlobalUsd: state.pendingGlobalUsd,
    byApiKeySpent: { ...state.byApiKeySpent },
    pendingByApiKey: { ...state.pendingByApiKey },
    bySessionSpent: { ...state.bySessionSpent },
    pendingBySession: { ...state.pendingBySession },
    activeReservations: state.reservations.size,
  };
}
