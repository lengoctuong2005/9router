import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { computeErrorSignatureHash, replaceDejaVuHints } from "open-sse/rtk/dejaVuHint.js";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS deja_vu_hints (
  id TEXT PRIMARY KEY,
  signature_hash TEXT NOT NULL UNIQUE,
  pattern TEXT NOT NULL,
  cause TEXT NOT NULL,
  fix TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

function resolveDbPath(options = {}) {
  if (typeof options?.dbPath === "string" && options.dbPath.trim()) {
    return options.dbPath.trim();
  }
  if (typeof process.env.AGENT_BOARD_DB === "string" && process.env.AGENT_BOARD_DB.trim()) {
    return process.env.AGENT_BOARD_DB.trim();
  }
  const dataDir =
    typeof process.env.DATA_DIR === "string" && process.env.DATA_DIR.trim()
      ? process.env.DATA_DIR.trim()
      : path.join(os.homedir(), ".9router");
  return path.join(dataDir, "agent-board.db");
}

function withDejaVuDb(options, fn) {
  const dbPath = resolveDbPath(options);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(SCHEMA_SQL);
    return fn(db);
  } finally {
    db.close();
  }
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    signatureHash: row.signature_hash,
    pattern: row.pattern,
    cause: row.cause,
    fix: row.fix,
    hitCount: Number(row.hit_count || 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listDejaVuHints(options = {}) {
  return withDejaVuDb(options, (db) => {
    const rows = db
      .prepare("SELECT id, signature_hash, pattern, cause, fix, hit_count, created_at, updated_at FROM deja_vu_hints ORDER BY updated_at DESC, created_at DESC")
      .all();
    return rows.map(mapRow);
  });
}

export function upsertDejaVuHint(entry, options = {}) {
  if (!entry || typeof entry !== "object") {
    throw new Error("Invalid hint entry");
  }
  const rawPattern = typeof entry.pattern === "string" ? entry.pattern.trim() : "";
  const rawCause = typeof entry.cause === "string" ? entry.cause.trim() : "";
  const rawFix = typeof entry.fix === "string" ? entry.fix.trim() : "";
  if (!rawPattern || !rawCause || !rawFix) {
    throw new Error("pattern, cause, and fix are required");
  }
  const pattern = redactSecretText(rawPattern).trim();
  const cause = redactSecretText(rawCause).trim();
  const fix = redactSecretText(rawFix).trim();
  if (!pattern || !cause || !fix) {
    throw new Error("pattern, cause, and fix are required");
  }

  const signatureHash =
    typeof entry.signatureHash === "string" && entry.signatureHash.trim()
      ? entry.signatureHash.trim().toLowerCase()
      : computeErrorSignatureHash(pattern);
  const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : crypto.randomUUID();
  const now = Date.now();

  return withDejaVuDb(options, (db) => {
    db.prepare(
      `INSERT INTO deja_vu_hints (id, signature_hash, pattern, cause, fix, hit_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(signature_hash) DO UPDATE SET
         pattern = excluded.pattern,
         cause = excluded.cause,
         fix = excluded.fix,
         updated_at = excluded.updated_at`
    ).run(id, signatureHash, pattern, cause, fix, now, now);

    const row = db
      .prepare("SELECT id, signature_hash, pattern, cause, fix, hit_count, created_at, updated_at FROM deja_vu_hints WHERE signature_hash = ?")
      .get(signatureHash);
    return mapRow(row);
  });
}

export function deleteDejaVuHint(idOrHash, options = {}) {
  if (typeof idOrHash !== "string" || !idOrHash.trim()) {
    return { deleted: false, changes: 0 };
  }
  const key = idOrHash.trim();
  return withDejaVuDb(options, (db) => {
    const info = db
      .prepare("DELETE FROM deja_vu_hints WHERE id = ? OR signature_hash = ?")
      .run(key, key.toLowerCase());
    const changes = Number(info?.changes || 0);
    return { deleted: changes > 0, changes };
  });
}

export function syncDejaVuHintsToRtk(options = {}) {
  const hints = listDejaVuHints(options);
  const synced = replaceDejaVuHints(hints);
  return { synced, hints };
}
