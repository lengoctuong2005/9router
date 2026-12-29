import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { listAgents } from "@/lib/agents/agentBoard";

const require = createRequire(import.meta.url);

function openPromptDatabase(dbPath) {
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj > 22 || (maj === 22 && min >= 5)) {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(dbPath);
  }
  const BetterSqlite3 = require("better-sqlite3");
  return new BetterSqlite3(dbPath);
}

const MAX_PROMPT_CHARS = 32768;
const RETENTION_DAYS = 180;
const RETENTION_MAX_ROWS = 50000;

let cachedDb = null;
let cachedDbPath = null;
let insertsSincePrune = 0;

const FAVORITE_NEGATED_META_RE =
  /\b(?:don['’]?t|do\s+not|dont|never|skip)\s+(?:save|record|remember|store)\b|(?:không|ko|k|đừng|chớ)(?:\s+cần)?\s+(?:lưu|ghi\s+nhớ|nhớ)\b/i;

const FAVORITE_QUESTION_RE = /(?:\?\s*$|\b(?:phải\s+không|đúng\s+không)\s*$)/i;

const FAVORITE_CONVERSATIONAL_GUARD_RE =
  /từ\s+(?:giờ|nay)\s+(?:mình|tôi|chúng\s+ta)\s+(?:bắt\s+đầu|sẽ\s+làm|chuyển\s+sang)/i;

const FAVORITE_INTENT_RE =
  /(?:tôi\s+thích|mình\s+thích|rất\s+thích|thích\s+nhất|cực\s+thích|toi\s+thich|minh\s+thich|rat\s+thich|thich\s+nhat|sở\s+thích|so\s+thich|tôi\s+ghét|mình\s+ghét|ghét\s+nhất|cực\s+ghét|chúa\s+ghét|rất\s+ghét|toi\s+ghet|minh\s+ghet|ghet\s+nhat|cuc\s+ghet|rat\s+ghet|không\s+thích|ko\s+thích|k\s+thích|chẳng\s+thích|khong\s+thich|dị\s+ứng\s+với|ngứa\s+mắt|ghi\s+nhớ|hãy\s+nhớ|nhớ\s+là|từ\s+giờ|từ\s+nay|luôn\s+dùng|mặc\s+định\s+dùng|luôn\s+chạy|luôn\s+kiểm\s+tra|bắt\s+buộc\s+dùng|ưu\s+tiên\s+dùng|luon\s+dung|uu\s+tien\s+dung|bat\s+buoc\s+dung|mac\s+dinh\s+dung|đừng\s+bao\s+giờ|cấm\s+tuyệt\s+đối|cấm\s+dùng|không\s+bao\s+giờ\s+dùng|tuyệt\s+đối\s+không|cam\s+dung|cam\s+tuyet\s+doi|dung\s+bao\s+gio|khong\s+bao\s+gio\s+dung|lưu\s+vào\s+favorite|lưu\s+vào\s+sở\s+thích|\bi\s+prefer\b|\bmy\s+preference\b|\bi\s+hate\b|\bi\s+dislike\b|\balways\s+remember\b|\bremember\s+that\s+i\b|\bfrom\s+now\s+on\b|\bsave\s+to\s+favorites?\b|\balways\s+use\b|\bnever\s+use\b|\bdo\s+not\s+use\b|\bdon['’]?t\s+use\b|\bstop\s+using\b)/i;

function hasFavoriteIntent(promptText) {
  if (!promptText || typeof promptText !== "string") return false;
  const stripped = promptText
    .replace(/<untrusted_content[\s\S]*?<\/untrusted_content\s*>/gi, " ")
    .replace(/<untrusted_content\b[^>]*>[\s\S]*/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .trim();
  if (!stripped || stripped.length > 4000) return false;
  const clauses = stripped
    .split(/[\r\n]+|(?<=[.!?;])\s+/)
    .map((c) => c.replace(/^\s*[-*]\s+/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (clauses.length === 0) return false;
  return clauses.some(
    (clause) =>
      !FAVORITE_NEGATED_META_RE.test(clause) &&
      !FAVORITE_QUESTION_RE.test(clause) &&
      !FAVORITE_CONVERSATIONAL_GUARD_RE.test(clause) &&
      FAVORITE_INTENT_RE.test(clause)
  );
}

function triggerAsyncFavoritesCapture(promptText, workspacePath) {
  if (process.env.VITEST || process.env.NODE_ENV === "test" || process.env.FAVORITES_AUTO_CAPTURE === "0") {
    return;
  }
  if (!hasFavoriteIntent(promptText)) return;
  const homeDir = os.homedir();
  const scriptPath = path.join(homeDir, ".gemini", "scripts", "favorites_manager.py");
  if (!fs.existsSync(scriptPath)) return;
  let targetDir = homeDir;
  if (workspacePath && typeof workspacePath === "string") {
    try {
      const homeReal = fs.realpathSync(homeDir);
      const wsReal = fs.realpathSync(workspacePath);
      if (
        fs.statSync(wsReal).isDirectory() &&
        (wsReal === homeReal || wsReal.startsWith(`${homeReal}${path.sep}`))
      ) {
        targetDir = wsReal;
      }
    } catch {
    }
  }
  try {
    const child = spawn(
      "python3",
      ["-I", scriptPath, "capture", "--project-dir", targetDir, "--json"],
      { detached: false, stdio: ["pipe", "ignore", "ignore"] }
    );
    child.on("error", () => {});
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(promptText);
    }
    child.unref();
  } catch {
  }
}

export function getPromptDbPath() {
  return process.env.NINEROUTER_PROMPT_DB_PATH || path.join(os.homedir(), ".9router", "prompt-history.sqlite");
}

export function getPromptSpoolPath() {
  return process.env.NINEROUTER_PROMPT_SPOOL_PATH || path.join(os.homedir(), ".9router", "prompt-spool.jsonl");
}

export function getPromptDisabledPath() {
  return process.env.NINEROUTER_PROMPT_DISABLED_PATH || path.join(os.homedir(), ".9router", "prompt-vault.disabled");
}

export function isVaultEnabled() {
  return !fs.existsSync(getPromptDisabledPath());
}

export function setVaultEnabled(enabled) {
  const disabledPath = getPromptDisabledPath();
  ensureParentDir(disabledPath);
  if (enabled) {
    try {
      fs.unlinkSync(disabledPath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  } else {
    fs.writeFileSync(disabledPath, `disabled:${Date.now()}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSafe(disabledPath, 0o600);
  }
  return getVaultStatus();
}

function chmodSafe(targetPath, mode) {
  try {
    if (fs.existsSync(targetPath)) {
      fs.chmodSync(targetPath, mode);
    }
  } catch {}
}

function ensureParentDir(filePath) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSafe(dir, 0o700);
}

function enforceDbPermissions(dbPath) {
  chmodSafe(dbPath, 0o600);
  chmodSafe(`${dbPath}-wal`, 0o600);
  chmodSafe(`${dbPath}-shm`, 0o600);
}

export function closePromptVaultDb() {
  if (cachedDb) {
    try {
      cachedDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {}
    try {
      cachedDb.close();
    } catch {}
    cachedDb = null;
    cachedDbPath = null;
  }
}

function getDb() {
  const dbPath = getPromptDbPath();
  if (cachedDb && cachedDbPath === dbPath) {
    return cachedDb;
  }
  closePromptVaultDb();
  ensureParentDir(dbPath);
  const db = openPromptDatabase(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA wal_autocheckpoint = 1000;

    CREATE TABLE IF NOT EXISTS prompt_sessions (
      session_id TEXT PRIMARY KEY,
      client TEXT NOT NULL,
      workspace_path TEXT NOT NULL DEFAULT '',
      workspace_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      first_prompt_at INTEGER NOT NULL,
      last_prompt_at INTEGER NOT NULL,
      prompt_count INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS prompt_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES prompt_sessions(session_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      client TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      prompt_text TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      char_len INTEGER NOT NULL,
      redacted INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      tags TEXT NOT NULL DEFAULT '[]'
    );

    CREATE INDEX IF NOT EXISTS idx_pe_session_seq ON prompt_entries(session_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pe_dedup ON prompt_entries(session_id, prompt_hash);

    CREATE VIRTUAL TABLE IF NOT EXISTS prompt_fts USING fts5(
      prompt_text,
      workspace_name
    );

    CREATE TRIGGER IF NOT EXISTS prompt_entries_ai AFTER INSERT ON prompt_entries BEGIN
      INSERT INTO prompt_fts(rowid, prompt_text, workspace_name)
      VALUES (
        new.id,
        new.prompt_text,
        COALESCE((SELECT workspace_name FROM prompt_sessions WHERE session_id = new.session_id), '')
      );
    END;

    CREATE TRIGGER IF NOT EXISTS prompt_entries_ad AFTER DELETE ON prompt_entries BEGIN
      DELETE FROM prompt_fts WHERE rowid = old.id;
    END;

    CREATE TRIGGER IF NOT EXISTS prompt_entries_au AFTER UPDATE ON prompt_entries BEGIN
      DELETE FROM prompt_fts WHERE rowid = old.id;
      INSERT INTO prompt_fts(rowid, prompt_text, workspace_name)
      VALUES (
        new.id,
        new.prompt_text,
        COALESCE((SELECT workspace_name FROM prompt_sessions WHERE session_id = new.session_id), '')
      );
    END;

    CREATE TABLE IF NOT EXISTS chronos_traces (
      trace_id TEXT PRIMARY KEY,
      session_id TEXT,
      turn_seq INTEGER,
      turn_entry_id INTEGER,
      turn_known INTEGER NOT NULL DEFAULT 0,
      client TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      is_retry INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ct_session_turn ON chronos_traces(session_id, turn_seq);
  `);
  const ensureColumns = (table, cols) => {
    const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, def] of cols) {
      if (!existing.has(name)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
      }
    }
  };
  ensureColumns("prompt_entries", [
    ["trace_id", "TEXT"],
    ["causal_parent_id", "TEXT"],
  ]);
  ensureColumns("chronos_traces", [
    ["causal_parent_id", "TEXT"],
  ]);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_pe_trace_id ON prompt_entries(trace_id);
    CREATE INDEX IF NOT EXISTS idx_pe_causal_parent ON prompt_entries(causal_parent_id);
    CREATE INDEX IF NOT EXISTS idx_ct_causal_parent ON chronos_traces(causal_parent_id);
  `);
  enforceDbPermissions(dbPath);
  cachedDb = db;
  cachedDbPath = dbPath;
  return db;
}

export function stripSystemNoise(text) {
  if (typeof text !== "string") return "";
  let cleaned = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, "")
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, "")
    .trim();
  if (cleaned.length > MAX_PROMPT_CHARS) {
    cleaned = cleaned.slice(0, MAX_PROMPT_CHARS);
  }
  return cleaned;
}

export function redactSecrets(text) {
  if (typeof text !== "string") return { text: "", redacted: false };
  const out = redactSecretText(text);
  return { text: out, redacted: out !== text };
}

function sanitizeFtsQuery(raw) {
  if (typeof raw !== "string") return "";
  const tokens = raw.match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" ");
}

function deriveTitle(promptText) {
  const single = String(promptText || "").replace(/\s+/g, " ").trim();
  return single.slice(0, 80);
}

export function pruneOldEntries({ maxAgeDays = RETENTION_DAYS, maxRows = RETENTION_MAX_ROWS, now = Date.now() } = {}) {
  const db = getDb();
  const cutoff = now - maxAgeDays * 86400 * 1000;
  const ageRes = db.prepare("DELETE FROM prompt_entries WHERE pinned = 0 AND created_at < ?").run(cutoff);
  let totalDeleted = Number(ageRes.changes || 0);

  const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM prompt_entries").get();
  const total = Number(countRow?.cnt || 0);
  if (total > maxRows) {
    const excess = total - maxRows;
    const capRes = db
      .prepare(
        `DELETE FROM prompt_entries WHERE id IN (
          SELECT id FROM prompt_entries WHERE pinned = 0 ORDER BY created_at ASC, id ASC LIMIT ?
        )`
      )
      .run(excess);
    totalDeleted += Number(capRes.changes || 0);
  }

  if (totalDeleted > 0) {
    db.exec(`
      UPDATE prompt_sessions
      SET prompt_count = (SELECT COUNT(*) FROM prompt_entries e WHERE e.session_id = prompt_sessions.session_id)
    `);
  }
  return { deleted: totalDeleted };
}

export function recordPrompt({ sessionId, client, workspacePath, model, promptText, createdAt, skipFavoritesCapture = false, traceId, trace_id, causalParentId, causal_parent_id } = {}) {
  if (!isVaultEnabled()) {
    return { skipped: true, reason: "disabled" };
  }
  const sid = typeof sessionId === "string" ? sessionId.trim().slice(0, 128) : "";
  if (!sid) {
    return { skipped: true, reason: "missing_session" };
  }

  const cleaned = stripSystemNoise(promptText);
  if (!cleaned) {
    return { skipped: true, reason: "empty" };
  }

  const { text: safeText, redacted } = redactSecrets(cleaned);
  const promptHash = crypto.createHash("sha256").update(safeText, "utf8").digest("hex");
  const normClient = typeof client === "string" && client.trim() ? client.trim().slice(0, 64) : "unknown";
  const normWorkspacePath = typeof workspacePath === "string" ? workspacePath.trim().slice(0, 512) : "";
  const workspaceName = normWorkspacePath ? path.basename(normWorkspacePath) : "";
  const normModel = typeof model === "string" ? model.trim().slice(0, 128) : "";
  const rawTraceId = traceId ?? trace_id;
  const normTraceId = typeof rawTraceId === "string" && rawTraceId.trim() ? rawTraceId.trim().slice(0, 128) : null;
  const rawParentId = causalParentId ?? causal_parent_id;
  const normCausalParentId = typeof rawParentId === "string" && rawParentId.trim() ? rawParentId.trim().slice(0, 128) : null;
  const ts = Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Math.trunc(Number(createdAt)) : Date.now();
  const title = deriveTitle(safeText);

  const db = getDb();
  const existingSession = db
    .prepare("SELECT session_id, title, workspace_path, workspace_name, first_prompt_at, last_prompt_at FROM prompt_sessions WHERE session_id = ?")
    .get(sid);

  if (!existingSession) {
    db.prepare(
      `INSERT INTO prompt_sessions (
        session_id, client, workspace_path, workspace_name, title, first_prompt_at, last_prompt_at, prompt_count, pinned
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`
    ).run(sid, normClient, normWorkspacePath, workspaceName, title, ts, ts);
  } else {
    const nextFirst = Math.min(Number(existingSession.first_prompt_at || ts), ts);
    const nextLast = Math.max(Number(existingSession.last_prompt_at || ts), ts);
    const nextTitle = existingSession.title ? existingSession.title : title;
    const nextWsPath = existingSession.workspace_path ? existingSession.workspace_path : normWorkspacePath;
    const nextWsName = existingSession.workspace_name ? existingSession.workspace_name : workspaceName;
    db.prepare(
      `UPDATE prompt_sessions
       SET first_prompt_at = ?, last_prompt_at = ?, title = ?, workspace_path = ?, workspace_name = ?
       WHERE session_id = ?`
    ).run(nextFirst, nextLast, nextTitle, nextWsPath, nextWsName, sid);
  }

  const seqRow = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM prompt_entries WHERE session_id = ?").get(sid);
  const seq = Number(seqRow?.next_seq || 1);

  const ins = db
    .prepare(
      `INSERT OR IGNORE INTO prompt_entries (
        session_id, seq, created_at, client, model, prompt_text, prompt_hash, char_len, redacted, trace_id, causal_parent_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(sid, seq, ts, normClient, normModel, safeText, promptHash, safeText.length, redacted ? 1 : 0, normTraceId, normCausalParentId);

  const inserted = Number(ins.changes || 0) > 0;
  let entryId = inserted ? Number(ins.lastInsertRowid || 0) : null;
  let entrySeq = inserted ? seq : null;
  if (inserted) {
    db.prepare(
      "UPDATE prompt_sessions SET prompt_count = (SELECT COUNT(*) FROM prompt_entries WHERE session_id = ?) WHERE session_id = ?"
    ).run(sid, sid);
    insertsSincePrune += 1;
    if (insertsSincePrune >= 50) {
      insertsSincePrune = 0;
      pruneOldEntries();
    }
    if (!redacted && !skipFavoritesCapture && normClient !== "claude") {
      triggerAsyncFavoritesCapture(safeText, normWorkspacePath);
    }
  } else {
    const existingEntry = db
      .prepare("SELECT id, seq FROM prompt_entries WHERE session_id = ? AND prompt_hash = ?")
      .get(sid, promptHash);
    if (existingEntry) {
      entryId = Number(existingEntry.id);
      entrySeq = Number(existingEntry.seq);
    }
  }

  enforceDbPermissions(getPromptDbPath());
  return {
    inserted,
    deduped: !inserted,
    id: entryId,
    seq: entrySeq,
    sessionId: sid,
    redacted,
  };
}

export function ingestSpool() {
  const spoolPath = getPromptSpoolPath();
  if (!fs.existsSync(spoolPath)) {
    return { processed: 0, inserted: 0, skipped: 0 };
  }
  const procPath = `${spoolPath}.proc.${process.pid}.${Date.now()}`;
  try {
    fs.renameSync(spoolPath, procPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { processed: 0, inserted: 0, skipped: 0 };
    }
    return { processed: 0, inserted: 0, skipped: 0 };
  }

  let processed = 0;
  let inserted = 0;
  let skipped = 0;
  try {
    const raw = fs.readFileSync(procPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      processed += 1;
      try {
        const obj = JSON.parse(trimmed);
        const res = recordPrompt({
          sessionId: obj.sessionId || obj.session_id,
          client: obj.client || obj.harness || "hook",
          workspacePath: obj.workspacePath || obj.workspace_path || obj.projectRoot || obj.cwd || "",
          model: obj.model || "",
          promptText: obj.promptText || obj.prompt_text || obj.prompt || "",
          createdAt: obj.createdAt || obj.created_at,
          traceId: obj.traceId || obj.trace_id,
          causalParentId: obj.causalParentId || obj.causal_parent_id,
        });
        if (res.inserted) inserted += 1;
        else skipped += 1;
      } catch {
        skipped += 1;
      }
    }
  } finally {
    try {
      fs.unlinkSync(procPath);
    } catch {}
  }
  return { processed, inserted, skipped };
}

function extractUserTextFromMessage(msg) {
  if (!msg || typeof msg !== "object") return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  const parts = [];
  for (const block of msg.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "tool_result") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text);
    } else if (block.type === "input_text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

export function capturePromptFromChat({ client, sessionId, model, body, workspacePath, traceId, causalParentId } = {}) {
  try {
    if (!isVaultEnabled()) return { skipped: true, reason: "disabled" };
    if (process.env.CHRONOS_ENABLED !== "1") return { skipped: true, reason: "chronos_disabled" };
    if (process.env.CHRONOS_CAPTURE_PROMPTS !== "1") return { skipped: true, reason: "capture_disabled" };
    const messages = Array.isArray(body?.messages) ? body.messages : (Array.isArray(body?.input) ? body.input : []);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg?.role !== "user") continue;
      const text = extractUserTextFromMessage(msg);
      if (!text.trim()) continue;
      return recordPrompt({
        sessionId: sessionId || body?.metadata?.user_id || "chat-default",
        client: client || "gateway",
        workspacePath: workspacePath || "",
        model: model || body?.model || "",
        promptText: text,
        traceId: traceId ?? body?.traceId ?? body?.trace_id,
        causalParentId: causalParentId ?? body?.causalParentId ?? body?.causal_parent_id,
      });
    }
    return { skipped: true, reason: "no_user_message" };
  } catch {
    return { skipped: true, reason: "error" };
  }
}

export function findExistingPromptTurn({ sessionId, body } = {}) {
  try {
    if (!isVaultEnabled()) return null;
    const sid = typeof sessionId === "string" ? sessionId.trim().slice(0, 128) : "";
    if (!sid) return null;
    const messages = Array.isArray(body?.messages)
      ? body.messages
      : (Array.isArray(body?.input) ? body.input : []);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg?.role !== "user") continue;
      const text = extractUserTextFromMessage(msg);
      if (!text.trim()) continue;
      const cleaned = stripSystemNoise(text);
      if (!cleaned) return null;
      const { text: safeText } = redactSecrets(cleaned);
      const promptHash = crypto.createHash("sha256").update(safeText, "utf8").digest("hex");
      const db = getDb();
      const row = db
        .prepare("SELECT id, seq FROM prompt_entries WHERE session_id = ? AND prompt_hash = ?")
        .get(sid, promptHash);
      if (!row) return null;
      return {
        sessionId: sid,
        id: Number(row.id),
        seq: Number(row.seq),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function recordChronosCorrelation({
  traceId,
  sessionId = null,
  turnSeq = null,
  turnEntryId = null,
  turnKnown = false,
  client = "",
  model = "",
  isRetry = false,
  causalParentId = null,
  causal_parent_id = null,
  createdAt,
} = {}) {
  if (process.env.CHRONOS_ENABLED !== "1") {
    return { skipped: true, reason: "chronos_disabled" };
  }
  const tid = typeof traceId === "string" ? traceId.trim().slice(0, 128) : "";
  if (!tid) {
    return { skipped: true, reason: "missing_trace" };
  }
  const sid = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim().slice(0, 128) : null;
  const normTurnSeq = Number.isInteger(turnSeq) && turnSeq > 0 ? turnSeq : null;
  const normTurnEntryId = Number.isInteger(turnEntryId) && turnEntryId > 0 ? turnEntryId : null;
  const normTurnKnown = Boolean(turnKnown && sid && normTurnSeq !== null);
  const normClient = typeof client === "string" ? client.trim().slice(0, 64) : "";
  const normModel = typeof model === "string" ? model.trim().slice(0, 128) : "";
  const rawParentId = causalParentId ?? causal_parent_id;
  const normCausalParentId = typeof rawParentId === "string" && rawParentId.trim() ? rawParentId.trim().slice(0, 128) : null;
  const ts = Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Math.trunc(Number(createdAt)) : Date.now();

  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO chronos_traces (
      trace_id, session_id, turn_seq, turn_entry_id, turn_known, client, model, is_retry, causal_parent_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(tid, sid, normTurnSeq, normTurnEntryId, normTurnKnown ? 1 : 0, normClient, normModel, isRetry ? 1 : 0, normCausalParentId, ts);

  enforceDbPermissions(getPromptDbPath());
  return {
    recorded: true,
    traceId: tid,
    sessionId: sid,
    turnSeq: normTurnSeq,
    turnEntryId: normTurnEntryId,
    turnKnown: normTurnKnown,
    causalParentId: normCausalParentId,
  };
}

export function getChronosTrace(traceId) {
  const tid = typeof traceId === "string" ? traceId.trim().slice(0, 128) : "";
  if (!tid) return null;
  const db = getDb();
  const row = db.prepare("SELECT * FROM chronos_traces WHERE trace_id = ?").get(tid);
  if (!row) return null;
  return {
    traceId: row.trace_id,
    sessionId: row.session_id || null,
    turnSeq: row.turn_seq !== null && row.turn_seq !== undefined ? Number(row.turn_seq) : null,
    turnEntryId: row.turn_entry_id !== null && row.turn_entry_id !== undefined ? Number(row.turn_entry_id) : null,
    turnKnown: Boolean(row.turn_known),
    client: row.client || "",
    model: row.model || "",
    isRetry: Boolean(row.is_retry),
    causalParentId: row.causal_parent_id || null,
    createdAt: Number(row.created_at),
  };
}

export function listChronosTracesForTurn({ sessionId, turnSeq } = {}) {
  const sid = typeof sessionId === "string" ? sessionId.trim().slice(0, 128) : "";
  if (!sid || !Number.isInteger(turnSeq) || turnSeq <= 0) return [];
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM chronos_traces WHERE session_id = ? AND turn_seq = ? ORDER BY created_at ASC, rowid ASC")
    .all(sid, turnSeq);
  return rows.map((row) => ({
    traceId: row.trace_id,
    sessionId: row.session_id || null,
    turnSeq: Number(row.turn_seq),
    turnEntryId: row.turn_entry_id !== null && row.turn_entry_id !== undefined ? Number(row.turn_entry_id) : null,
    turnKnown: Boolean(row.turn_known),
    client: row.client || "",
    model: row.model || "",
    isRetry: Boolean(row.is_retry),
    causalParentId: row.causal_parent_id || null,
    createdAt: Number(row.created_at),
  }));
}

async function getActiveSessionIdSet() {
  try {
    const agents = await listAgents({ includeDone: false, includeStale: false, markStaleFirst: false });
    const set = new Set();
    if (Array.isArray(agents)) {
      for (const a of agents) {
        const sid = a?.session_id || a?.sessionId;
        if (sid) set.add(sid);
      }
    }
    return set;
  } catch {
    return new Set();
  }
}

export async function listSessions({ q, client, workspace, activeOnly, limit = 100 } = {}) {
  ingestSpool();
  const db = getDb();
  const activeIds = await getActiveSessionIdSet();
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));

  const conditions = [];
  const params = [];

  const ftsQuery = sanitizeFtsQuery(q);
  if (ftsQuery) {
    conditions.push(
      `session_id IN (
        SELECT DISTINCT pe.session_id
        FROM prompt_fts
        JOIN prompt_entries pe ON pe.id = prompt_fts.rowid
        WHERE prompt_fts MATCH ?
      )`
    );
    params.push(ftsQuery);
  }
  if (typeof client === "string" && client.trim()) {
    conditions.push("client = ?");
    params.push(client.trim());
  }
  if (typeof workspace === "string" && workspace.trim()) {
    conditions.push("(workspace_name = ? OR workspace_path = ?)");
    params.push(workspace.trim(), workspace.trim());
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT * FROM prompt_sessions ${whereSql} ORDER BY pinned DESC, last_prompt_at DESC LIMIT ?`
    )
    .all(...params, safeLimit);

  const mapped = rows.map((r) => ({
    ...r,
    pinned: Boolean(r.pinned),
    isActive: activeIds.has(r.session_id),
  }));

  if (activeOnly) {
    return mapped.filter((s) => s.isActive);
  }
  return mapped;
}

export function getSessionEntries({ sessionId, q, pinnedOnly, limit = 500 } = {}) {
  ingestSpool();
  const db = getDb();
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!sid) return { session: null, entries: [] };

  const session = db.prepare("SELECT * FROM prompt_sessions WHERE session_id = ?").get(sid) || null;
  if (!session) return { session: null, entries: [] };

  const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 500));
  const conditions = ["pe.session_id = ?"];
  const params = [sid];

  if (pinnedOnly) {
    conditions.push("pe.pinned = 1");
  }

  const ftsQuery = sanitizeFtsQuery(q);
  let entries;
  if (ftsQuery) {
    entries = db
      .prepare(
        `SELECT pe.* FROM prompt_entries pe
         JOIN prompt_fts ON prompt_fts.rowid = pe.id
         WHERE ${conditions.join(" AND ")} AND prompt_fts MATCH ?
         ORDER BY pe.seq ASC, pe.id ASC
         LIMIT ?`
      )
      .all(...params, ftsQuery, safeLimit);
  } else {
    entries = db
      .prepare(
        `SELECT pe.* FROM prompt_entries pe
         WHERE ${conditions.join(" AND ")}
         ORDER BY pe.seq ASC, pe.id ASC
         LIMIT ?`
      )
      .all(...params, safeLimit);
  }

  return {
    session: { ...session, pinned: Boolean(session.pinned) },
    entries: entries.map((e) => ({
      ...e,
      redacted: Boolean(e.redacted),
      pinned: Boolean(e.pinned),
    })),
  };
}

export function setEntryPinned({ id, pinned }) {
  const db = getDb();
  const res = db.prepare("UPDATE prompt_entries SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, Number(id));
  return { ok: true, changes: Number(res.changes || 0) };
}

export function setSessionPinned({ sessionId, pinned }) {
  const db = getDb();
  const res = db
    .prepare("UPDATE prompt_sessions SET pinned = ? WHERE session_id = ?")
    .run(pinned ? 1 : 0, String(sessionId || ""));
  return { ok: true, changes: Number(res.changes || 0) };
}

export function renameSession({ sessionId, title }) {
  const db = getDb();
  const cleanTitle = String(title || "").trim().slice(0, 120);
  const res = db
    .prepare("UPDATE prompt_sessions SET title = ? WHERE session_id = ?")
    .run(cleanTitle, String(sessionId || ""));
  return { ok: true, changes: Number(res.changes || 0), title: cleanTitle };
}

export function deleteEntry({ id }) {
  const db = getDb();
  const row = db.prepare("SELECT session_id FROM prompt_entries WHERE id = ?").get(Number(id));
  const res = db.prepare("DELETE FROM prompt_entries WHERE id = ?").run(Number(id));
  if (row?.session_id) {
    db.prepare(
      "UPDATE prompt_sessions SET prompt_count = (SELECT COUNT(*) FROM prompt_entries WHERE session_id = ?) WHERE session_id = ?"
    ).run(row.session_id, row.session_id);
  }
  return { ok: true, changes: Number(res.changes || 0) };
}

export function deleteSession({ sessionId }) {
  const db = getDb();
  const res = db.prepare("DELETE FROM prompt_sessions WHERE session_id = ?").run(String(sessionId || ""));
  return { ok: true, changes: Number(res.changes || 0) };
}

export function exportSessionMarkdown({ sessionId }) {
  const { session, entries } = getSessionEntries({ sessionId, limit: 2000 });
  if (!session) return null;
  const header = `# ${session.title || session.session_id}\n\n- Session: \`${session.session_id}\`\n- Client: \`${session.client}\`\n- Workspace: \`${session.workspace_path || session.workspace_name || "-"}\`\n- Prompts: ${entries.length}\n`;
  const body = entries
    .map((e) => `\n## #${e.seq} (${new Date(e.created_at).toISOString()})${e.model ? ` [${e.model}]` : ""}\n\n${e.prompt_text}\n`)
    .join("");
  return `${header}${body}`;
}

export function getVaultStatus() {
  const dbPath = getPromptDbPath();
  const spoolPath = getPromptSpoolPath();
  const enabled = isVaultEnabled();
  let sessionCount = 0;
  let entryCount = 0;
  let dbSizeBytes = 0;
  let spoolSizeBytes = 0;

  try {
    if (fs.existsSync(dbPath)) {
      dbSizeBytes = fs.statSync(dbPath).size;
      const db = getDb();
      sessionCount = Number(db.prepare("SELECT COUNT(*) AS c FROM prompt_sessions").get()?.c || 0);
      entryCount = Number(db.prepare("SELECT COUNT(*) AS c FROM prompt_entries").get()?.c || 0);
    }
  } catch {}

  try {
    if (fs.existsSync(spoolPath)) {
      spoolSizeBytes = fs.statSync(spoolPath).size;
    }
  } catch {}

  return {
    enabled,
    dbPath,
    spoolPath,
    sessionCount,
    entryCount,
    dbSizeBytes,
    spoolSizeBytes,
  };
}

function collectJsonlFiles(rootDir) {
  const files = [];
  if (!rootDir || !fs.existsSync(rootDir)) return files;
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(rootDir, ent.name);
      if (ent.isDirectory()) {
        const sub = fs.readdirSync(full, { withFileTypes: true });
        for (const s of sub) {
          if (s.isFile() && s.name.endsWith(".jsonl")) {
            files.push(path.join(full, s.name));
          }
        }
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  } catch {}
  return files;
}

export function importLegacyHistory({ claudeDir, hermesDbPath } = {}) {
  const targetClaudeDir = claudeDir || path.join(os.homedir(), ".claude", "projects");
  const targetHermesDb = hermesDbPath || path.join(os.homedir(), ".hermes", "state.db");
  const seenSessions = new Set();
  let importedEntries = 0;
  let skipped = 0;

  for (const filePath of collectJsonlFiles(targetClaudeDir)) {
    let raw = "";
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const fallbackSid = path.basename(filePath, ".jsonl");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        skipped += 1;
        continue;
      }
      if (obj?.type !== "user" || obj?.isMeta) {
        continue;
      }
      const msg = obj.message || obj;
      const text = extractUserTextFromMessage(msg);
      if (!text.trim()) {
        skipped += 1;
        continue;
      }
      const sid = obj.sessionId || obj.session_id || fallbackSid;
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : Date.now();
      const res = recordPrompt({
        sessionId: sid,
        client: "claude",
        workspacePath: obj.cwd || "",
        model: msg?.model || "",
        promptText: text,
        createdAt: Number.isFinite(ts) ? ts : Date.now(),
        skipFavoritesCapture: true,
      });
      if (res.inserted) {
        importedEntries += 1;
        seenSessions.add(sid);
      } else {
        skipped += 1;
      }
    }
  }

  if (targetHermesDb && fs.existsSync(targetHermesDb)) {
    let hdb = null;
    try {
      const { DatabaseSync } = require("node:sqlite");
      hdb = new DatabaseSync(targetHermesDb, { readOnly: true });
      const tables = hdb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      if (tables.includes("messages")) {
        const cols = hdb.prepare("PRAGMA table_info(messages)").all().map((c) => c.name);
        const roleCol = cols.includes("role") ? "role" : null;
        const contentCol = cols.includes("content") ? "content" : cols.includes("text") ? "text" : null;
        const sidCol = cols.includes("session_id") ? "session_id" : cols.includes("conversation_id") ? "conversation_id" : null;
        const tsCol = cols.includes("created_at") ? "created_at" : cols.includes("timestamp") ? "timestamp" : null;
        if (roleCol && contentCol) {
          const rows = hdb
            .prepare(`SELECT * FROM messages WHERE ${roleCol} = 'user'`)
            .all();
          for (const r of rows) {
            const sid = (sidCol && r[sidCol]) ? String(r[sidCol]) : "hermes-legacy";
            const rawTs = tsCol && r[tsCol] ? Number(r[tsCol]) : Date.now();
            const res = recordPrompt({
              sessionId: sid,
              client: "hermes",
              workspacePath: "",
              model: "",
              promptText: String(r[contentCol] || ""),
              createdAt: Number.isFinite(rawTs) ? rawTs : Date.now(),
              skipFavoritesCapture: true,
            });
            if (res.inserted) {
              importedEntries += 1;
              seenSessions.add(sid);
            } else {
              skipped += 1;
            }
          }
        }
      }
    } catch {
    } finally {
      try {
        hdb?.close();
      } catch {}
    }
  }

  return {
    importedSessions: seenSessions.size,
    importedEntries,
    skipped,
  };
}
