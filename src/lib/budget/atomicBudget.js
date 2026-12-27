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
const RESERVATION_TTL_MS = 15 * 60 * 1000;
const DEAD_PID_GRACE_MS = 15 * 1000;
const BUDGET_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_TRIP_TTL_MS = 5 * 60 * 1000;
const DEFAULT_VERIFY_RESERVE_PCT = 0.15;
const DEFAULT_RPM_LIMIT = 60;
const DEFAULT_ERROR_REPEAT_LIMIT = 4;
const BUSY_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const _ensuredBudgetAdapters = new WeakSet();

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
  const existingDb = globalThis._9routerAtomicBudget?.adapter || global._dbAdapter?.instance;
  if (existingDb && typeof existingDb.run === "function") {
    try {
      existingDb.run(`DELETE FROM atomic_budget_reservations`);
      existingDb.run(`DELETE FROM atomic_budget_ledger`);
      existingDb.run(`DELETE FROM atomic_budget_settled`);
    } catch {}
  }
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

export function hasAnyBudgetCap(settings = {}, headers = null) {
  return (
    Number(settings?.dailyBudgetUsd) > 0 ||
    Number(settings?.perKeyDailyBudgetUsd ?? settings?.perKeyBudgetUsd) > 0 ||
    Number(settings?.sessionBudgetUsd) > 0 ||
    parseSessionBudgetHeader(headers) > 0
  );
}

function validateNonNegRate(val, required = false) {
  if (val === undefined || val === null) return required ? null : 0;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parsePositiveIntMultiplier(val) {
  if (val === undefined || val === null) return 1;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

export function estimateWorstCaseCostUsd({ provider = null, model = null, body = null, pricing = null, capabilities = null, settings = {} } = {}) {
  if (!pricing || typeof pricing !== "object") {
    return { ok: false, reason: `Unknown pricing for ${provider || "unknown"}/${model || "unknown"}` };
  }
  const inputRate = validateNonNegRate(pricing.input, true);
  const outputRate = validateNonNegRate(pricing.output, true);
  const cachedRate = validateNonNegRate(pricing.cached, false);
  const cacheCreationRate = validateNonNegRate(pricing.cache_creation, false);
  const reasoningRate = validateNonNegRate(pricing.reasoning, false);
  if (inputRate === null || outputRate === null || cachedRate === null || cacheCreationRate === null || reasoningRate === null) {
    return { ok: false, reason: `Invalid pricing rates for ${provider || "unknown"}/${model || "unknown"}` };
  }

  if (!capabilities || typeof capabilities !== "object") {
    return { ok: false, reason: `Unknown capabilities for ${provider || "unknown"}/${model || "unknown"}` };
  }
  const capMaxOutput = Number(capabilities.maxOutput);
  if (!Number.isFinite(capMaxOutput) || capMaxOutput <= 0) {
    return { ok: false, reason: `Unknown maxOutput capability for ${provider || "unknown"}/${model || "unknown"}` };
  }

  const rawReqMax =
    body?.max_completion_tokens ??
    body?.max_tokens ??
    body?.max_output_tokens ??
    body?.generationConfig?.maxOutputTokens ??
    body?.request?.generationConfig?.maxOutputTokens;
  let maxOutputTokens = capMaxOutput;
  if (rawReqMax !== undefined && rawReqMax !== null) {
    const reqMax = Number(rawReqMax);
    if (!Number.isFinite(reqMax) || reqMax <= 0) {
      return { ok: false, reason: "Invalid max_tokens bound" };
    }
    maxOutputTokens = reqMax;
  }

  const nMult = parsePositiveIntMultiplier(body?.n);
  const bestOfMult = parsePositiveIntMultiplier(body?.best_of);
  const candMult = parsePositiveIntMultiplier(
    body?.generationConfig?.candidateCount ??
    body?.request?.generationConfig?.candidateCount ??
    body?.candidate_count
  );
  if (nMult === null || bestOfMult === null || candMult === null) {
    return { ok: false, reason: "Invalid candidate multiplier" };
  }
  const candidates = Math.max(1, nMult, bestOfMult, candMult);

  let serializedLen = 0;
  try {
    serializedLen = JSON.stringify(body ?? {}).length;
  } catch {
    return { ok: false, reason: "Unserializable request body" };
  }
  const inputTokens = Math.max(1, serializedLen);

  const worstInputRate = Math.max(inputRate, cachedRate, cacheCreationRate);
  const worstOutputRate = capabilities.reasoning
    ? outputRate + (reasoningRate || outputRate)
    : Math.max(outputRate, reasoningRate);
  const rawCost = (inputTokens * worstInputRate + maxOutputTokens * candidates * worstOutputRate) / 1_000_000;
  const floor = Number(settings?.budgetSlotEstUsd);
  const estimatedCostUsd = Number.isFinite(floor) && floor > 0 ? Math.max(rawCost, floor) : rawCost;

  return {
    ok: true,
    estimatedCostUsd,
    inputTokens,
    maxOutputTokens,
    candidates,
    worstInputRate,
    worstOutputRate,
  };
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

function isSqliteBusyError(err) {
  if (!err) return false;
  if (err.code === "SQLITE_BUSY") return true;
  return /database is locked|busy/i.test(String(err.message || ""));
}

function sleepSyncMs(delayMs) {
  Atomics.wait(BUSY_WAIT_BUFFER, 0, 0, delayMs);
}

function runImmediateTx(db, fn) {
  if (db?.raw && typeof db.raw.exec === "function") {
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        db.raw.exec("BEGIN IMMEDIATE");
      } catch (err) {
        if (/cannot start a transaction within a transaction/i.test(String(err?.message || ""))) {
          return db.transaction ? db.transaction(fn) : fn();
        }
        if (isSqliteBusyError(err) && attempt < 59) {
          sleepSyncMs(2 + Math.floor(Math.random() * 9));
          continue;
        }
        throw err;
      }
      try {
        const res = fn();
        db.raw.exec("COMMIT");
        return res;
      } catch (err) {
        try { db.raw.exec("ROLLBACK"); } catch {}
        if (isSqliteBusyError(err) && attempt < 59) {
          sleepSyncMs(2 + Math.floor(Math.random() * 9));
          continue;
        }
        throw err;
      }
    }
  }
  return db.transaction ? db.transaction(fn) : fn();
}

export function ensureBudgetTables(db) {
  if (!db || _ensuredBudgetAdapters.has(db)) return;
  const ddl = [
    `CREATE TABLE IF NOT EXISTS atomic_budget_reservations (id TEXT PRIMARY KEY, dateKey TEXT NOT NULL, keyId TEXT NOT NULL, sessionId TEXT, reservedCostUsd REAL NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, pid INTEGER)`,
    `CREATE TABLE IF NOT EXISTS atomic_budget_ledger (dateKey TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL, costUsd REAL NOT NULL, PRIMARY KEY(dateKey, scope, key))`,
    `CREATE TABLE IF NOT EXISTS atomic_budget_settled (reservationId TEXT PRIMARY KEY, dateKey TEXT NOT NULL, keyId TEXT NOT NULL, sessionId TEXT, costUsd REAL NOT NULL, usageSynced INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL)`,
  ];
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      for (const sql of ddl) {
        if (typeof db.exec === "function") db.exec(sql);
        else db.run(sql);
      }
      if (typeof db.all === "function") {
        const cols = db.all(`PRAGMA table_info(atomic_budget_reservations)`);
        if (Array.isArray(cols) && !cols.some((c) => c.name === "pid")) {
          const alterSql = `ALTER TABLE atomic_budget_reservations ADD COLUMN pid INTEGER`;
          if (typeof db.exec === "function") db.exec(alterSql);
          else db.run(alterSql);
        }
      }
      _ensuredBudgetAdapters.add(db);
      return;
    } catch (err) {
      if (isSqliteBusyError(err) && attempt < 59) {
        sleepSyncMs(2 + Math.floor(Math.random() * 9));
        continue;
      }
      throw err;
    }
  }
}

function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function reapStaleReservationsInTx(db, date, now = Date.now()) {
  const rows = db.all(
    `SELECT id, dateKey, createdAt, expiresAt, pid FROM atomic_budget_reservations`
  );
  let reaped = 0;
  for (const row of rows) {
    const expired = Number(row.expiresAt || 0) <= now;
    const staleDay = Boolean(row.dateKey && row.dateKey < date);
    const deadPid =
      row.pid !== null &&
      row.pid !== undefined &&
      Number(row.pid) > 0 &&
      Number(row.pid) !== process.pid &&
      Number(row.createdAt || 0) <= now - DEAD_PID_GRACE_MS &&
      !isProcessAlive(row.pid);
    if (expired || staleDay || deadPid) {
      const info = db.run(`DELETE FROM atomic_budget_reservations WHERE id = ?`, [row.id]);
      reaped += Number(info?.changes || 0);
    }
  }
  return reaped;
}

export function reapExpiredBudgetReservations(now = Date.now()) {
  const state = getState();
  const db = state.adapter;
  if (!db) return 0;
  ensureBudgetTables(db);
  const date = getLocalDateKey(now);
  return runImmediateTx(db, () => {
    const reaped = reapStaleReservationsInTx(db, date, now);
    refreshStateFromDb(db, state, date);
    return reaped;
  });
}

export function pruneClosedBudgetRecords(retentionMs = BUDGET_RETENTION_MS, now = Date.now(), adapterOverride = null) {
  const state = getState();
  const db = adapterOverride || state.adapter;
  if (!db) return { deletedSettled: 0, deletedSessions: 0 };
  ensureBudgetTables(db);
  const safeRetention = Number.isFinite(retentionMs) && retentionMs >= 0 ? retentionMs : BUDGET_RETENTION_MS;
  const cutoffMs = now - safeRetention;
  const cutoffDate = getLocalDateKey(cutoffMs);
  return runImmediateTx(db, () => {
    const settledInfo = db.run(
      `DELETE FROM atomic_budget_settled WHERE usageSynced = 1 AND createdAt < ?`,
      [cutoffMs]
    );
    let deletedSessions = 0;
    try {
      const kvRows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [SESSION_KV_SCOPE]);
      for (const kr of kvRows) {
        const parsed = parseJson(kr.value, null);
        if (!parsed || (parsed.date && parsed.date < cutoffDate)) {
          const info = db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [SESSION_KV_SCOPE, kr.key]);
          deletedSessions += Number(info?.changes || 0);
        }
      }
    } catch {}
    return {
      deletedSettled: Number(settledInfo?.changes || 0),
      deletedSessions,
    };
  });
}

async function getCachedSummarySafe() {
  try {
    const usageRepo = await import("../db/repos/usageRepo.js");
    return (await usageRepo.getTodayCostSummaryCached?.()) || null;
  } catch {
    return null;
  }
}

function refreshStateFromDb(db, state, date, cachedSummary = null) {
  const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [date]);
  const day = row ? parseJson(row.data, {}) : {};

  let usageGlobal = Number(day.cost || 0);
  const usageByApiKey = Object.create(null);
  for (const v of Object.values(day.byApiKey || {})) {
    const keyId = normalizeApiKeyId(v?.apiKey);
    usageByApiKey[keyId] = (usageByApiKey[keyId] || 0) + Number(v?.cost || 0);
  }

  if (cachedSummary && Number.isFinite(cachedSummary.totalCostUsd)) {
    if (cachedSummary.totalCostUsd > usageGlobal) {
      usageGlobal = cachedSummary.totalCostUsd;
    }
    if (cachedSummary.byApiKey && typeof cachedSummary.byApiKey === "object") {
      for (const [k, v] of Object.entries(cachedSummary.byApiKey)) {
        const keyId = normalizeApiKeyId(k);
        const c = Number(v?.costUsd || 0);
        if (c > (usageByApiKey[keyId] || 0)) {
          usageByApiKey[keyId] = c;
        }
      }
    }
  }

  let ledgerGlobal = 0;
  const ledgerByApiKey = Object.create(null);
  const ledgerRows = db.all(`SELECT scope, key, costUsd FROM atomic_budget_ledger WHERE dateKey = ?`, [date]);
  for (const lr of ledgerRows) {
    const c = Number(lr.costUsd || 0);
    if (lr.scope === "global" && lr.key === "__global__") {
      ledgerGlobal += c;
    } else if (lr.scope === "apiKey") {
      ledgerByApiKey[lr.key] = (ledgerByApiKey[lr.key] || 0) + c;
    }
  }

  const globalSpentUsd = usageGlobal + ledgerGlobal;
  const byApiKeySpent = Object.create(null);
  for (const [k, v] of Object.entries(usageByApiKey)) {
    byApiKeySpent[k] = v;
  }
  for (const [k, v] of Object.entries(ledgerByApiKey)) {
    byApiKeySpent[k] = (byApiKeySpent[k] || 0) + v;
  }

  const bySessionSpent = Object.create(null);
  try {
    const kvRows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [SESSION_KV_SCOPE]);
    for (const kr of kvRows) {
      const parsed = parseJson(kr.value, null);
      if (parsed && parsed.date === date && Number.isFinite(parsed.costUsd)) {
        bySessionSpent[kr.key] = parsed.costUsd;
      }
    }
  } catch (err) {
    if (!/no such table/i.test(String(err?.message || ""))) {
      throw err;
    }
  }

  let pendingGlobalUsd = 0;
  const pendingByApiKey = Object.create(null);
  const pendingBySession = Object.create(null);
  const reservations = new Map();
  const resRows = db.all(
    `SELECT id, dateKey, keyId, sessionId, reservedCostUsd, createdAt, expiresAt, pid FROM atomic_budget_reservations`
  );
  for (const rr of resRows) {
    const cost = Number(rr.reservedCostUsd || 0);
    pendingGlobalUsd += cost;
    pendingByApiKey[rr.keyId] = (pendingByApiKey[rr.keyId] || 0) + cost;
    if (rr.sessionId) {
      pendingBySession[rr.sessionId] = (pendingBySession[rr.sessionId] || 0) + cost;
    }
    reservations.set(rr.id, {
      id: rr.id,
      keyId: rr.keyId,
      sessionId: rr.sessionId || null,
      reservedCostUsd: cost,
      date: rr.dateKey,
      createdAt: rr.createdAt,
      expiresAt: rr.expiresAt,
      pid: rr.pid ?? null,
    });
  }

  state.adapter = db;
  state.date = date;
  state.globalSpentUsd = globalSpentUsd;
  state.byApiKeySpent = byApiKeySpent;
  state.bySessionSpent = bySessionSpent;
  state.pendingGlobalUsd = pendingGlobalUsd;
  state.pendingByApiKey = pendingByApiKey;
  state.pendingBySession = pendingBySession;
  state.reservations = reservations;
  state.hydrated = true;
}

export async function ensureBudgetHydrated() {
  const db = await getAdapter();
  ensureBudgetTables(db);
  const now = Date.now();
  const date = getLocalDateKey(now);
  const state = getState();
  const cachedSummary = await getCachedSummarySafe();
  runImmediateTx(db, () => {
    reapStaleReservationsInTx(db, date, now);
    refreshStateFromDb(db, state, date, cachedSummary);
  });
  pruneClosedBudgetRecords(BUDGET_RETENTION_MS, now, db);
  return state;
}

function readSessionSpendFromDb(db, sessionId, dateKey) {
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SESSION_KV_SCOPE, sessionId]);
  const parsed = row ? parseJson(row.value, null) : null;
  if (parsed && parsed.date === dateKey && Number.isFinite(parsed.costUsd)) {
    return parsed.costUsd;
  }
  return 0;
}

function incrementLedgerSpend(db, dateKey, keyId, cost) {
  if (!Number.isFinite(cost) || cost === 0) return;
  db.run(
    `INSERT INTO atomic_budget_ledger(dateKey, scope, key, costUsd) VALUES(?, ?, ?, ?) ON CONFLICT(dateKey, scope, key) DO UPDATE SET costUsd = MAX(0, atomic_budget_ledger.costUsd + excluded.costUsd)`,
    [dateKey, "global", "__global__", cost]
  );
  db.run(
    `INSERT INTO atomic_budget_ledger(dateKey, scope, key, costUsd) VALUES(?, ?, ?, ?) ON CONFLICT(dateKey, scope, key) DO UPDATE SET costUsd = MAX(0, atomic_budget_ledger.costUsd + excluded.costUsd)`,
    [dateKey, "apiKey", keyId, cost]
  );
}

function updateSessionSpendIfNotStale(db, sessionId, settleDate, deltaCost) {
  if (!db || !sessionId) return;
  const row = db.get(`SELECT value FROM kv WHERE scope = ? AND key = ?`, [SESSION_KV_SCOPE, sessionId]);
  const parsed = row ? parseJson(row.value, null) : null;
  if (parsed && parsed.date && parsed.date > settleDate) {
    return;
  }
  const base = parsed && parsed.date === settleDate && Number.isFinite(parsed.costUsd) ? parsed.costUsd : 0;
  persistSessionSpend(db, sessionId, settleDate, Math.max(0, base + deltaCost));
}

export function syncUsageToBudgetLedgerInTx(db, {
  dateKey,
  apiKey,
  costUsd = 0,
  sessionId = null,
  isExternalAdapter = true,
  budgetReservationId = null,
} = {}) {
  if (!db) return;
  const targetDate = dateKey || getLocalDateKey();
  const cost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  const keyId = normalizeApiKeyId(apiKey);
  if (!(cost > 0 || (isExternalAdapter && budgetReservationId))) return;

  if (!isExternalAdapter) {
    incrementLedgerSpend(db, targetDate, keyId, cost);
    if (sessionId) {
      updateSessionSpendIfNotStale(db, sessionId, targetDate, cost);
    }
    return;
  }

  if (budgetReservationId) {
    const resRow = db.get(
      `SELECT id, dateKey, keyId, sessionId FROM atomic_budget_reservations WHERE id = ?`,
      [budgetReservationId]
    );
    if (resRow) {
      db.run(`DELETE FROM atomic_budget_reservations WHERE id = ?`, [budgetReservationId]);
    }
    const existing = db.get(
      `SELECT dateKey, keyId, sessionId, costUsd, usageSynced FROM atomic_budget_settled WHERE reservationId = ?`,
      [budgetReservationId]
    );
    if (existing) {
      if (!existing.usageSynced) {
        const settleDate = existing.dateKey || targetDate;
        const prior = Number(existing.costUsd || 0);
        if (prior > 0) {
          incrementLedgerSpend(db, settleDate, existing.keyId || keyId, -prior);
        }
        const targetSess = existing.sessionId || sessionId;
        if (targetSess) {
          updateSessionSpendIfNotStale(db, targetSess, settleDate, cost - prior);
        }
        db.run(
          `UPDATE atomic_budget_settled SET usageSynced = 1, costUsd = ? WHERE reservationId = ?`,
          [cost, budgetReservationId]
        );
      }
    } else {
      const settleDate = resRow?.dateKey || targetDate;
      const settleKey = resRow?.keyId || keyId;
      const settleSess = resRow?.sessionId || sessionId || null;
      db.run(
        `INSERT INTO atomic_budget_settled(reservationId, dateKey, keyId, sessionId, costUsd, usageSynced, createdAt) VALUES(?, ?, ?, ?, ?, 1, ?)`,
        [budgetReservationId, settleDate, settleKey, settleSess, cost, Date.now()]
      );
      if (settleSess && cost > 0) {
        updateSessionSpendIfNotStale(db, settleSess, settleDate, cost);
      }
    }
    return;
  }

  if (sessionId && cost > 0) {
    updateSessionSpendIfNotStale(db, sessionId, targetDate, cost);
  }
}

export function finalizeUsageBudgetSync(db, {
  dateKey,
  apiKey,
  costUsd = 0,
  sessionId = null,
  isExternalAdapter = true,
  budgetReservationId = null,
} = {}) {
  const state = getState();
  const today = getLocalDateKey();
  const targetDate = dateKey || today;
  const cost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  const keyId = normalizeApiKeyId(apiKey);

  if (budgetReservationId) {
    state.reservations.delete(budgetReservationId);
  }

  if (db && (cost > 0 || (isExternalAdapter && budgetReservationId))) {
    const refreshDate = targetDate === today ? today : (state.date || today);
    refreshStateFromDb(db, state, refreshDate);
  } else if (!state.hydrated || (isExternalAdapter && db && state.adapter !== db) || state.date !== targetDate) {
    if (targetDate === today) {
      state.hydrated = false;
    }
    return;
  }

  if (cost > 0) {
    const now = Date.now();
    const scopeKey = sessionId || keyId;
    const win = state.costWindows.get(scopeKey) || [];
    win.push({ ts: now, costUsd: cost });
    state.costWindows.set(scopeKey, win.filter((e) => now - e.ts < WINDOW_MS));
  }
}

export function syncUsageToBudgetLedger({ dateKey, apiKey, costUsd = 0, sessionId = null, adapter = null, budgetReservationId = null }) {
  const state = getState();
  const today = getLocalDateKey();
  const targetDate = dateKey || today;
  const cost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  const db = adapter || state.adapter;
  const isExternalAdapter = Boolean(adapter);

  if (db && (cost > 0 || (isExternalAdapter && budgetReservationId))) {
    ensureBudgetTables(db);
    runImmediateTx(db, () => {
      syncUsageToBudgetLedgerInTx(db, {
        dateKey: targetDate,
        apiKey,
        costUsd: cost,
        sessionId,
        isExternalAdapter,
        budgetReservationId,
      });
    });
  }

  finalizeUsageBudgetSync(db, {
    dateKey: targetDate,
    apiKey,
    costUsd: cost,
    sessionId,
    isExternalAdapter,
    budgetReservationId,
  });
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

export function checkVerificationReserve({
  dailyBudgetUsd,
  currentSpendUsd = 0,
  reservedUsd = 0,
  estimatedCostUsd = 0,
  reserveRatio = 0.20,
  isVerification = false,
} = {}) {
  const budget = Number(dailyBudgetUsd);
  const spent = Number.isFinite(Number(currentSpendUsd)) ? Math.max(0, Number(currentSpendUsd)) : 0;
  const reserved = Number.isFinite(Number(reservedUsd)) ? Math.max(0, Number(reservedUsd)) : 0;
  const estimate = Number.isFinite(Number(estimatedCostUsd)) ? Math.max(0, Number(estimatedCostUsd)) : 0;
  const isVerify = Boolean(isVerification);
  const currentTotalUsd = spent + reserved;
  const projectedTotalUsd = currentTotalUsd + estimate;

  if (!Number.isFinite(budget) || budget <= 0) {
    return {
      allowed: true,
      reason: null,
      dailyBudgetUsd: 0,
      effectiveCapUsd: Infinity,
      reserveUsd: 0,
      currentTotalUsd,
      projectedTotalUsd,
      remainingUsd: Infinity,
      isVerification: isVerify,
    };
  }

  const rawRatio = reserveRatio === undefined || reserveRatio === null ? 0.20 : Number(reserveRatio);
  const safeRatio = Number.isFinite(rawRatio) ? Math.min(1, Math.max(0, rawRatio)) : 0.20;
  const reserveUsd = budget * safeRatio;
  const effectiveCapUsd = isVerify ? budget : budget - reserveUsd;
  const eps = 1e-12;
  const blocked =
    currentTotalUsd >= effectiveCapUsd - eps ||
    (estimate > 0 && projectedTotalUsd > effectiveCapUsd + eps);

  return {
    allowed: !blocked,
    reason: blocked
      ? (isVerify ? "daily_budget_exceeded" : "verification_reserve_protected")
      : null,
    dailyBudgetUsd: budget,
    effectiveCapUsd,
    reserveUsd,
    currentTotalUsd,
    projectedTotalUsd,
    remainingUsd: Math.max(0, effectiveCapUsd - currentTotalUsd),
    isVerification: isVerify,
  };
}

export async function reserveBudgetSlot({
  settings = {},
  apiKey = null,
  sessionId = null,
  headers = null,
  estimatedCostUsd = 0,
} = {}) {
  const db = await getAdapter();
  if (hasAnyBudgetCap(settings, headers) &&
      (!["node:sqlite", "bun:sqlite", "better-sqlite3"].includes(db.driver) || typeof db.raw?.exec !== "function")) {
    throw new Error("Atomic budget requires a cross-process SQLite driver");
  }
  ensureBudgetTables(db);
  const state = getState();
  const date = getLocalDateKey();
  const cachedSummary = await getCachedSummarySafe();

  const keyId = normalizeApiKeyId(apiKey);
  const isVerify = isVerifyPhaseRequest(headers);
  const reservePct = resolveReservePct(settings);
  const est = Number.isFinite(estimatedCostUsd) && estimatedCostUsd > 0 ? estimatedCostUsd : 0;

  const headerSessionLimit = parseSessionBudgetHeader(headers);
  const settingsSessionLimit = Number(settings.sessionBudgetUsd || 0);
  const configuredSessionLimit = Number.isFinite(settingsSessionLimit) && settingsSessionLimit > 0 ? settingsSessionLimit : 0;
  const sessionLimit = headerSessionLimit > 0 && configuredSessionLimit > 0
    ? Math.min(headerSessionLimit, configuredSessionLimit)
    : headerSessionLimit || configuredSessionLimit;
  const effectiveSessionId = sessionId || (sessionLimit > 0 ? "ephemeral-session" : null);

  const globalLimit = Number(settings.dailyBudgetUsd || 0);
  const rawPerKeyLimit = settings.perKeyDailyBudgetUsd ?? settings.perKeyBudgetUsd ?? 0;
  const perKeyLimit = Number(rawPerKeyLimit || 0);

  const txResult = runImmediateTx(db, () => {
    const now = Date.now();
    reapStaleReservationsInTx(db, date, now);
    refreshStateFromDb(db, state, date, cachedSummary);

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
      return { allowed: false, violation: globalViolation };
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
      return { allowed: false, violation: keyViolation };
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
        return { allowed: false, violation: sessionViolation };
      }
    }

    const reservationId = crypto.randomUUID();
    const expiresAt = now + RESERVATION_TTL_MS;
    db.run(
      `INSERT INTO atomic_budget_reservations(id, dateKey, keyId, sessionId, reservedCostUsd, createdAt, expiresAt, pid) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      [reservationId, date, keyId, effectiveSessionId, est, now, expiresAt, process.pid]
    );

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
      date,
      createdAt: now,
      expiresAt,
      pid: process.pid,
    });

    return {
      allowed: true,
      reservationId,
      isVerify,
      reservedCostUsd: est,
    };
  });

  if (!txResult.allowed) {
    emitBudgetAlert({ type: "budget_exceeded", ...txResult.violation, apiKey: keyId, sessionId: effectiveSessionId });
    return { allowed: false, ...txResult.violation };
  }

  return txResult;
}

export async function renewBudgetReservation(reservationId, {
  settings = {},
  apiKey = null,
  sessionId = null,
  headers = null,
  estimatedCostUsd = 0,
} = {}) {
  if (!reservationId) {
    return reserveBudgetSlot({ settings, apiKey, sessionId, headers, estimatedCostUsd });
  }
  const db = await getAdapter();
  if (hasAnyBudgetCap(settings, headers) &&
      (!["node:sqlite", "bun:sqlite", "better-sqlite3"].includes(db.driver) || typeof db.raw?.exec !== "function")) {
    throw new Error("Atomic budget requires a cross-process SQLite driver");
  }
  ensureBudgetTables(db);
  const state = getState();
  const date = getLocalDateKey();
  const cachedSummary = await getCachedSummarySafe();

  const keyId = normalizeApiKeyId(apiKey);
  const isVerify = isVerifyPhaseRequest(headers);
  const reservePct = resolveReservePct(settings);
  const est = Number.isFinite(estimatedCostUsd) && estimatedCostUsd > 0 ? estimatedCostUsd : 0;

  const headerSessionLimit = parseSessionBudgetHeader(headers);
  const settingsSessionLimit = Number(settings.sessionBudgetUsd || 0);
  const configuredSessionLimit = Number.isFinite(settingsSessionLimit) && settingsSessionLimit > 0 ? settingsSessionLimit : 0;
  const sessionLimit = headerSessionLimit > 0 && configuredSessionLimit > 0
    ? Math.min(headerSessionLimit, configuredSessionLimit)
    : headerSessionLimit || configuredSessionLimit;
  const effectiveSessionId = sessionId || (sessionLimit > 0 ? "ephemeral-session" : null);

  const globalLimit = Number(settings.dailyBudgetUsd || 0);
  const rawPerKeyLimit = settings.perKeyDailyBudgetUsd ?? settings.perKeyBudgetUsd ?? 0;
  const perKeyLimit = Number(rawPerKeyLimit || 0);

  const txResult = runImmediateTx(db, () => {
    const now = Date.now();
    reapStaleReservationsInTx(db, date, now);
    refreshStateFromDb(db, state, date, cachedSummary);

    const alreadySettled = db.get(`SELECT reservationId FROM atomic_budget_settled WHERE reservationId = ?`, [reservationId]);
    if (alreadySettled) {
      return { allowed: false, reason: "already_settled" };
    }

    const existing = db.get(
      `SELECT id, dateKey, keyId, sessionId, reservedCostUsd FROM atomic_budget_reservations WHERE id = ?`,
      [reservationId]
    );
    const existingGlobal = existing ? Number(existing.reservedCostUsd || 0) : 0;
    const existingKey = existing && existing.keyId === keyId ? existingGlobal : 0;
    const existingSess = existing && effectiveSessionId && existing.sessionId === effectiveSessionId ? existingGlobal : 0;

    const globalViolation = checkLayerCap({
      layer: "global_daily",
      limit: globalLimit,
      spent: state.globalSpentUsd,
      pending: Math.max(0, state.pendingGlobalUsd - existingGlobal),
      estimatedCost: est,
      isVerify,
      reservePct,
    });
    if (globalViolation) return { allowed: false, violation: globalViolation };

    const keyViolation = checkLayerCap({
      layer: "per_key_daily",
      limit: perKeyLimit,
      spent: state.byApiKeySpent[keyId] || 0,
      pending: Math.max(0, (state.pendingByApiKey[keyId] || 0) - existingKey),
      estimatedCost: est,
      isVerify,
      reservePct,
    });
    if (keyViolation) return { allowed: false, violation: keyViolation };

    if (effectiveSessionId && sessionLimit > 0) {
      const sessionViolation = checkLayerCap({
        layer: "session",
        limit: sessionLimit,
        spent: state.bySessionSpent[effectiveSessionId] || 0,
        pending: Math.max(0, (state.pendingBySession[effectiveSessionId] || 0) - existingSess),
        estimatedCost: est,
        isVerify,
        reservePct,
      });
      if (sessionViolation) return { allowed: false, violation: sessionViolation };
    }

    const expiresAt = now + RESERVATION_TTL_MS;
    if (existing) {
      db.run(
        `UPDATE atomic_budget_reservations SET reservedCostUsd = ?, expiresAt = ?, pid = ? WHERE id = ?`,
        [est, expiresAt, process.pid, reservationId]
      );
    } else {
      db.run(
        `INSERT INTO atomic_budget_reservations(id, dateKey, keyId, sessionId, reservedCostUsd, createdAt, expiresAt, pid) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        [reservationId, date, keyId, effectiveSessionId, est, now, expiresAt, process.pid]
      );
    }
    refreshStateFromDb(db, state, date, cachedSummary);
    return {
      allowed: true,
      reservationId,
      isVerify,
      reservedCostUsd: est,
    };
  });

  if (!txResult.allowed) {
    if (txResult.violation) {
      emitBudgetAlert({ type: "budget_exceeded", ...txResult.violation, apiKey: keyId, sessionId: effectiveSessionId });
      return { allowed: false, ...txResult.violation };
    }
    return txResult;
  }

  return txResult;
}

export function reconcileBudgetSlot(reservationId, actualCostUsd = 0, { recordSpend = true } = {}) {
  if (!reservationId) return null;
  const state = getState();
  const db = state.adapter;
  const actual = Number.isFinite(actualCostUsd) && actualCostUsd > 0 ? actualCostUsd : 0;

  if (db) {
    ensureBudgetTables(db);
    const result = runImmediateTx(db, () => {
      const res = db.get(
        `SELECT id, dateKey, keyId, sessionId, reservedCostUsd, createdAt, expiresAt FROM atomic_budget_reservations WHERE id = ?`,
        [reservationId]
      );
      if (!res) {
        state.reservations.delete(reservationId);
        return null;
      }

      db.run(`DELETE FROM atomic_budget_reservations WHERE id = ?`, [reservationId]);
      state.reservations.delete(reservationId);

      if (recordSpend && actual > 0) {
        const settledRow = db.get(
          `SELECT costUsd, usageSynced FROM atomic_budget_settled WHERE reservationId = ?`,
          [reservationId]
        );
        if (!settledRow) {
          incrementLedgerSpend(db, res.dateKey, res.keyId, actual);
          if (res.sessionId) {
            const currentSessionSpend = readSessionSpendFromDb(db, res.sessionId, res.dateKey);
            persistSessionSpend(db, res.sessionId, res.dateKey, currentSessionSpend + actual);
          }
          db.run(
            `INSERT INTO atomic_budget_settled(reservationId, dateKey, keyId, sessionId, costUsd, usageSynced, createdAt) VALUES(?, ?, ?, ?, ?, 0, ?)`,
            [reservationId, res.dateKey, res.keyId, res.sessionId || null, actual, Date.now()]
          );
        }
      }

      refreshStateFromDb(db, state, state.date || res.dateKey);
      const releasedCostUsd = Number(res.reservedCostUsd || 0);
      return {
        reservationId,
        releasedCostUsd,
        actualCostUsd: actual,
        deltaUsd: actual - releasedCostUsd,
        settled: true,
        scopeKey: res.sessionId || res.keyId,
      };
    });

    if (!result) return null;
    if (recordSpend && actual > 0) {
      const now = Date.now();
      const win = state.costWindows.get(result.scopeKey) || [];
      win.push({ ts: now, costUsd: actual });
      state.costWindows.set(result.scopeKey, win.filter((e) => now - e.ts < WINDOW_MS));
    }
    return {
      reservationId: result.reservationId,
      releasedCostUsd: result.releasedCostUsd,
      actualCostUsd: result.actualCostUsd,
      deltaUsd: result.deltaUsd,
      settled: result.settled,
    };
  }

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

  if (recordSpend && actual > 0 && res.date === state.date) {
    state.globalSpentUsd += actual;
    state.byApiKeySpent[res.keyId] = (state.byApiKeySpent[res.keyId] || 0) + actual;
    if (res.sessionId) {
      state.bySessionSpent[res.sessionId] = (state.bySessionSpent[res.sessionId] || 0) + actual;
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
  adapter.run(
    `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
    [SESSION_KV_SCOPE, sessionId, stringifyJson({ date, costUsd })]
  );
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

export function rollbackRunawayGuardSample({ apiKey = null, sessionId = null, body = null } = {}) {
  const state = getState();
  const scopeKey = sessionId || normalizeApiKeyId(apiKey);
  const win = state.rpmWindows.get(scopeKey);
  if (Array.isArray(win) && win.length > 0) {
    win.pop();
    if (win.length === 0) state.rpmWindows.delete(scopeKey);
    else state.rpmWindows.set(scopeKey, win);
  }
  if (body) {
    const rawSig = extractTrailingToolErrorSignature(body);
    const sig = rawSig == null ? "" : String(rawSig).trim();
    const streak = sig ? state.errorStreaks.get(scopeKey) : null;
    if (streak && streak.signature === sig) {
      if (streak.consecutive <= 1) state.errorStreaks.delete(scopeKey);
      else state.errorStreaks.set(scopeKey, { ...streak, consecutive: streak.consecutive - 1 });
    }
  }
}

export function getAtomicBudgetSnapshot() {
  const state = getState();
  if (state.adapter) {
    try {
      ensureBudgetTables(state.adapter);
      refreshStateFromDb(state.adapter, state, state.date || getLocalDateKey());
    } catch {}
  }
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
