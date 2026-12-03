import { getAgentBoardDb, normalizeBoardPath } from "@/lib/agents/agentBoard";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";

const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 1000;
const MAX_KEY_LEN = 128;
const MAX_VALUE_CHARS = 2048;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function ensureSharedPadSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_pad_entries (
      repo_root TEXT NOT NULL,
      pad_key TEXT NOT NULL,
      pad_value TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (repo_root, pad_key)
    );
    CREATE INDEX IF NOT EXISTS idx_shared_pad_expires ON shared_pad_entries(expires_at);
  `);
}

function escapeLikePrefix(prefix) {
  return String(prefix || "").replace(/[\\%_]/g, "\\$&");
}

function resolveRepoKey(repoRoot) {
  const raw = typeof repoRoot === "string" && repoRoot.trim() ? repoRoot.trim() : process.cwd();
  return normalizeBoardPath(raw, process.cwd());
}

function clampTtl(ttlMs) {
  const n = Number(ttlMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_MS;
  return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Math.floor(n)));
}

function normalizeNowMs(nowMs) {
  const n = Number(nowMs);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : Date.now();
}

export async function pruneExpiredPadEntries(options = {}, nowMs = Date.now()) {
  const cleanNow = normalizeNowMs(nowMs);
  const db = await getAgentBoardDb(options);
  ensureSharedPadSchema(db);
  const res = db.run("DELETE FROM shared_pad_entries WHERE expires_at <= ?", [cleanNow]);
  return { pruned: Number(res?.changes || 0) };
}

export async function padSet({ repoRoot, key, value, sessionId = "", ttlMs = DEFAULT_TTL_MS, nowMs = Date.now(), ...dbOpts } = {}) {
  if (typeof key !== "string" || !KEY_RE.test(key.trim()) || key.length > MAX_KEY_LEN) {
    throw new Error("Invalid shared_pad key");
  }
  const cleanNow = normalizeNowMs(nowMs);
  const cleanKey = key.trim();
  const rawStr = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (rawStr.includes("\0")) {
    throw new Error("NUL byte not allowed in shared_pad value");
  }
  const redacted = redactSecretText(rawStr).slice(0, MAX_VALUE_CHARS);
  const repoKey = resolveRepoKey(repoRoot);
  const ttl = clampTtl(ttlMs);
  const expiresAt = cleanNow + ttl;
  const cleanSession = typeof sessionId === "string" ? sessionId.trim().slice(0, 128) : "";

  const db = await getAgentBoardDb(dbOpts);
  ensureSharedPadSchema(db);
  db.run("DELETE FROM shared_pad_entries WHERE expires_at <= ?", [cleanNow]);
  db.run(
    `INSERT INTO shared_pad_entries (repo_root, pad_key, pad_value, session_id, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_root, pad_key) DO UPDATE SET
       pad_value = excluded.pad_value,
       session_id = excluded.session_id,
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`,
    [repoKey, cleanKey, redacted, cleanSession, cleanNow, expiresAt]
  );

  return {
    ok: true,
    repoRoot: repoKey,
    key: cleanKey,
    value: redacted,
    sessionId: cleanSession,
    updatedAt: cleanNow,
    expiresAt,
  };
}

export async function padGet({ repoRoot, prefix = "", limit = 100, nowMs = Date.now(), ...dbOpts } = {}) {
  const cleanNow = normalizeNowMs(nowMs);
  const repoKey = resolveRepoKey(repoRoot);
  const cleanPrefix = typeof prefix === "string" ? prefix.trim().slice(0, MAX_KEY_LEN) : "";
  const parsedLimit = Math.floor(Number(limit));
  const cappedLimit = Math.max(1, Math.min(200, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100));

  const db = await getAgentBoardDb(dbOpts);
  ensureSharedPadSchema(db);
  db.run("DELETE FROM shared_pad_entries WHERE expires_at <= ?", [cleanNow]);

  let rows;
  if (cleanPrefix) {
    const escaped = `${escapeLikePrefix(cleanPrefix)}%`;
    rows = db.all(
      `SELECT pad_key, pad_value, session_id, updated_at, expires_at
       FROM shared_pad_entries
       WHERE repo_root = ? AND pad_key LIKE ? ESCAPE '\\' AND expires_at > ?
       ORDER BY updated_at DESC
       LIMIT ?`,
      [repoKey, escaped, cleanNow, cappedLimit]
    );
  } else {
    rows = db.all(
      `SELECT pad_key, pad_value, session_id, updated_at, expires_at
       FROM shared_pad_entries
       WHERE repo_root = ? AND expires_at > ?
       ORDER BY updated_at DESC
       LIMIT ?`,
      [repoKey, cleanNow, cappedLimit]
    );
  }

  return {
    ok: true,
    repoRoot: repoKey,
    entries: rows.map((r) => ({
      key: r.pad_key,
      value: r.pad_value,
      sessionId: r.session_id,
      updatedAt: r.updated_at,
      expiresAt: r.expires_at,
    })),
    count: rows.length,
  };
}

export async function padDelete({ repoRoot, key, ...dbOpts } = {}) {
  if (typeof key !== "string" || !KEY_RE.test(key.trim())) {
    throw new Error("Invalid shared_pad key");
  }
  const repoKey = resolveRepoKey(repoRoot);
  const db = await getAgentBoardDb(dbOpts);
  ensureSharedPadSchema(db);
  const res = db.run("DELETE FROM shared_pad_entries WHERE repo_root = ? AND pad_key = ?", [repoKey, key.trim()]);
  return { ok: true, deleted: Number(res?.changes || 0) };
}
