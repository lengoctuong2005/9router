import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";

const DEFAULT_RESUME_GRACE_MS = 5000;
const MAX_TASK_HINT_CHARS = 1024;
const MAX_TOUCHED_FILES = 100;
const DB_POOL_KEY = Symbol.for("9router.quotaAutoParkDbPool");

function getDbPool() {
  if (!globalThis[DB_POOL_KEY]) {
    globalThis[DB_POOL_KEY] = new Map();
  }
  return globalThis[DB_POOL_KEY];
}

function resolveParkDbPath(options = {}) {
  if (typeof options.dbPath === "string" && options.dbPath.trim()) {
    return path.resolve(options.dbPath.trim());
  }
  if (typeof process.env.AGENT_BOARD_DB === "string" && process.env.AGENT_BOARD_DB.trim()) {
    return path.resolve(process.env.AGENT_BOARD_DB.trim());
  }
  return path.join(DATA_DIR, "agent-board.db");
}

async function openParkAdapter(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  let adapter = null;

  if (process.versions.bun) {
    try {
      const { createBunSqliteAdapter } = await import("@/lib/db/adapters/bunSqliteAdapter.js");
      adapter = await createBunSqliteAdapter(dbPath);
    } catch {}
  }

  if (!adapter && !process.versions.bun) {
    const [nodeMajor] = process.versions.node.split(".").map(Number);
    if (nodeMajor < 24) {
      try {
        const { createBetterSqliteAdapter } = await import("@/lib/db/adapters/betterSqliteAdapter.js");
        adapter = createBetterSqliteAdapter(dbPath);
      } catch {}
    }
  }

  if (!adapter && !process.versions.bun) {
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (maj > 22 || (maj === 22 && min >= 5)) {
      try {
        const { createNodeSqliteAdapter } = await import("@/lib/db/adapters/nodeSqliteAdapter.js");
        adapter = await createNodeSqliteAdapter(dbPath);
      } catch {}
    }
  }

  if (!adapter) {
    const { createSqlJsAdapter } = await import("@/lib/db/adapters/sqljsAdapter.js");
    adapter = await createSqlJsAdapter(dbPath);
  }

  return adapter;
}

async function getParkDb(options = {}) {
  const dbPath = resolveParkDbPath(options);
  const pool = getDbPool();
  const existing = pool.get(dbPath);
  if (existing) return existing;

  const promise = openParkAdapter(dbPath).catch((err) => {
    pool.delete(dbPath);
    throw err;
  });
  pool.set(dbPath, promise);
  return promise;
}

export async function closeQuotaParkDb(options = {}) {
  const pool = getDbPool();
  const entries = typeof options.dbPath === "string"
    ? [[resolveParkDbPath(options), pool.get(resolveParkDbPath(options))]]
    : [...pool.entries()];
  for (const [k, promise] of entries) {
    pool.delete(k);
    if (!promise) continue;
    try {
      const db = await promise;
      db?.close?.();
    } catch {}
  }
}

function ensureQuotaParkSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quota_parked_sessions (
      session_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT '',
      combo_id TEXT NOT NULL DEFAULT '',
      connection_id TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT 'quota_exhausted',
      urgent INTEGER NOT NULL DEFAULT 0,
      touched_files_json TEXT NOT NULL DEFAULT '[]',
      task_hint TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'parked',
      reset_at TEXT NOT NULL DEFAULT '',
      resume_after_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      woken_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_quota_park_status_resume
      ON quota_parked_sessions(status, provider, resume_after_ms);
  `);
}

function normalizeFiles(files) {
  if (!Array.isArray(files)) return [];
  const out = [];
  for (const f of files.slice(0, MAX_TOUCHED_FILES)) {
    if (typeof f !== "string" || !f.trim() || f.includes("\0")) continue;
    out.push(path.resolve(process.cwd(), f.trim()).slice(0, 512));
  }
  return [...new Set(out)];
}

function normalizeNowMs(nowMs) {
  const n = Number(nowMs);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : Date.now();
}

function normalizeGraceMs(resumeGraceMs) {
  const n = Number(resumeGraceMs);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : DEFAULT_RESUME_GRACE_MS;
}

function parseResumeMs(resetAt, nowMs, graceMs = DEFAULT_RESUME_GRACE_MS) {
  if (typeof resetAt === "number" && Number.isFinite(resetAt)) {
    return resetAt + graceMs;
  }
  if (typeof resetAt === "string" && resetAt.trim()) {
    const parsed = Date.parse(resetAt);
    if (Number.isFinite(parsed)) return parsed + graceMs;
  }
  return nowMs + 5 * 60 * 60 * 1000 + graceMs;
}

function mapParkedRow(row) {
  let touchedFiles = [];
  try {
    touchedFiles = JSON.parse(row.touched_files_json || "[]");
  } catch {
    touchedFiles = [];
  }
  return {
    sessionId: row.session_id,
    provider: row.provider,
    comboId: row.combo_id,
    connectionId: row.connection_id,
    reason: row.reason,
    urgent: row.urgent === 1,
    touchedFiles,
    taskHint: row.task_hint,
    status: row.status,
    resetAt: row.reset_at,
    resumeAfterMs: row.resume_after_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    wokenAt: row.woken_at ?? null,
  };
}

export async function parkSessionOnQuotaWall({
  sessionId,
  provider = "",
  comboId = "",
  connectionId = "",
  reason = "quota_exhausted",
  urgent = false,
  touchedFiles = [],
  taskHint = "",
  resetAt = "",
  resumeGraceMs = DEFAULT_RESUME_GRACE_MS,
  nowMs = Date.now(),
  ...dbOpts
} = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.includes("\0")) {
    throw new Error("Valid sessionId is required");
  }
  if (urgent === true) {
    return { ok: true, parked: false, skipped: "urgent_task", sessionId: sessionId.trim() };
  }

  const cleanNow = normalizeNowMs(nowMs);
  const cleanSession = sessionId.trim().slice(0, 128);
  const cleanProvider = String(provider || "").trim().slice(0, 64);
  const cleanCombo = String(comboId || "").trim().slice(0, 128);
  const cleanConn = String(connectionId || "").trim().slice(0, 128);
  const cleanReason = String(reason || "quota_exhausted").trim().slice(0, 128);
  const cleanHint = redactSecretText(String(taskHint || "")).slice(0, MAX_TASK_HINT_CHARS);
  const cleanReset = typeof resetAt === "string" ? resetAt.trim().slice(0, 64) : "";
  const resumeAfterMs = parseResumeMs(resetAt, cleanNow, normalizeGraceMs(resumeGraceMs));
  const filesJson = JSON.stringify(normalizeFiles(touchedFiles));

  const db = await getParkDb(dbOpts);
  ensureQuotaParkSchema(db);
  db.run(
    `INSERT INTO quota_parked_sessions (
       session_id, provider, combo_id, connection_id, reason, urgent,
       touched_files_json, task_hint, status, reset_at, resume_after_ms,
       created_at, updated_at, woken_at
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'parked', ?, ?, ?, ?, NULL)
     ON CONFLICT(session_id) DO UPDATE SET
       provider = excluded.provider,
       combo_id = excluded.combo_id,
       connection_id = excluded.connection_id,
       reason = excluded.reason,
       urgent = 0,
       touched_files_json = excluded.touched_files_json,
       task_hint = excluded.task_hint,
       status = 'parked',
       reset_at = excluded.reset_at,
       resume_after_ms = excluded.resume_after_ms,
       updated_at = excluded.updated_at,
       woken_at = NULL`,
    [
      cleanSession,
      cleanProvider,
      cleanCombo,
      cleanConn,
      cleanReason,
      filesJson,
      cleanHint,
      cleanReset,
      resumeAfterMs,
      cleanNow,
      cleanNow,
    ]
  );

  return {
    ok: true,
    parked: true,
    sessionId: cleanSession,
    provider: cleanProvider,
    comboId: cleanCombo,
    connectionId: cleanConn,
    status: "parked",
    resumeAfterMs,
  };
}

export async function reconcileQuotaReset({
  provider = "",
  connectionId = "",
  quotaRecovered = false,
  nowMs = Date.now(),
  ...dbOpts
} = {}) {
  const cleanNow = normalizeNowMs(nowMs);
  const cleanProvider = String(provider || "").trim().slice(0, 64);
  const cleanConn = String(connectionId || "").trim().slice(0, 128);
  const db = await getParkDb(dbOpts);
  ensureQuotaParkSchema(db);

  const candidates = db.all(
    `SELECT * FROM quota_parked_sessions
     WHERE status = 'parked'
       AND (? = '' OR provider = '' OR provider = ?)
       AND (? = '' OR connection_id = '' OR connection_id = ?)`,
    [cleanProvider, cleanProvider, cleanConn, cleanConn]
  );

  const woken = [];
  const updateSql = `
    UPDATE quota_parked_sessions
    SET status = 'ready_to_resume', woken_at = ?, updated_at = ?
    WHERE session_id = ? AND status = 'parked'
  `;

  for (const row of candidates) {
    if (quotaRecovered || row.resume_after_ms <= cleanNow) {
      const res = db.run(updateSql, [cleanNow, cleanNow, row.session_id]);
      if (Number(res?.changes || 0) > 0) {
        woken.push(mapParkedRow({ ...row, status: "ready_to_resume", woken_at: cleanNow, updated_at: cleanNow }));
      }
    }
  }

  return { ok: true, wokenCount: woken.length, woken };
}

export async function listParkedSessions({ status = "", provider = "", limit = 100, ...dbOpts } = {}) {
  const db = await getParkDb(dbOpts);
  ensureQuotaParkSchema(db);
  const parsedLimit = Math.floor(Number(limit));
  const cappedLimit = Math.max(1, Math.min(200, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100));
  const cleanStatus = String(status || "").trim();
  const cleanProvider = String(provider || "").trim();

  const rows = db.all(
    `SELECT * FROM quota_parked_sessions
     WHERE (? = '' OR status = ?)
       AND (? = '' OR provider = ?)
     ORDER BY updated_at DESC
     LIMIT ?`,
    [cleanStatus, cleanStatus, cleanProvider, cleanProvider, cappedLimit]
  );

  return { ok: true, sessions: rows.map(mapParkedRow), count: rows.length };
}

export async function claimResumedSession({ sessionId, nowMs = Date.now(), ...dbOpts } = {}) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw new Error("Valid sessionId is required");
  }
  const cleanNow = normalizeNowMs(nowMs);
  const db = await getParkDb(dbOpts);
  ensureQuotaParkSchema(db);
  const cleanSession = sessionId.trim();
  const res = db.run(
    "UPDATE quota_parked_sessions SET status = 'resumed', updated_at = ? WHERE session_id = ? AND status = 'ready_to_resume'",
    [cleanNow, cleanSession]
  );
  const row = db.get("SELECT * FROM quota_parked_sessions WHERE session_id = ?", [cleanSession]);
  if (!row) {
    return { ok: false, claimed: false, reason: "not_found" };
  }
  if (Number(res?.changes || 0) === 0) {
    return {
      ok: false,
      claimed: false,
      reason: row.status === "resumed" ? "already_claimed" : "not_ready",
      status: row.status,
    };
  }

  return {
    ok: true,
    claimed: true,
    session: mapParkedRow(row),
  };
}
