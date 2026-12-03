import crypto from "node:crypto";
import path from "node:path";
import { getAgentBoardDb } from "./agentBoard.js";

const VALID_STATUSES = new Set(["active", "released"]);
const initializedAdrDbs = new WeakSet();

function normalizeGlobInput(rawGlob) {
  if (typeof rawGlob !== "string" || !rawGlob.trim() || rawGlob.includes("\0")) {
    throw new Error("Glob pattern must be a non-empty string");
  }
  let normalized = rawGlob.trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (!normalized) {
    throw new Error("Glob pattern must be a non-empty string");
  }
  return normalized;
}

export function globToRegex(rawGlob) {
  const normalized = normalizeGlobInput(rawGlob);
  let regexStr = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.+/)?";
          i += 3;
        } else {
          regexStr += ".*";
          i += 2;
        }
      } else {
        regexStr += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const closeIdx = normalized.indexOf("}", i + 1);
      if (closeIdx !== -1 && !normalized.slice(i + 1, closeIdx).includes("{")) {
        const alts = normalized
          .slice(i + 1, closeIdx)
          .split(",")
          .map((part) => part.replace(/[.+^$()|[\]\\]/g, "\\$&"));
        regexStr += `(?:${alts.join("|")})`;
        i = closeIdx + 1;
      } else {
        regexStr += "\\{";
        i += 1;
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

async function getAdrDb(options = {}) {
  const db = await getAgentBoardDb(options);
  if (!initializedAdrDbs.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS adr_locks (
        id TEXT PRIMARY KEY,
        glob TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        base_commit TEXT NOT NULL DEFAULT '',
        conflict_keywords_json TEXT NOT NULL DEFAULT '[]',
        override_token_sha256 TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_adr_locks_status_glob ON adr_locks(status, glob);
    `);
    initializedAdrDbs.add(db);
  }
  return db;
}

function safeJsonArray(raw) {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string" && item.trim()) : [];
  } catch {
    return [];
  }
}

function normalizeKeywords(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function constantTimeHexEqual(expectedHex, actualHex) {
  if (typeof expectedHex !== "string" || typeof actualHex !== "string") return false;
  if (!/^[a-f0-9]{64}$/i.test(expectedHex) || !/^[a-f0-9]{64}$/i.test(actualHex)) return false;
  const a = Buffer.from(expectedHex.toLowerCase(), "hex");
  const b = Buffer.from(actualHex.toLowerCase(), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalizeMatchPath(rawPath, repoRoot = null) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error("Target path must be a non-empty string");
  }
  const trimmed = rawPath.trim();
  const base = typeof repoRoot === "string" && repoRoot.trim() ? path.resolve(repoRoot.trim()) : process.cwd();
  let candidate = trimmed.replace(/\\/g, "/");
  if (path.isAbsolute(trimmed)) {
    const resolvedBase = path.resolve(base);
    const resolvedTarget = path.resolve(trimmed);
    const rel = path.relative(resolvedBase, resolvedTarget);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      candidate = rel.split(path.sep).join("/");
    } else if (rel === "") {
      candidate = ".";
    }
  }
  while (candidate.startsWith("./")) {
    candidate = candidate.slice(2);
  }
  return candidate;
}

function mapAdrRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    glob: row.glob,
    decision: row.decision,
    reason: row.reason || "",
    baseCommit: row.base_commit || "",
    conflictKeywords: safeJsonArray(row.conflict_keywords_json),
    overrideTokenSha256: row.override_token_sha256 || "",
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatLockedDecisionContext(lock, matchedPaths = []) {
  const lines = [
    `[Locked Decision] (${lock.glob}) ${lock.decision}`,
    `Reason: ${lock.reason || "Protected architectural decision"}${lock.baseCommit ? ` (base: ${lock.baseCommit})` : ""}`,
  ];
  if (lock.conflictKeywords.length > 0) {
    lines.push(`Conflict keywords: ${lock.conflictKeywords.join(", ")}`);
  } else if (matchedPaths.length > 0) {
    lines.push(`Matched paths: ${matchedPaths.join(", ")}`);
  }
  return lines.join("\n");
}

export async function lockAdrDecision(input = {}, options = {}) {
  const mergedOpts = input?.dbPath ? { ...options, dbPath: input.dbPath } : options;
  const glob = normalizeGlobInput(input.glob);
  globToRegex(glob);

  const decision = typeof input.decision === "string" ? input.decision.trim() : "";
  if (!decision) {
    throw new Error("ADR decision is required");
  }

  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  const baseCommit = typeof (input.baseCommit ?? input.base_commit) === "string"
    ? (input.baseCommit ?? input.base_commit).trim()
    : "";
  const conflictKeywords = normalizeKeywords(input.conflictKeywords ?? input.conflict_keywords);
  const rawOverrideSha = input.overrideTokenSha256 ?? input.override_token_sha256;
  const rawOverrideToken = input.overrideToken ?? input.override_token;

  let overrideTokenSha256 = "";
  if (typeof rawOverrideSha === "string" && rawOverrideSha.trim()) {
    if (!/^[a-f0-9]{64}$/i.test(rawOverrideSha.trim())) {
      throw new Error("overrideTokenSha256 must be a 64-character hex digest");
    }
    overrideTokenSha256 = rawOverrideSha.trim().toLowerCase();
  } else if (typeof rawOverrideToken === "string" && rawOverrideToken.length > 0) {
    overrideTokenSha256 = sha256Hex(rawOverrideToken);
  }

  const status = typeof input.status === "string" && input.status.trim()
    ? input.status.trim()
    : "active";
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`Invalid ADR lock status: ${status}`);
  }

  const id = typeof input.id === "string" && input.id.trim()
    ? input.id.trim()
    : crypto.randomUUID();
  const now = new Date().toISOString();

  const db = await getAdrDb(mergedOpts);
  db.run(
    `INSERT INTO adr_locks (
      id, glob, decision, reason, base_commit,
      conflict_keywords_json, override_token_sha256, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      glob = excluded.glob,
      decision = excluded.decision,
      reason = excluded.reason,
      base_commit = excluded.base_commit,
      conflict_keywords_json = excluded.conflict_keywords_json,
      override_token_sha256 = excluded.override_token_sha256,
      status = excluded.status,
      updated_at = excluded.updated_at`,
    [
      id,
      glob,
      decision,
      reason,
      baseCommit,
      JSON.stringify(conflictKeywords),
      overrideTokenSha256,
      status,
      now,
      now,
    ]
  );
  const row = db.get("SELECT * FROM adr_locks WHERE id = ?", [id]);
  return mapAdrRow(row);
}

export async function listAdrLocks(filters = {}, options = {}) {
  const mergedOpts = filters?.dbPath ? { ...options, dbPath: filters.dbPath } : options;
  const db = await getAdrDb(mergedOpts);
  const clauses = [];
  const params = [];
  if (typeof filters?.status === "string" && filters.status.trim() && filters.status.trim() !== "all") {
    clauses.push("status = ?");
    params.push(filters.status.trim());
  }
  if (typeof filters?.glob === "string" && filters.glob.trim()) {
    clauses.push("glob = ?");
    params.push(normalizeGlobInput(filters.glob));
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.all(
    `SELECT * FROM adr_locks ${where} ORDER BY created_at DESC, rowid ASC`,
    params
  );
  const mapped = rows.map(mapAdrRow);
  if (typeof filters?.path === "string" && filters.path.trim()) {
    const targetPath = normalizeMatchPath(filters.path, mergedOpts?.repoRoot);
    return mapped.filter((lock) => globToRegex(lock.glob).test(targetPath));
  }
  return mapped;
}

export async function releaseAdrLock(idOrGlob, options = {}) {
  const isObj = idOrGlob && typeof idOrGlob === "object";
  const key = isObj ? (idOrGlob.id || idOrGlob.glob) : idOrGlob;
  const mergedOpts = isObj && idOrGlob.dbPath ? { ...options, dbPath: idOrGlob.dbPath } : options;
  if (typeof key !== "string" || !key.trim()) {
    throw new Error("idOrGlob must be a non-empty string");
  }
  const cleanKey = key.trim();
  const normalizedGlob = cleanKey.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const now = new Date().toISOString();

  const db = await getAdrDb(mergedOpts);
  const res = db.run(
    `UPDATE adr_locks
     SET status = 'released', updated_at = ?
     WHERE status = 'active' AND (id = ? OR glob = ? OR glob = ?)`,
    [now, cleanKey, cleanKey, normalizedGlob]
  );
  return {
    ok: true,
    released: Number(res?.changes || 0),
    idOrGlob: cleanKey,
  };
}

export async function checkAdrLocksForPaths(paths, options = {}) {
  const rawList = Array.isArray(paths)
    ? paths
    : typeof paths === "string"
      ? [paths]
      : Array.isArray(paths?.paths)
        ? paths.paths
        : [];
  const normalizedPaths = rawList
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => normalizeMatchPath(item, options?.repoRoot));

  if (normalizedPaths.length === 0) {
    return {
      locked: false,
      locks: [],
      contexts: [],
      contextText: "",
    };
  }

  const activeLocks = await listAdrLocks({ status: "active" }, options);
  const matchedLocks = [];
  const contexts = [];

  for (const lock of activeLocks) {
    const re = globToRegex(lock.glob);
    const matchedPaths = normalizedPaths.filter((p) => re.test(p));
    if (matchedPaths.length === 0) continue;
    const context = formatLockedDecisionContext(lock, matchedPaths);
    matchedLocks.push({
      ...lock,
      matchedPaths,
      context,
    });
    contexts.push(context);
  }

  return {
    locked: matchedLocks.length > 0,
    locks: matchedLocks,
    contexts,
    contextText: contexts.join("\n\n"),
  };
}

export async function assertAdrCompliantEdit({ path: targetPath, proposedSummary = "", overrideToken = "" } = {}, options = {}) {
  const normPath = normalizeMatchPath(targetPath, options?.repoRoot);
  const check = await checkAdrLocksForPaths([normPath], options);
  if (!check.locked) {
    return {
      ok: true,
      allowed: true,
      overridden: false,
      path: normPath,
      matchedLocks: [],
      conflicts: [],
      contexts: [],
    };
  }

  const summaryLower = typeof proposedSummary === "string" ? proposedSummary.toLowerCase() : "";
  const conflicts = [];

  for (const lock of check.locks) {
    if (lock.conflictKeywords.length === 0) continue;
    const matchedKeywords = lock.conflictKeywords.filter((kw) => summaryLower.includes(kw));
    if (matchedKeywords.length > 0) {
      conflicts.push({
        lockId: lock.id,
        glob: lock.glob,
        decision: lock.decision,
        reason: lock.reason,
        matchedKeywords,
        overrideTokenSha256: lock.overrideTokenSha256,
        context: lock.context,
      });
    }
  }

  if (conflicts.length === 0) {
    return {
      ok: true,
      allowed: true,
      overridden: false,
      path: normPath,
      matchedLocks: check.locks,
      conflicts: [],
      contexts: check.contexts,
    };
  }

  const tokenHash = typeof overrideToken === "string" && overrideToken.length > 0
    ? sha256Hex(overrideToken)
    : "";
  const allAuthorized = Boolean(tokenHash) && conflicts.every((c) => constantTimeHexEqual(c.overrideTokenSha256, tokenHash));

  if (allAuthorized) {
    return {
      ok: true,
      allowed: true,
      overridden: true,
      path: normPath,
      matchedLocks: check.locks,
      conflicts,
      contexts: check.contexts,
    };
  }

  if (options?.throwOnConflict === false) {
    return {
      ok: false,
      allowed: false,
      overridden: false,
      path: normPath,
      matchedLocks: check.locks,
      conflicts,
      contexts: check.contexts,
    };
  }

  const summaryMsg = conflicts
    .map((c) => `${c.glob} (${c.matchedKeywords.join(", ")}): ${c.decision}`)
    .join("; ");
  const err = new Error(`ADR lock conflict on ${normPath}: ${summaryMsg}`);
  err.code = "ADR_LOCK_VIOLATION";
  err.status = 409;
  err.path = normPath;
  err.conflicts = conflicts;
  err.contexts = check.contexts;
  throw err;
}
