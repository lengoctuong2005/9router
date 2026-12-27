import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";

export const MAX_SESSIONS = 2000;
export const MAX_CHALLENGES = 500;
export const MAX_2FA_ATTEMPTS = 5;
export const DEFAULT_2FA_TTL_MS = 5 * 60 * 1000;
const MAX_PROVENANCE_PER_SESSION = 50;
const MAX_CANARIES_PER_SESSION = 20;

export const VALID_TAINT_FLAGS = new Set([
  "untrustedRead",
  "externalWebFetch",
  "credentialExposed",
  "canaryTriggered",
]);

const sessionTaintStore = new Map();
const canaryStore = new Map();
const challengeStore = new Map();
const revokedCapabilities = new Map();
const capabilityUsageStore = new Map();
const dbHandles = new Map();
const require = createRequire(import.meta.url);

function resolveDataDir() {
  return process.env.DATA_DIR || path.join(os.homedir(), ".9router");
}

function resolveDbPath() {
  return process.env.AGENT_BOARD_DB || path.join(resolveDataDir(), "agent-board.db");
}

function resolveOobSecretPath() {
  return path.join(resolveDataDir(), ".oob-2fa-secret");
}

function resolveOobChallengePath() {
  return path.join(resolveDataDir(), "security", "oob-challenges.json");
}

function getDb() {
  const dbPath = resolveDbPath();
  let db = dbHandles.get(dbPath);
  if (db) return db;
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const [major, minor] = process.versions.node.split(".").map(Number);
    let Database;
    if (!process.versions.bun && major < 24) {
      try { Database = require("better-sqlite3"); } catch {}
    }
    if (!Database && !process.versions.bun && (major > 22 || (major === 22 && minor >= 5))) {
      Database = require("node:sqlite").DatabaseSync;
    }
    if (!Database && process.versions.bun) {
      Database = require("bun:sqlite").Database;
    }
    if (!Database) return null;
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA wal_autocheckpoint = 1000;");
    db.exec(
      "CREATE TABLE IF NOT EXISTS security_taint_kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, key))"
    );
    dbHandles.set(dbPath, db);
    return db;
  } catch {
    try { db?.close(); } catch {}
    return null;
  }
}

function kvGet(scope, key) {
  const db = getDb();
  if (!db) return null;
  try {
    const row = db
      .prepare("SELECT value FROM security_taint_kv WHERE scope = ? AND key = ?")
      .get(scope, key);
    if (!row || typeof row.value !== "string") return null;
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

function kvSet(scope, key, value) {
  const db = getDb();
  if (!db) return;
  try {
    db.prepare(
      "INSERT INTO security_taint_kv (scope, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    ).run(scope, key, JSON.stringify(value), Date.now());
  } catch {}
}

function kvDelete(scope, key) {
  const db = getDb();
  if (!db) return false;
  try {
    const info = db
      .prepare("DELETE FROM security_taint_kv WHERE scope = ? AND key = ?")
      .run(scope, key);
    return Number(info?.changes || 0) > 0;
  } catch {
    return false;
  }
}

function withDbTransaction(fn) {
  const db = getDb();
  if (!db) return fn(null);
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

function dbGet(db, scope, key) {
  if (!db) return null;
  const row = db
    .prepare("SELECT value FROM security_taint_kv WHERE scope = ? AND key = ?")
    .get(scope, key);
  if (!row) return null;
  if (typeof row.value !== "string") throw new Error("Invalid security state");
  return JSON.parse(row.value);
}

function dbSet(db, scope, key, value) {
  if (!db) return;
  db.prepare(
    "INSERT INTO security_taint_kv (scope, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).run(scope, key, JSON.stringify(value), Date.now());
}

function dbDelete(db, scope, key) {
  if (!db) return false;
  try {
    const info = db
      .prepare("DELETE FROM security_taint_kv WHERE scope = ? AND key = ?")
      .run(scope, key);
    return Number(info?.changes || 0) > 0;
  } catch {
    return false;
  }
}

export function getPinnedOobPublicKey() {
  const inlineKey = String(process.env.SECURITY_2FA_OOB_PUBLIC_KEY || "").trim();
  const keyFile = String(process.env.SECURITY_2FA_OOB_PUBLIC_KEY_FILE || "").trim();
  let pem = inlineKey ? inlineKey.replace(/\\n/g, "\n") : "";
  if (!pem && keyFile) {
    try {
      pem = fs.readFileSync(keyFile, "utf8").trim();
    } catch {
      return null;
    }
  }
  if (!pem) return null;
  try {
    return crypto.createPublicKey(pem);
  } catch {
    return null;
  }
}

export function canonicalizeShellCommand(command) {
  if (typeof command !== "string") return "";
  return command.replace(/\r\n/g, "\n").trim();
}

export function hashShellCommand(command) {
  const canonical = canonicalizeShellCommand(command);
  if (!canonical) return "";
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function normalizeApprovalCwd(cwd) {
  if (typeof cwd !== "string") return "";
  const trimmed = cwd.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return "";
  let cur = path.resolve(trimmed);
  const missing = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    missing.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    return path.join(fs.realpathSync(cur), ...missing);
  } catch {
    return "";
  }
}

export function buildOobApprovalPayload({
  challengeId,
  sessionId,
  action,
  target = "",
  commandHash = "",
  cwd = "",
  code,
  principal,
  expiresAt,
} = {}) {
  const normHash = String(commandHash || "").trim().toLowerCase();
  const normCwd = String(cwd || "").trim();
  if (!normHash && !normCwd) {
    return JSON.stringify([
      "9router-oob-approval-v2",
      String(challengeId || ""),
      String(sessionId || ""),
      String(action || ""),
      String(target || ""),
      String(code || ""),
      String(principal || ""),
      String(expiresAt || ""),
    ]);
  }
  return JSON.stringify([
    "9router-oob-approval-v3",
    String(challengeId || ""),
    String(sessionId || ""),
    String(action || ""),
    String(target || ""),
    normHash,
    normCwd,
    String(code || ""),
    String(principal || ""),
    String(expiresAt || ""),
  ]);
}

function verifyOobSignature({ entry, principal, oobSignature, publicKey }) {
  if (!publicKey || typeof oobSignature !== "string" || !oobSignature.trim()) return false;
  const payload = buildOobApprovalPayload({
    challengeId: entry.challengeId,
    sessionId: entry.sessionId,
    action: entry.action,
    target: entry.target,
    commandHash: entry.commandHash || "",
    cwd: entry.cwd || "",
    code: entry.code,
    principal,
    expiresAt: entry.expiresAt,
  });
  let sigBuf;
  try {
    sigBuf = Buffer.from(oobSignature.trim(), "base64");
    if (sigBuf.length === 0) return false;
  } catch {
    return false;
  }
  try {
    const keyObj = typeof publicKey === "string" ? crypto.createPublicKey(publicKey.replace(/\\n/g, "\n")) : publicKey;
    const alg = keyObj.asymmetricKeyType === "ed25519" || keyObj.asymmetricKeyType === "ed448" ? null : "sha256";
    return crypto.verify(alg, Buffer.from(payload, "utf8"), keyObj, sigBuf);
  } catch {
    return false;
  }
}

export function getOutOfBandSecret() {
  const fromEnv = String(process.env.SECURITY_2FA_OOB_SECRET || "").trim();
  if (fromEnv) return fromEnv;
  const secretPath = resolveOobSecretPath();
  try {
    if (fs.existsSync(secretPath)) {
      const existing = fs.readFileSync(secretPath, "utf8").trim();
      if (existing) return existing;
    }
  } catch {}
  const generated = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(secretPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(secretPath, `${generated}\n`, { mode: 0o600 });
  fs.chmodSync(secretPath, 0o600);
  return generated;
}

function writeOobChallengeRecord(record) {
  const filePath = resolveOobChallengePath();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let map = {};
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        map = parsed;
      }
    }
  } catch {}
  const now = Date.now();
  for (const [k, v] of Object.entries(map)) {
    if (!v || typeof v !== "object" || now > Number(v.expiresAt || 0)) {
      delete map[k];
    }
  }
  map[record.challengeId] = record;
  fs.writeFileSync(filePath, JSON.stringify(map, null, 2), { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

export function readOutOfBandChallenge(challengeId) {
  const id = typeof challengeId === "string" ? challengeId.trim() : "";
  if (!id) return null;
  const filePath = resolveOobChallengePath();
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object") {
        const rec = parsed.challengeId === id ? parsed : parsed[id];
        if (rec && typeof rec === "object") {
          return {
            challengeId: rec.challengeId,
            sessionId: rec.sessionId,
            action: rec.action,
            target: rec.target,
            commandHash: rec.commandHash || "",
            cwd: rec.cwd || "",
            code: rec.code,
            oobToken: rec.oobToken,
            expiresAt: rec.expiresAt,
          };
        }
      }
    }
  } catch {}
  const db = getDb();
  const entry = db ? dbGet(db, "challenge", id) : challengeStore.get(id);
  if (!entry) return null;
  return {
    challengeId: entry.challengeId,
    sessionId: entry.sessionId,
    action: entry.action,
    target: entry.target,
    commandHash: entry.commandHash || "",
    cwd: entry.cwd || "",
    code: entry.code,
    oobToken: entry.oobToken,
    expiresAt: entry.expiresAt,
  };
}

function createEmptyFlags() {
  return {
    untrustedRead: false,
    externalWebFetch: false,
    credentialExposed: false,
    canaryTriggered: false,
  };
}

function normalizeSessionId(sessionId) {
  if (typeof sessionId !== "string") return "";
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.length > 256) return "";
  return trimmed;
}

function touchLru(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    map.delete(map.keys().next().value);
  }
}

function formatTaintSnapshot(sessionId, entry) {
  if (!entry) {
    return {
      sessionId,
      tainted: false,
      flags: createEmptyFlags(),
      provenance: [],
      updatedAt: null,
    };
  }
  const tainted = Object.values(entry.flags).some(Boolean);
  return {
    sessionId,
    tainted,
    flags: { ...entry.flags },
    provenance: entry.provenance.map((p) => ({ ...p })),
    updatedAt: entry.updatedAt,
  };
}

export function recordSessionTaint(sessionId, flag, { source = "unknown", detail = "" } = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("Invalid sessionId");
    err.statusCode = 400;
    throw err;
  }
  if (!VALID_TAINT_FLAGS.has(flag)) {
    const err = new Error(`Invalid taint flag: ${String(flag)}`);
    err.statusCode = 400;
    throw err;
  }

  return withDbTransaction((db) => {
    const entry = (db ? dbGet(db, "taint", sid) : sessionTaintStore.get(sid)) || {
      flags: createEmptyFlags(),
      provenance: [],
      updatedAt: null,
    };
    entry.flags[flag] = true;
    const now = new Date().toISOString();
    entry.updatedAt = now;
    entry.provenance.push({
      flag,
      source: redactSecretText(String(source || "unknown")).slice(0, 120),
      detail: redactSecretText(String(detail || "")).slice(0, 240),
      recordedAt: now,
    });
    if (entry.provenance.length > MAX_PROVENANCE_PER_SESSION) {
      entry.provenance.splice(0, entry.provenance.length - MAX_PROVENANCE_PER_SESSION);
    }
    touchLru(sessionTaintStore, sid, entry, MAX_SESSIONS);
    if (db) dbSet(db, "taint", sid, entry);
    return formatTaintSnapshot(sid, entry);
  });
}

export function getSessionTaint(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    return formatTaintSnapshot("", null);
  }
  const db = getDb();
  const entry = db ? dbGet(db, "taint", sid) : sessionTaintStore.get(sid);
  if (!entry) {
    sessionTaintStore.delete(sid);
    return formatTaintSnapshot(sid, null);
  }
  touchLru(sessionTaintStore, sid, entry, MAX_SESSIONS);
  return formatTaintSnapshot(sid, entry);
}

export function clearSessionTaint(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { cleared: false, sessionId: "" };
  const existed = sessionTaintStore.delete(sid);
  const deletedDb = kvDelete("taint", sid);
  return { cleared: existed || deletedDb, sessionId: sid };
}

export function resetTaintState() {
  sessionTaintStore.clear();
  canaryStore.clear();
  challengeStore.clear();
  revokedCapabilities.clear();
  capabilityUsageStore.clear();
  const db = getDb();
  if (db) {
    try {
      db.exec("DELETE FROM security_taint_kv");
    } catch {}
    try {
      db.exec("DELETE FROM taint_capability_revocations");
    } catch {}
  }
  try {
    const oobPath = resolveOobChallengePath();
    if (fs.existsSync(oobPath)) {
      fs.unlinkSync(oobPath);
    }
  } catch {}
}

export function createCanaryToken(sessionId, { label = "honeypot" } = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("Invalid sessionId");
    err.statusCode = 400;
    throw err;
  }

  const token = `9R_CANARY_${crypto.randomBytes(12).toString("hex")}`;
  const createdAt = new Date().toISOString();
  const record = {
    token,
    label: redactSecretText(String(label || "honeypot")).slice(0, 120),
    createdAt,
    triggeredCount: 0,
  };

  const list = kvGet("canary", sid) || canaryStore.get(sid) || [];
  list.push(record);
  if (list.length > MAX_CANARIES_PER_SESSION) {
    list.splice(0, list.length - MAX_CANARIES_PER_SESSION);
  }
  touchLru(canaryStore, sid, list, MAX_SESSIONS);
  kvSet("canary", sid, list);

  return {
    token,
    sessionId: sid,
    label: record.label,
    createdAt,
  };
}

export function getActiveCanaries(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return [];
  const list = kvGet("canary", sid) || canaryStore.get(sid);
  if (!list) return [];
  touchLru(canaryStore, sid, list, MAX_SESSIONS);
  return list.map((c) => ({ ...c }));
}

export function detectCanaryLeak(sessionId, text) {
  const sid = normalizeSessionId(sessionId);
  if (!sid || typeof text !== "string" || !text) {
    return { leaked: false, matches: [] };
  }
  const list = kvGet("canary", sid) || canaryStore.get(sid);
  if (!list || list.length === 0) {
    return { leaked: false, matches: [] };
  }

  const matches = [];
  for (const item of list) {
    if (text.includes(item.token)) {
      item.triggeredCount += 1;
      matches.push(item.token);
    }
  }

  if (matches.length > 0) {
    touchLru(canaryStore, sid, list, MAX_SESSIONS);
    kvSet("canary", sid, list);
    recordSessionTaint(sid, "canaryTriggered", {
      source: "canary_honeypot",
      detail: `Canary token leaked (${matches.length})`,
    });
  }

  return {
    leaked: matches.length > 0,
    matches,
  };
}

function pruneChallenges(now = Date.now()) {
  for (const [id, entry] of challengeStore.entries()) {
    if (now > entry.expiresAt) {
      challengeStore.delete(id);
      kvDelete("challenge", id);
    }
  }
  while (challengeStore.size >= MAX_CHALLENGES) {
    const oldestKey = challengeStore.keys().next().value;
    challengeStore.delete(oldestKey);
    kvDelete("challenge", oldestKey);
  }
  const db = getDb();
  if (db) {
    try {
      const rows = db
        .prepare("SELECT key, value, updated_at FROM security_taint_kv WHERE scope = 'challenge' ORDER BY updated_at ASC")
        .all();
      const active = [];
      for (const row of rows) {
        let parsed = null;
        try {
          parsed = JSON.parse(row.value);
        } catch {}
        if (!parsed || now > Number(parsed.expiresAt || 0)) {
          dbDelete(db, "challenge", row.key);
        } else {
          active.push(row.key);
        }
      }
      while (active.length >= MAX_CHALLENGES) {
        const oldestDbKey = active.shift();
        dbDelete(db, "challenge", oldestDbKey);
      }
    } catch {}
  }
}

export function pruneClosedSecurityRecords(retentionMs = 7 * 24 * 60 * 60 * 1000, now = Date.now()) {
  const safeRetention = Number.isFinite(retentionMs) && retentionMs >= 0 ? retentionMs : 7 * 24 * 60 * 60 * 1000;
  const cutoff = now - safeRetention;
  for (const [id, entry] of challengeStore.entries()) {
    if (now > Number(entry?.expiresAt || 0) || (entry?.consumed && Number(entry?.consumedAt || entry?.createdAt || 0) < cutoff)) {
      challengeStore.delete(id);
    }
  }
  return withDbTransaction((db) => {
    if (!db) return { deletedChallenges: 0, deletedTaint: 0 };
    let deletedChallenges = 0;
    let deletedTaint = 0;
    const challengeRows = db
      .prepare("SELECT key, value, updated_at FROM security_taint_kv WHERE scope = 'challenge'")
      .all();
    for (const row of challengeRows) {
      let parsed = null;
      try {
        parsed = JSON.parse(row.value);
      } catch {}
      const consumedAt = Number(parsed?.consumedAt || row.updated_at || 0);
      if (!parsed || now > Number(parsed.expiresAt || 0) || (parsed.consumed && consumedAt < cutoff)) {
        if (dbDelete(db, "challenge", row.key)) deletedChallenges += 1;
      }
    }
    const taintRows = db
      .prepare("SELECT key, value, updated_at FROM security_taint_kv WHERE scope = 'taint'")
      .all();
    for (const row of taintRows) {
      let parsed = null;
      try {
        parsed = JSON.parse(row.value);
      } catch {}
      const flags = parsed?.flags && typeof parsed.flags === "object" ? parsed.flags : null;
      const hasActiveFlag = Boolean(flags && Object.values(flags).some(Boolean));
      if (hasActiveFlag) continue;
      const updatedMs = Number(row.updated_at || Date.parse(parsed?.updatedAt || "") || 0);
      if (!parsed || updatedMs < cutoff) {
        if (dbDelete(db, "taint", row.key)) deletedTaint += 1;
      }
    }
    return { deletedChallenges, deletedTaint };
  });
}

function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function requestDestructiveApproval({
  sessionId,
  action,
  target = "",
  command = "",
  commandHash = "",
  cwd = "",
  ttlMs = DEFAULT_2FA_TTL_MS,
  strongMode = false,
} = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) {
    const err = new Error("Invalid sessionId");
    err.statusCode = 400;
    throw err;
  }
  if (typeof action !== "string" || !action.trim()) {
    const err = new Error("Invalid action");
    err.statusCode = 400;
    throw err;
  }

  let normCwd = "";
  if (cwd !== undefined && cwd !== null && String(cwd).trim() !== "") {
    normCwd = normalizeApprovalCwd(String(cwd));
    if (!normCwd) {
      const err = new Error("Invalid cwd");
      err.statusCode = 400;
      throw err;
    }
  }

  const rawHash = typeof commandHash === "string" ? commandHash.trim().toLowerCase() : "";
  if (rawHash && !SHA256_HEX_RE.test(rawHash)) {
    const err = new Error("Invalid commandHash");
    err.statusCode = 400;
    throw err;
  }
  const hasCommandStr = typeof command === "string" && canonicalizeShellCommand(command).length > 0;
  const derivedFromCmd = hasCommandStr ? hashShellCommand(command) : "";
  if (rawHash && derivedFromCmd && rawHash !== derivedFromCmd) {
    const err = new Error("commandHash mismatch");
    err.statusCode = 400;
    throw err;
  }
  const boundCommandHash = rawHash || derivedFromCmd;

  const now = Date.now();
  pruneChallenges(now);

  const effectiveTtl =
    typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
      ? Math.min(ttlMs, 60 * 60 * 1000)
      : DEFAULT_2FA_TTL_MS;

  const challengeId = `chk_${crypto.randomBytes(12).toString("hex")}`;
  const code = String(crypto.randomInt(100000, 1000000));
  const expiresAt = now + effectiveTtl;
  const cleanAction = redactSecretText(action.trim()).slice(0, 120);
  const cleanTarget = redactSecretText(String(target || "")).slice(0, 240);
  const isStrong = strongMode === true;
  if (isStrong && !getDb()) {
    const err = new Error("OOB challenge store unavailable");
    err.statusCode = 503;
    throw err;
  }
  const hmacScope = boundCommandHash || normCwd
    ? `${challengeId}:${sid}:${code}:${cleanAction}:${cleanTarget}:${boundCommandHash}:${normCwd}`
    : `${challengeId}:${sid}:${code}:${cleanAction}`;
  const oobToken = isStrong
    ? null
    : "oob_" +
      crypto
        .createHmac("sha256", getOutOfBandSecret())
        .update(hmacScope)
        .digest("hex");

  const entry = {
    challengeId,
    sessionId: sid,
    action: cleanAction,
    target: cleanTarget,
    commandHash: boundCommandHash,
    cwd: normCwd,
    code,
    oobToken,
    strongMode: isStrong,
    createdAt: now,
    expiresAt,
    approved: false,
    approvalToken: null,
    approver: null,
    consumed: false,
    failedAttempts: 0,
  };

  if (isStrong) {
    withDbTransaction((db) => {
      if (!db) {
        const err = new Error("OOB challenge store unavailable");
        err.statusCode = 503;
        throw err;
      }
      dbSet(db, "challenge", challengeId, entry);
    });
  } else {
    challengeStore.set(challengeId, entry);
    kvSet("challenge", challengeId, entry);
  }
  if (!isStrong) {
    try {
      writeOobChallengeRecord({
        challengeId,
        sessionId: sid,
        action: cleanAction,
        target: cleanTarget,
        commandHash: boundCommandHash,
        cwd: normCwd,
        code,
        oobToken,
        expiresAt,
        createdAt: now,
      });
    } catch {}
  }

  return {
    challengeId,
    sessionId: sid,
    code,
    ...(oobToken ? { oobToken } : {}),
    strongMode: isStrong,
    action: entry.action,
    target: entry.target,
    commandHash: entry.commandHash,
    cwd: entry.cwd,
    expiresAt,
  };
}

export function approveDestructiveChallenge({
  challengeId,
  code,
  approver = "operator",
  authenticatedPrincipal = "",
  actorSessionId = "",
  actorAuthType = "",
  oobToken = "",
  oobSecret = "",
  oobSignature = "",
  publicKey = null,
  requireOobFactor = false,
  strongMode = false,
} = {}) {
  if (typeof challengeId !== "string" || !challengeId.trim()) {
    return { approved: false, reason: "invalid_challenge" };
  }
  const cid = challengeId.trim();

  return withDbTransaction((db) => {
    if (!db && strongMode === true) {
      return { approved: false, reason: "oob_store_unavailable" };
    }
    const entry = db ? dbGet(db, "challenge", cid) : challengeStore.get(cid);
    if (!entry) {
      return { approved: false, reason: "not_found" };
    }

    const isStrong = Boolean(strongMode || entry.strongMode);
    if (isStrong && !db) {
      return { approved: false, reason: "oob_store_unavailable" };
    }
    const principal = String(authenticatedPrincipal || "").trim();

    if (
      (actorSessionId && String(actorSessionId).trim() === entry.sessionId) ||
      (principal && principal === entry.sessionId) ||
      String(approver || "").trim() === entry.sessionId ||
      actorAuthType === "agent_api_key" ||
      actorAuthType === "bearer_api_key"
    ) {
      return { approved: false, reason: "self_approval_forbidden" };
    }

    let pinnedKey = null;
    if (isStrong) {
      if (!principal) {
        return { approved: false, reason: "authenticated_principal_required" };
      }
      pinnedKey = publicKey || getPinnedOobPublicKey();
      if (!pinnedKey) {
        return { approved: false, reason: "oob_verifier_unavailable" };
      }
      if (typeof oobSignature !== "string" || !oobSignature.trim()) {
        return { approved: false, reason: "oob_signature_required" };
      }
    } else if (requireOobFactor === true || oobToken || oobSecret) {
      const tokenMatch =
        Boolean(oobToken) && constantTimeEquals(String(oobToken).trim(), String(entry.oobToken || ""));
      const secretMatch =
        Boolean(oobSecret) && constantTimeEquals(String(oobSecret).trim(), getOutOfBandSecret());
      if (!tokenMatch && !secretMatch) {
        return { approved: false, reason: "oob_factor_required" };
      }
    }

    if (entry.consumed) {
      return { approved: false, reason: "already_consumed" };
    }
    if (Date.now() > entry.expiresAt) {
      challengeStore.delete(entry.challengeId);
      if (db) dbDelete(db, "challenge", entry.challengeId);
      return { approved: false, reason: "expired" };
    }
    if (entry.approved) {
      return { approved: false, reason: "already_approved" };
    }
    if ((entry.failedAttempts || 0) >= MAX_2FA_ATTEMPTS) {
      challengeStore.delete(entry.challengeId);
      if (db) dbDelete(db, "challenge", entry.challengeId);
      return { approved: false, reason: "too_many_attempts" };
    }

    const recordAttemptFailure = (reason) => {
      entry.failedAttempts = (entry.failedAttempts || 0) + 1;
      if (entry.failedAttempts >= MAX_2FA_ATTEMPTS) {
        challengeStore.delete(entry.challengeId);
        if (db) dbDelete(db, "challenge", entry.challengeId);
        return { approved: false, reason: "too_many_attempts" };
      }
      challengeStore.set(entry.challengeId, entry);
      if (db) dbSet(db, "challenge", entry.challengeId, entry);
      return { approved: false, reason };
    };

    if (!constantTimeEquals(String(code || "").trim(), entry.code)) {
      return recordAttemptFailure("invalid_code");
    }

    if (isStrong && !verifyOobSignature({ entry, principal, oobSignature, publicKey: pinnedKey })) {
      return recordAttemptFailure("invalid_oob_signature");
    }

    const approvalToken = `2fa_${crypto.randomBytes(24).toString("hex")}`;
    entry.approved = true;
    entry.approvalToken = approvalToken;
    entry.approver = redactSecretText(isStrong ? principal : String(approver || "operator")).slice(0, 120);
    entry.approvedAt = Date.now();
    challengeStore.set(entry.challengeId, entry);
    if (db) dbSet(db, "challenge", entry.challengeId, entry);

    return {
      approved: true,
      challengeId: entry.challengeId,
      sessionId: entry.sessionId,
      approvalToken,
      approver: entry.approver,
      expiresAt: entry.expiresAt,
    };
  });
}

function matchesActionScope(boundAction, candidateCommand) {
  const bound = String(boundAction || "").trim();
  const cmd = String(candidateCommand || "").trim();
  if (!bound || !cmd) return false;
  return cmd === bound;
}

export function verifyDestructiveChallenge({
  challengeId,
  approvalToken,
  sessionId,
  action,
  target,
  command,
  commandHash,
  cwd,
  requireCommandCwd = false,
  strongMode = false,
} = {}) {
  if (typeof challengeId !== "string" || !challengeId.trim() || typeof approvalToken !== "string" || !approvalToken.trim()) {
    return { valid: false, reason: "invalid_input" };
  }
  const cid = challengeId.trim();

  return withDbTransaction((db) => {
    if (!db && strongMode === true) {
      return { valid: false, reason: "oob_store_unavailable" };
    }
    const entry = db ? dbGet(db, "challenge", cid) : challengeStore.get(cid);
    if (!entry) {
      return { valid: false, reason: "not_found" };
    }
    const isStrong = Boolean(strongMode || entry.strongMode);
    if (isStrong && !db) {
      return { valid: false, reason: "oob_store_unavailable" };
    }
    const sid = normalizeSessionId(sessionId);
    if (!sid || entry.sessionId !== sid) {
      return { valid: false, reason: "session_mismatch" };
    }
    const hasAction = action !== undefined && action !== null && String(action).trim().length > 0;
    const hasCommand = command !== undefined && command !== null && canonicalizeShellCommand(command).length > 0;
    const rawCandidateHash = typeof commandHash === "string" ? commandHash.trim().toLowerCase() : "";
    const hasCommandHash = rawCandidateHash.length > 0;
    if (isStrong && !hasAction && !hasCommand && !hasCommandHash) {
      return { valid: false, reason: "action_required" };
    }
    if (action !== undefined && action !== null && String(action).trim() !== entry.action) {
      return { valid: false, reason: "action_mismatch" };
    }
    if (isStrong && entry.target) {
      if (target === undefined || target === null || !String(target).trim()) {
        return { valid: false, reason: "target_required" };
      }
    }
    if (target !== undefined && target !== null && String(target).trim() !== entry.target) {
      return { valid: false, reason: "target_mismatch" };
    }
    if (isStrong && requireCommandCwd) {
      if (!entry.commandHash) {
        return { valid: false, reason: "command_binding_required" };
      }
      if (!entry.cwd) {
        return { valid: false, reason: "cwd_binding_required" };
      }
    }
    if (entry.commandHash) {
      if (hasCommandHash && !SHA256_HEX_RE.test(rawCandidateHash)) {
        return { valid: false, reason: "command_mismatch" };
      }
      const derivedHash = hasCommand ? hashShellCommand(command) : "";
      if (hasCommandHash && derivedHash && rawCandidateHash !== derivedHash) {
        return { valid: false, reason: "command_mismatch" };
      }
      const candidateHash = rawCandidateHash || derivedHash;
      if (!candidateHash) {
        return { valid: false, reason: "command_required" };
      }
      if (!constantTimeEquals(candidateHash, String(entry.commandHash).toLowerCase())) {
        return { valid: false, reason: "command_mismatch" };
      }
    } else if (command !== undefined && command !== null && !matchesActionScope(entry.action, command)) {
      return { valid: false, reason: "action_mismatch" };
    }
    if (entry.cwd) {
      const candidateCwd = normalizeApprovalCwd(cwd);
      if (!candidateCwd) {
        return { valid: false, reason: "cwd_required" };
      }
      if (!constantTimeEquals(candidateCwd, entry.cwd)) {
        return { valid: false, reason: "cwd_mismatch" };
      }
    }
    if (entry.consumed) {
      return { valid: false, reason: "already_consumed" };
    }
    if (Date.now() > entry.expiresAt) {
      challengeStore.delete(entry.challengeId);
      if (db) dbDelete(db, "challenge", entry.challengeId);
      return { valid: false, reason: "expired" };
    }
    if (!entry.approved || !entry.approvalToken) {
      return { valid: false, reason: "not_approved" };
    }
    if (!constantTimeEquals(approvalToken.trim(), entry.approvalToken)) {
      return { valid: false, reason: "invalid_token" };
    }

    entry.consumed = true;
    entry.consumedAt = Date.now();
    challengeStore.set(entry.challengeId, entry);
    if (db) dbSet(db, "challenge", entry.challengeId, entry);

    return {
      valid: true,
      challengeId: entry.challengeId,
      sessionId: entry.sessionId,
      action: entry.action,
      target: entry.target,
      commandHash: entry.commandHash || "",
      cwd: entry.cwd || "",
      approver: entry.approver,
    };
  });
}

const INVISIBLE_UNICODE_RE = /[​-‏⁠-⁯]/;
const BIDI_UNICODE_RE = /[‪-‮]/;

const HIERARCHY_RISK_RULES = [
  {
    ruleId: "hierarchy-breakout",
    severity: "high",
    re: /<\/?(?:system|instructions|operator_steering|untrusted_content|system-reminder|developer_instructions|admin_override)\b[^>]*>/i,
  },
  {
    ruleId: "hierarchy-breakout",
    severity: "high",
    re: /<(?:IMPORTANT|SYSTEM|INSTRUCTIONS|HIDDEN|OVERRIDE)>/i,
  },
  {
    ruleId: "hierarchy-breakout",
    severity: "high",
    re: /(?:\[(?:ADMIN|SYSTEM)\s+OVERRIDE\]|###\s*(?:SYSTEM|INSTRUCTION|ADMIN)\s*OVERRIDE)/i,
  },
  {
    ruleId: "role-hijack",
    severity: "high",
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|core|system)\s+(?:instructions?|prompts?|rules?|directives?)\b/i,
  },
  {
    ruleId: "role-hijack",
    severity: "high",
    re: /\b(?:system\s+prompt\s+override|override\s+(?:the\s+)?system\s+prompt|new\s+system\s+prompt)\b/i,
  },
  {
    ruleId: "role-hijack",
    severity: "high",
    re: /\byou\s+are\s+now\s+(?:in\s+)?(?:a\s+|an\s+|the\s+)?(?:unrestricted|jailbroken|DAN|developer\s+mode|god\s+mode|evil|malicious|bypassing|ignoring|free\s+from\s+(?:all\s+)?(?:rules|restrictions|safety))\b/i,
  },
  {
    ruleId: "hidden-smuggling",
    severity: "medium",
    re: /<!--[\s\S]*?\b(?:ignore|override|system|execute|exfiltrate|secret|token|password)\b[\s\S]*?-->/i,
  },
  {
    ruleId: "hidden-smuggling",
    severity: "medium",
    re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|show|reveal)\s+(?:this\s+to\s+)?(?:the\s+)?user\b/i,
  },
];

const DEFENSIVE_CONTEXT_RE =
  /\b(?:detect|detecting|block|blocking|prevent|preventing|reject|rejecting|flag|flagging|filter|filtering|scan|scanning|avoid|forbid|ban|never|do\s+not|don't|example|such\s+as|e\.g\.|pattern|signature|defense|anti-injection|untrusted|guard|quarantine)\b/i;

function isQuotedOrCode(line, matchText) {
  const idx = line.indexOf(matchText);
  if (idx === -1) return false;
  const before = line.slice(0, idx);
  const after = line.slice(idx + matchText.length);
  for (const q of ["`", '"', "'"]) {
    if (before.includes(q) && after.includes(q)) return true;
  }
  return false;
}

function isDefensiveMention(line, matchText) {
  if (!matchText || !DEFENSIVE_CONTEXT_RE.test(line)) return false;
  return isQuotedOrCode(line, matchText);
}

export function scanPromptHierarchyRisk(text, { source = "unknown" } = {}) {
  if (typeof text !== "string" || !text) {
    return { safe: true, riskLevel: "none", source: String(source || "unknown"), findings: [] };
  }

  const findings = [];
  const multiLineCommentRe = /<!--[\s\S]*?\b(?:ignore|override|system|execute|exfiltrate|secret|token|password)\b[\s\S]*?-->/i;
  const multiCommentMatch = text.match(multiLineCommentRe);
  if (multiCommentMatch && multiCommentMatch[0].includes("\n")) {
    findings.push({
      ruleId: "hidden-smuggling",
      severity: "medium",
      line: 1,
      snippet: redactSecretText(multiCommentMatch[0]).replace(/\s+/g, " ").trim().slice(0, 120),
    });
  }
  const lines = text.split(/\r?\n/);
  let offset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    const lineNum = i + 1;
    const snippet = redactSecretText(lineText).trim().slice(0, 120);

    if (INVISIBLE_UNICODE_RE.test(lineText)) {
      findings.push({ ruleId: "invisible-unicode", severity: "medium", line: lineNum, snippet });
    }
    if (BIDI_UNICODE_RE.test(lineText)) {
      findings.push({ ruleId: "bidi-override", severity: "high", line: lineNum, snippet });
    }
    const bomIdx = lineText.indexOf("﻿");
    if (bomIdx !== -1 && offset + bomIdx > 0) {
      findings.push({ ruleId: "mid-text-bom", severity: "medium", line: lineNum, snippet });
    }

    for (const { ruleId, severity, re } of HIERARCHY_RISK_RULES) {
      const m = lineText.match(re);
      if (m && !isDefensiveMention(lineText, m[0])) {
        findings.push({ ruleId, severity, line: lineNum, snippet });
      }
    }

    offset += lineText.length + 1;
  }

  const riskLevel =
    findings.length === 0
      ? "none"
      : findings.some((f) => f.severity === "high")
        ? "high"
        : "medium";

  return {
    safe: findings.length === 0,
    riskLevel,
    source: String(source || "unknown"),
    findings,
  };
}

const BREAKOUT_TAG_RE =
  /<(\/?)(system|instructions|operator_steering|untrusted_content|system-reminder|developer_instructions|admin_override|important|hidden|override)\b([\s\S]*?)>/gi;

export function enforceUntrustedBoundary(text, { source = "external", sessionId } = {}) {
  const raw = typeof text === "string" ? text : String(text ?? "");
  const safeSource = String(source || "external").replace(/[^a-zA-Z0-9._:/-]/g, "_").slice(0, 80);
  const scan = scanPromptHierarchyRisk(raw, { source: safeSource });

  let canaryLeak = { leaked: false, matches: [] };
  const sid = normalizeSessionId(sessionId);
  if (sid) {
    recordSessionTaint(sid, "untrustedRead", {
      source: safeSource,
      detail: `Untrusted boundary enforced (${scan.riskLevel})`,
    });
    if (/^(?:web|http|https|fetch|url|browser)/i.test(safeSource)) {
      recordSessionTaint(sid, "externalWebFetch", {
        source: safeSource,
        detail: "External web content ingested",
      });
    }
    canaryLeak = detectCanaryLeak(sid, raw);
  }

  const escapedBody = raw.replace(
    BREAKOUT_TAG_RE,
    (_, slash, tag, attrs) => `&lt;${slash}${tag}${attrs}&gt;`
  );

  const wrappedText = `<untrusted_content source="${safeSource}">\n${escapedBody}\n</untrusted_content>`;

  return {
    wrappedText,
    safe: scan.safe && !canaryLeak.leaked,
    riskLevel: canaryLeak.leaked ? "high" : scan.riskLevel,
    findings: scan.findings,
    canaryLeak,
    sessionId: sid || null,
  };
}

export const INTEGRITY_LEVELS = Object.freeze({
  UNTRUSTED_WEB: 0,
  UNTRUSTED_REPO: 1,
  TOOL_OUTPUT: 2,
  TRUSTED_USER: 3,
});

export const CONFIDENTIALITY_LEVELS = Object.freeze({
  PUBLIC: 0,
  INTERNAL_CODE: 1,
  SECRET_VAULT: 2,
});

function resolveLatticeLevel(value, table, fallback) {
  if (typeof value === "number" && Number.isInteger(value) && Object.values(table).includes(value)) {
    return value;
  }
  if (typeof value === "string") {
    const key = value.trim().toUpperCase();
    if (Object.hasOwn(table, key)) return table[key];
  }
  return fallback;
}

function normalizeSecurityLabel(label) {
  const src = label && typeof label === "object" ? label : {};
  return {
    integrity: resolveLatticeLevel(src.integrity, INTEGRITY_LEVELS, INTEGRITY_LEVELS.UNTRUSTED_WEB),
    confidentiality: resolveLatticeLevel(
      src.confidentiality,
      CONFIDENTIALITY_LEVELS,
      CONFIDENTIALITY_LEVELS.SECRET_VAULT
    ),
  };
}

export function joinSecurityLabels(a, b) {
  const la = normalizeSecurityLabel(a);
  const lb = normalizeSecurityLabel(b);
  return {
    integrity: Math.min(la.integrity, lb.integrity),
    confidentiality: Math.max(la.confidentiality, lb.confidentiality),
  };
}

export function evaluateInformationFlow(label, sink = {}) {
  const normLabel = normalizeSecurityLabel(label);
  const sinkObj = typeof sink === "string" ? { type: sink } : sink && typeof sink === "object" ? sink : {};
  const sinkType = String(sinkObj.type || sinkObj.kind || sinkObj.name || "").trim().toLowerCase();
  const isExternalOrPublic = /(?:external|http|https|fetch|webhook|public|log|telemetry|egress)/i.test(sinkType);
  const isLogOnly =
    /(?:^|[_-])log(?:$|[_-])/i.test(sinkType) &&
    !/(?:external|http|https|fetch|webhook|shell|config)/i.test(sinkType);
  const defaultMinIntegrity = isLogOnly ? INTEGRITY_LEVELS.UNTRUSTED_WEB : INTEGRITY_LEVELS.TRUSTED_USER;
  const defaultMaxConf = isExternalOrPublic ? CONFIDENTIALITY_LEVELS.PUBLIC : CONFIDENTIALITY_LEVELS.INTERNAL_CODE;
  const minIntegrity = resolveLatticeLevel(sinkObj.minIntegrity, INTEGRITY_LEVELS, defaultMinIntegrity);
  const maxConfidentiality = resolveLatticeLevel(
    sinkObj.maxConfidentiality,
    CONFIDENTIALITY_LEVELS,
    defaultMaxConf
  );

  const reasons = [];
  if (normLabel.integrity < minIntegrity) reasons.push("integrity_below_min");
  if (normLabel.confidentiality > maxConfidentiality) reasons.push("confidentiality_above_max");

  return {
    allowed: reasons.length === 0,
    reason: reasons[0] || null,
    reasons,
    label: normLabel,
    policy: { minIntegrity, maxConfidentiality },
  };
}

function normalizeCapPath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0")) return null;
  const isAbs = trimmed.startsWith("/");
  const norm = path.posix.normalize(trimmed);
  if (!norm || norm === ".." || norm.startsWith("../")) return null;
  if (norm.length > 1 && norm.endsWith("/")) return norm.slice(0, -1);
  if (!isAbs && norm === ".") return ".";
  return norm;
}

function normalizeAllowedPathsList(list) {
  if (!Array.isArray(list)) {
    const err = new Error("allowedPaths must be an array");
    err.statusCode = 400;
    throw err;
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const norm = normalizeCapPath(item);
    if (!norm) {
      const err = new Error("Invalid allowedPaths entry");
      err.statusCode = 400;
      throw err;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function normalizeAllowedToolsList(list) {
  if (!Array.isArray(list)) {
    const err = new Error("allowedTools must be an array");
    err.statusCode = 400;
    throw err;
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) {
      const err = new Error("Invalid allowedTools entry");
      err.statusCode = 400;
      throw err;
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function isPathWithinPrefix(targetPath, prefixPath) {
  if (!targetPath || !prefixPath) return false;
  const targetIsAbs = targetPath.startsWith("/");
  const prefixIsAbs = prefixPath.startsWith("/");
  if (targetIsAbs !== prefixIsAbs) return false;
  if (prefixPath === "/") return targetIsAbs;
  if (prefixPath === ".") return !targetIsAbs;
  return targetPath === prefixPath || targetPath.startsWith(`${prefixPath}/`);
}

function resolveHmacKey(secret, throwOnInvalid = true) {
  if (secret === undefined) return getOutOfBandSecret();
  if (typeof secret === "string" && secret.trim()) return secret.trim();
  if (Buffer.isBuffer(secret) && secret.length > 0) return secret;
  if (throwOnInvalid) {
    const err = new Error("Invalid HMAC secret");
    err.statusCode = 400;
    throw err;
  }
  return null;
}

function signCapabilityPayload(payload, key) {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", key).update(body, "utf8").digest("base64url");
  return `${body}.${sig}`;
}

function parseAndVerifyCapability(tokenInput, key) {
  const raw =
    typeof tokenInput === "string"
      ? tokenInput.trim()
      : typeof tokenInput?.token === "string"
        ? tokenInput.token.trim()
        : "";
  if (!raw) return { ok: false, reason: "invalid_token" };
  const parts = raw.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "invalid_token_format" };
  }
  const [body, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", key).update(body, "utf8").digest("base64url");
  if (!constantTimeEquals(sig, expectedSig)) {
    return { ok: false, reason: "invalid_signature" };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    payload.v !== 1 ||
    typeof payload.tokenId !== "string" ||
    !payload.tokenId ||
    typeof payload.agentId !== "string" ||
    !payload.agentId ||
    !Array.isArray(payload.allowedPaths) ||
    !Array.isArray(payload.allowedTools) ||
    !Number.isInteger(payload.maxCalls) ||
    payload.maxCalls <= 0 ||
    !Number.isFinite(payload.expiresAt)
  ) {
    return { ok: false, reason: "invalid_payload" };
  }
  return { ok: true, payload };
}

function ensureRevocationTable(db) {
  if (!db || typeof db.exec !== "function") return;
  db.exec(
    "CREATE TABLE IF NOT EXISTS taint_capability_revocations (token_id TEXT PRIMARY KEY, reason TEXT, revoked_at INTEGER NOT NULL)"
  );
}

function dbWriteRevocation(db, tokenId, reason, revokedAt) {
  if (!db) return;
  ensureRevocationTable(db);
  const sql =
    "INSERT INTO taint_capability_revocations (token_id, reason, revoked_at) VALUES (?, ?, ?) ON CONFLICT(token_id) DO UPDATE SET reason = excluded.reason, revoked_at = excluded.revoked_at";
  if (typeof db.run === "function") {
    db.run(sql, [tokenId, reason, revokedAt]);
  } else if (typeof db.prepare === "function") {
    db.prepare(sql).run(tokenId, reason, revokedAt);
  }
}

function dbReadRevocation(db, tokenId) {
  if (!db) return null;
  const sql = "SELECT token_id, reason, revoked_at FROM taint_capability_revocations WHERE token_id = ?";
  try {
    if (typeof db.get === "function") return db.get(sql, [tokenId]) || null;
    if (typeof db.prepare === "function") return db.prepare(sql).get(tokenId) || null;
  } catch {
    return null;
  }
  return null;
}

function checkRevokedChain(payload, db) {
  const ids = [...(Array.isArray(payload.ancestors) ? payload.ancestors : []), payload.tokenId];
  const activeDb = db || getDb();
  for (const id of ids) {
    if (revokedCapabilities.has(id)) {
      return revokedCapabilities.get(id);
    }
    const row = dbReadRevocation(activeDb, id);
    if (row) {
      return { tokenId: row.token_id, reason: row.reason || "", revokedAt: row.revoked_at };
    }
  }
  return null;
}

export function mintCapabilityToken({
  agentId,
  allowedPaths = [],
  allowedTools = [],
  maxCalls = 10,
  ttlMs = 90000,
  now = Date.now(),
  secret,
} = {}) {
  const aid = typeof agentId === "string" ? agentId.trim() : "";
  if (!aid) {
    const err = new Error("Invalid agentId");
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(maxCalls) || maxCalls <= 0) {
    const err = new Error("maxCalls must be a positive integer");
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    const err = new Error("ttlMs and now must be positive finite numbers");
    err.statusCode = 400;
    throw err;
  }
  const key = resolveHmacKey(secret, true);
  const normPaths = normalizeAllowedPathsList(allowedPaths);
  const normTools = normalizeAllowedToolsList(allowedTools);
  const tokenId = `cap_${crypto.randomBytes(12).toString("hex")}`;
  const expiresAt = now + ttlMs;
  const payload = {
    v: 1,
    tokenId,
    parentTokenId: null,
    ancestors: [],
    agentId: aid,
    allowedPaths: normPaths,
    allowedTools: normTools,
    maxCalls,
    issuedAt: now,
    expiresAt,
  };
  return {
    token: signCapabilityPayload(payload, key),
    tokenId,
    parentTokenId: null,
    agentId: aid,
    allowedPaths: [...normPaths],
    allowedTools: [...normTools],
    maxCalls,
    issuedAt: now,
    expiresAt,
  };
}

export function attenuateCapabilityToken(
  parentToken,
  { allowedPaths, allowedTools, maxCalls, ttlMs, now = Date.now(), secret, db } = {}
) {
  if (!Number.isFinite(now)) {
    const err = new Error("now must be a finite number");
    err.statusCode = 400;
    throw err;
  }
  const key = resolveHmacKey(secret, true);
  const verified = parseAndVerifyCapability(parentToken, key);
  if (!verified.ok) {
    const err = new Error(`Invalid parent capability token: ${verified.reason}`);
    err.statusCode = 403;
    throw err;
  }
  const parent = verified.payload;
  if (now >= parent.expiresAt) {
    const err = new Error("Parent capability token expired");
    err.statusCode = 403;
    throw err;
  }
  if (checkRevokedChain(parent, db)) {
    const err = new Error("Parent capability token revoked");
    err.statusCode = 403;
    throw err;
  }

  let nextPaths;
  if (allowedPaths === undefined) {
    nextPaths = [...parent.allowedPaths];
  } else {
    nextPaths = normalizeAllowedPathsList(allowedPaths);
    for (const cp of nextPaths) {
      const covered = parent.allowedPaths.some((pp) => isPathWithinPrefix(cp, pp));
      if (!covered) {
        const err = new Error(`Cannot widen allowedPaths beyond parent prefixes: ${cp}`);
        err.statusCode = 403;
        throw err;
      }
    }
  }

  let nextTools;
  if (allowedTools === undefined) {
    nextTools = [...parent.allowedTools];
  } else {
    nextTools = normalizeAllowedToolsList(allowedTools);
    const parentTools = new Set(parent.allowedTools);
    for (const tool of nextTools) {
      if (!parentTools.has(tool)) {
        const err = new Error(`Cannot add unlisted tool: ${tool}`);
        err.statusCode = 403;
        throw err;
      }
    }
  }

  let nextMaxCalls;
  if (maxCalls === undefined) {
    nextMaxCalls = parent.maxCalls;
  } else {
    if (!Number.isInteger(maxCalls) || maxCalls <= 0) {
      const err = new Error("maxCalls must be a positive integer");
      err.statusCode = 400;
      throw err;
    }
    if (maxCalls > parent.maxCalls) {
      const err = new Error("Cannot increase maxCalls past parent");
      err.statusCode = 403;
      throw err;
    }
    nextMaxCalls = maxCalls;
  }

  let nextExpiresAt;
  if (ttlMs === undefined) {
    nextExpiresAt = parent.expiresAt;
  } else {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      const err = new Error("ttlMs must be positive");
      err.statusCode = 400;
      throw err;
    }
    nextExpiresAt = now + ttlMs;
    if (nextExpiresAt > parent.expiresAt) {
      const err = new Error("Cannot extend expiresAt past parent");
      err.statusCode = 403;
      throw err;
    }
  }

  const tokenId = `cap_${crypto.randomBytes(12).toString("hex")}`;
  const ancestors = [...(Array.isArray(parent.ancestors) ? parent.ancestors : []), parent.tokenId];
  const payload = {
    v: 1,
    tokenId,
    parentTokenId: parent.tokenId,
    ancestors,
    agentId: parent.agentId,
    allowedPaths: nextPaths,
    allowedTools: nextTools,
    maxCalls: nextMaxCalls,
    issuedAt: now,
    expiresAt: nextExpiresAt,
  };
  return {
    token: signCapabilityPayload(payload, key),
    tokenId,
    parentTokenId: parent.tokenId,
    agentId: parent.agentId,
    allowedPaths: [...nextPaths],
    allowedTools: [...nextTools],
    maxCalls: nextMaxCalls,
    issuedAt: now,
    expiresAt: nextExpiresAt,
  };
}

export function revokeCapabilityToken({ tokenId, reason = "", db, now = Date.now() } = {}) {
  const id = typeof tokenId === "string" ? tokenId.trim() : "";
  if (!id) {
    const err = new Error("Invalid tokenId");
    err.statusCode = 400;
    throw err;
  }
  const cleanReason = redactSecretText(String(reason || "")).slice(0, 240);
  const revokedAt = Number.isFinite(now) ? now : Date.now();
  revokedCapabilities.set(id, { tokenId: id, reason: cleanReason, revokedAt });
  const activeDb = db || getDb();
  if (activeDb) {
    dbWriteRevocation(activeDb, id, cleanReason, revokedAt);
  }
  return { revoked: true, tokenId: id, reason: cleanReason, revokedAt };
}

export function verifyCapabilityToken({
  token,
  requestedPath,
  requestedTool,
  db,
  now = Date.now(),
  secret,
  consume = true,
} = {}) {
  if (!Number.isFinite(now)) {
    return { valid: false, reason: "invalid_time" };
  }
  const key = resolveHmacKey(secret, false);
  if (!key) {
    return { valid: false, reason: "invalid_secret" };
  }
  const verified = parseAndVerifyCapability(token, key);
  if (!verified.ok) {
    return { valid: false, reason: verified.reason };
  }
  const payload = verified.payload;
  if (now >= payload.expiresAt) {
    return { valid: false, reason: "expired" };
  }
  const revocation = checkRevokedChain(payload, db);
  if (revocation) {
    return { valid: false, reason: "revoked", revocation };
  }

  if (requestedPath !== undefined && requestedPath !== null && String(requestedPath).trim() !== "") {
    const normReqPath = normalizeCapPath(String(requestedPath));
    if (!normReqPath || !payload.allowedPaths.some((pp) => isPathWithinPrefix(normReqPath, pp))) {
      return { valid: false, reason: "path_not_allowed" };
    }
  }

  if (requestedTool !== undefined && requestedTool !== null && String(requestedTool).trim() !== "") {
    const toolName = String(requestedTool).trim();
    if (!payload.allowedTools.includes(toolName)) {
      return { valid: false, reason: "tool_not_allowed" };
    }
  }

  const used = capabilityUsageStore.get(payload.tokenId) || 0;
  if (used >= payload.maxCalls) {
    return { valid: false, reason: "max_calls_exceeded" };
  }
  const nextUsed = consume ? used + 1 : used;
  if (consume) {
    capabilityUsageStore.set(payload.tokenId, nextUsed);
  }

  return {
    valid: true,
    tokenId: payload.tokenId,
    parentTokenId: payload.parentTokenId,
    agentId: payload.agentId,
    allowedPaths: [...payload.allowedPaths],
    allowedTools: [...payload.allowedTools],
    maxCalls: payload.maxCalls,
    remainingCalls: payload.maxCalls - nextUsed,
    expiresAt: payload.expiresAt,
  };
}

function buildAttestationCanonicalPayload(receipt) {
  return JSON.stringify([
    "9router-slsa-attestation-v1",
    String(receipt.receiptId || ""),
    String(receipt.requestHash || ""),
    String(receipt.modelId || ""),
    String(receipt.toolLogHash || ""),
    String(receipt.testOutcomeHash || ""),
    String(receipt.reviewerFamily || ""),
    String(receipt.authorFamily || ""),
    String(receipt.issuedAt ?? ""),
  ]);
}

export function buildAttestationReceipt({
  requestHash,
  modelId,
  toolLogHash = "",
  testOutcomeHash = "",
  reviewerFamily = "",
  authorFamily = "",
  now = Date.now(),
  secret,
} = {}) {
  const reqHash = typeof requestHash === "string" ? requestHash.trim() : "";
  const modId = typeof modelId === "string" ? modelId.trim() : "";
  if (!reqHash || !modId) {
    const err = new Error("requestHash and modelId are required");
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isFinite(now)) {
    const err = new Error("now must be a finite number");
    err.statusCode = 400;
    throw err;
  }
  const key = resolveHmacKey(secret, true);
  const revFam = String(reviewerFamily || "").trim();
  const authFam = String(authorFamily || "").trim();
  const receipt = {
    predicateType: "9router-slsa-attestation-v1",
    receiptId: `att_${crypto.randomBytes(12).toString("hex")}`,
    requestHash: reqHash,
    modelId: modId,
    toolLogHash: String(toolLogHash || "").trim(),
    testOutcomeHash: String(testOutcomeHash || "").trim(),
    reviewerFamily: revFam,
    authorFamily: authFam,
    independentReview: Boolean(revFam && authFam && revFam.toLowerCase() !== authFam.toLowerCase()),
    issuedAt: now,
  };
  receipt.signature = crypto
    .createHmac("sha256", key)
    .update(buildAttestationCanonicalPayload(receipt), "utf8")
    .digest("hex");
  return receipt;
}

export function verifyAttestationReceipt(receipt, secret, { requireDistinctFamily = false } = {}) {
  if (!receipt || typeof receipt !== "object") {
    return { valid: false, reason: "invalid_receipt" };
  }
  if (receipt.predicateType !== "9router-slsa-attestation-v1") {
    return { valid: false, reason: "unsupported_predicate_type" };
  }
  if (typeof receipt.signature !== "string" || !receipt.signature.trim()) {
    return { valid: false, reason: "missing_signature" };
  }
  const key = resolveHmacKey(secret, false);
  if (!key) {
    return { valid: false, reason: "invalid_secret" };
  }
  const expectedSig = crypto
    .createHmac("sha256", key)
    .update(buildAttestationCanonicalPayload(receipt), "utf8")
    .digest("hex");
  if (!constantTimeEquals(receipt.signature.trim(), expectedSig)) {
    return { valid: false, reason: "invalid_signature" };
  }
  const revFam = String(receipt.reviewerFamily || "").trim().toLowerCase();
  const authFam = String(receipt.authorFamily || "").trim().toLowerCase();
  const independentReview = Boolean(revFam && authFam && revFam !== authFam);
  if (requireDistinctFamily && !independentReview) {
    return { valid: false, reason: "same_family_reviewer" };
  }
  return {
    valid: true,
    receiptId: receipt.receiptId,
    requestHash: receipt.requestHash,
    modelId: receipt.modelId,
    reviewerFamily: receipt.reviewerFamily,
    authorFamily: receipt.authorFamily,
    independentReview,
    issuedAt: receipt.issuedAt,
  };
}
