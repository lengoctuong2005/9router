import crypto from "node:crypto";
import path from "node:path";
import { getAgentBoardDb, normalizeBoardPath } from "@/lib/agents/agentBoard";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";

const MAX_CONTENT_SCAN_BYTES = 256 * 1024;
const MAX_SIGNATURES = 256;

function ensureContractSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS contract_snapshots (
      repo_root TEXT NOT NULL,
      file_path TEXT NOT NULL,
      signature_hash TEXT NOT NULL,
      signatures_json TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (repo_root, file_path)
    );
    CREATE TABLE IF NOT EXISTS contract_drift_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_root TEXT NOT NULL,
      source_file TEXT NOT NULL,
      source_session_id TEXT NOT NULL DEFAULT '',
      target_session_id TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      acked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_contract_drift_target
      ON contract_drift_alerts(repo_root, acked, target_session_id, created_at);
  `);
}

function normalizeSignature(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim().slice(0, 240);
}

export function extractExportSignatures(content, filePath = "") {
  if (typeof content !== "string" || !content) return [];
  const bounded = content.slice(0, MAX_CONTENT_SCAN_BYTES);
  const ext = typeof filePath === "string" ? path.extname(filePath).toLowerCase() : "";
  const sigs = [];
  const seen = new Set();

  const push = (kind, name, params = "") => {
    if (sigs.length >= MAX_SIGNATURES) return;
    const norm = redactSecretText(normalizeSignature(`${kind} ${name}${params ? `(${params})` : ""}`)).slice(0, 240);
    if (!seen.has(norm)) {
      seen.add(norm);
      sigs.push(norm);
    }
  };

  if (ext === ".rs") {
    const fnRe = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)/gm;
    let m;
    while ((m = fnRe.exec(bounded)) !== null) push("pub fn", m[1], m[2]);
    const typeRe = /^\s*pub(?:\([^)]*\))?\s+(?:struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
    while ((m = typeRe.exec(bounded)) !== null) push("pub type", m[1]);
    return sigs.sort();
  }

  if (ext === ".py") {
    const fnRe = /^(?:async\s+)?def\s+([A-Za-z][A-Za-z0-9_]*)\s*\(([^)]*)\)/gm;
    let m;
    while ((m = fnRe.exec(bounded)) !== null) push("def", m[1], m[2]);
    const clsRe = /^class\s+([A-Za-z][A-Za-z0-9_]*)/gm;
    while ((m = clsRe.exec(bounded)) !== null) push("class", m[1]);
    return sigs.sort();
  }

  const jsFnRe = /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/gm;
  let m;
  while ((m = jsFnRe.exec(bounded)) !== null) push("export fn", m[1], m[2]);

  const jsConstRe = /^\s*export\s+(?:const|let|class|type|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:=\s*(?:async\s*)?\(([^)]*)\)\s*=>)?/gm;
  while ((m = jsConstRe.exec(bounded)) !== null) push("export", m[1], m[2] || "");

  return sigs.sort();
}

function hashSignatures(sigs) {
  return crypto.createHash("sha256").update(JSON.stringify(sigs)).digest("hex");
}

function diffSignatures(prevList, nextList) {
  const prevSet = new Set(prevList);
  const nextSet = new Set(nextList);
  const removed = prevList.filter((s) => !nextSet.has(s));
  const added = nextList.filter((s) => !prevSet.has(s));
  return { removed, added };
}

function listPeerSessions(db, repoRoot, sourceSessionId) {
  const targets = new Set();
  const safeQueries = [
    ["SELECT DISTINCT session_id FROM file_claims WHERE (repo_root = ? OR repo_root = '') AND session_id != ?", [repoRoot, sourceSessionId]],
    ["SELECT DISTINCT session_id FROM agents WHERE (repo_root = ? OR repo_root = '') AND session_id != ? AND status != 'offline'", [repoRoot, sourceSessionId]],
  ];
  for (const [sql, params] of safeQueries) {
    try {
      const rows = db.all(sql, params);
      for (const r of rows) {
        if (typeof r?.session_id === "string" && r.session_id.trim()) {
          targets.add(r.session_id.trim());
        }
      }
    } catch {
      continue;
    }
  }
  return [...targets];
}

export async function recordContractChange(options = {}) {
  const {
    repoRoot,
    filePath,
    content,
    sessionId = "",
    nowMs = Date.now(),
    ...dbOpts
  } = options && typeof options === "object" ? options : {};
  if (typeof content !== "string") {
    throw new Error("Contract file content string is required");
  }
  if (typeof filePath !== "string" || !filePath.trim()) {
    return { ok: true, changed: false, file: "", signatures: [], alertsCreated: 0 };
  }
  const cleanNow = Number.isFinite(Number(nowMs)) && Number(nowMs) >= 0 ? Math.trunc(Number(nowMs)) : Date.now();
  const cleanRepo = normalizeBoardPath(repoRoot || process.cwd(), process.cwd());
  const cleanFile = normalizeBoardPath(filePath, cleanRepo);
  if (!cleanFile.startsWith(`${cleanRepo}/`) && cleanFile !== cleanRepo) {
    throw new Error("Contract file path escapes repository root");
  }
  const relFile = path.relative(cleanRepo, cleanFile) || path.basename(cleanFile);
  const cleanSession = typeof sessionId === "string" ? sessionId.trim().slice(0, 128) : "";

  const signatures = extractExportSignatures(content, relFile);
  const sigHash = hashSignatures(signatures);

  const db = await getAgentBoardDb(dbOpts);
  ensureContractSchema(db);

  const prev = db.get(
    "SELECT signature_hash, signatures_json FROM contract_snapshots WHERE repo_root = ? AND file_path = ?",
    [cleanRepo, relFile]
  );

  db.run(
    `INSERT INTO contract_snapshots (repo_root, file_path, signature_hash, signatures_json, session_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_root, file_path) DO UPDATE SET
       signature_hash = excluded.signature_hash,
       signatures_json = excluded.signatures_json,
       session_id = excluded.session_id,
       updated_at = excluded.updated_at`,
    [cleanRepo, relFile, sigHash, JSON.stringify(signatures), cleanSession, cleanNow]
  );

  if (!prev || prev.signature_hash === sigHash) {
    return { ok: true, changed: false, file: relFile, signatures, alertsCreated: 0 };
  }

  let prevList = [];
  try {
    prevList = JSON.parse(prev.signatures_json || "[]");
  } catch {
    prevList = [];
  }
  const { removed, added } = diffSignatures(prevList, signatures);
  const changedPreview = [...removed.map((s) => `-${s}`), ...added.map((s) => `+${s}`)].slice(0, 4).join("; ");
  const summary = redactSecretText(`[Contract Changed: ${relFile} updated ${changedPreview || "signatures"}]`).slice(0, 500);

  const peers = listPeerSessions(db, cleanRepo, cleanSession);
  const targets = peers.length > 0 ? peers : [""];
  const insertSql = `
    INSERT INTO contract_drift_alerts (repo_root, source_file, source_session_id, target_session_id, summary, created_at, acked)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `;
  for (const targetSession of targets) {
    db.run(insertSql, [cleanRepo, relFile, cleanSession, targetSession, summary, cleanNow]);
  }

  return {
    ok: true,
    changed: true,
    file: relFile,
    removed,
    added,
    summary,
    alertsCreated: targets.length,
  };
}

export async function consumeContractDriftAlerts(options = {}) {
  const {
    repoRoot,
    sessionId = "",
    limit = 10,
    acknowledge = true,
    ...dbOpts
  } = options && typeof options === "object" ? options : {};
  const cleanRepo = normalizeBoardPath(repoRoot || process.cwd(), process.cwd());
  const cleanSession = typeof sessionId === "string" ? sessionId.trim().slice(0, 128) : "";
  const parsedLimit = Math.floor(Number(limit));
  const cappedLimit = Math.max(1, Math.min(50, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 10));

  const db = await getAgentBoardDb(dbOpts);
  ensureContractSchema(db);

  const rows = cleanSession
    ? db.all(
        `SELECT id, source_file, source_session_id, target_session_id, summary, created_at
         FROM contract_drift_alerts
         WHERE repo_root = ? AND acked = 0
           AND (target_session_id = ? OR target_session_id = '')
           AND source_session_id != ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
        [cleanRepo, cleanSession, cleanSession, cappedLimit]
      )
    : db.all(
        `SELECT id, source_file, source_session_id, target_session_id, summary, created_at
         FROM contract_drift_alerts
         WHERE repo_root = ? AND acked = 0
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
        [cleanRepo, cappedLimit]
      );

  if (acknowledge && rows.length > 0) {
    for (const r of rows) {
      db.run("UPDATE contract_drift_alerts SET acked = 1 WHERE id = ?", [r.id]);
    }
  }

  return {
    ok: true,
    repoRoot: cleanRepo,
    alerts: rows.map((r) => ({
      id: r.id,
      sourceFile: r.source_file,
      sourceSessionId: r.source_session_id,
      targetSessionId: r.target_session_id,
      summary: r.summary,
      createdAt: r.created_at,
    })),
  };
}
