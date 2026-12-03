import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { stripNullBytes } from "@/lib/db/helpers/nullBytes.js";
import { redactSecrets } from "@/lib/knowledge/knowledgeBroker.js";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths.js";
import { resolveGitContext } from "@/lib/agents/gitContext.js";
import {
  DEFAULT_IGNORE_PATTERNS,
  DEFAULT_PRESET_NAME,
  PRESETS,
  resolveSettings,
} from "@/lib/agents/presets.js";
import { classifyShellCommand } from "@/lib/agents/shellGuard.js";
import { checkScopeFence, normalizeAllowedDirs } from "@/lib/agents/scopeFence.js";
import { getSessionTaint } from "@/lib/security/taintGuard.js";
import { parseModel } from "open-sse/services/model.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { redactSecretsInValue } from "open-sse/utils/secretRedactor.js";

const require = createRequire(import.meta.url);

let minimatchFn = null;
try {
  const mm = require("minimatch");
  minimatchFn = typeof mm === "function" ? mm : typeof mm?.minimatch === "function" ? mm.minimatch : null;
} catch {}

const VALID_HARNESSES = new Set([
  "claude",
  "claude-3p",
  "gemini",
  "antigravity",
  "hermes",
  "opencode",
  "codex",
  "other",
]);

const VALID_AGENT_STATUSES = new Set(["active", "idle", "waiting", "done", "completed", "orphaned", "stale"]);
const VALID_CLAIM_KINDS = new Set(["planned", "editing", "pending_handoff", "done", "released"]);
const VALID_CLAIM_SCOPES = new Set(["file", "glob", "repo-lock"]);
const VALID_CLAIM_MODES = new Set(["exclusive", "shared-write", "read-pin"]);
const VALID_EVENT_OPS = new Set(["edit", "write", "create", "delete", "move", "bash_rm"]);
const VALID_EVENT_ORIGINS = new Set(["agent_direct", "tool_generated"]);
const VALID_POLICIES = new Set(["off", "advisory", "warn", "block"]);
const DELETE_OPS = new Set(["delete", "move", "bash_rm"]);
const TOOL_GENERATED_RE = /\b(prettier|eslint\s+--fix|black|ruff\s+format|gofmt|npm\s+run\s+(?:build|gen))\b/i;

const DEFAULT_SETTINGS = Object.freeze({
  ...PRESETS[DEFAULT_PRESET_NAME],
});

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agents (
  session_id TEXT PRIMARY KEY,
  harness TEXT NOT NULL DEFAULT 'other',
  model TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  project_root TEXT NOT NULL DEFAULT '',
  repo_root TEXT NOT NULL DEFAULT '',
  worktree_root TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  task TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  started_at INTEGER NOT NULL,
  last_heartbeat INTEGER NOT NULL,
  pid INTEGER,
  parent_session_id TEXT,
  orphaned_at INTEGER,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  context_limit INTEGER NOT NULL DEFAULT 0,
  context_pct REAL NOT NULL DEFAULT 0,
  spend_usd REAL NOT NULL DEFAULT 0,
  cache_hit_pct REAL NOT NULL DEFAULT 0,
  allowed_dirs_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS file_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES agents(session_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'planned',
  intent TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'file',
  mode TEXT NOT NULL DEFAULT 'exclusive',
  base_hash TEXT,
  advisory INTEGER NOT NULL DEFAULT 0,
  repo_root TEXT NOT NULL DEFAULT '',
  worktree_root TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  trace_id TEXT,
  turn_seq INTEGER,
  causal_parent_id TEXT
);

CREATE TABLE IF NOT EXISTS file_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES agents(session_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  op TEXT NOT NULL,
  tool TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'agent_direct',
  event_type TEXT NOT NULL DEFAULT 'file_op',
  worktree_root TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL,
  sha_before TEXT,
  sha_after TEXT,
  lines_changed INTEGER NOT NULL DEFAULT 0,
  turn_seq INTEGER,
  trace_id TEXT,
  causal_parent_id TEXT
);

CREATE TABLE IF NOT EXISTS board_settings (
  project_root TEXT PRIMARY KEY,
  preset TEXT NOT NULL DEFAULT 'parallel-dev',
  conflict_policy TEXT NOT NULL DEFAULT 'warn',
  lease_minutes INTEGER NOT NULL DEFAULT 30,
  stale_minutes INTEGER NOT NULL DEFAULT 10,
  protect_deletes INTEGER NOT NULL DEFAULT 1,
  recent_edit_minutes INTEGER NOT NULL DEFAULT 5,
  pid_orphan_grace_seconds INTEGER NOT NULL DEFAULT 15,
  allow_stale_takeover INTEGER NOT NULL DEFAULT 1,
  scope_creep_threshold_percent INTEGER NOT NULL DEFAULT 30,
  ignore_patterns_json TEXT NOT NULL DEFAULT '["node_modules/**","dist/**","build/**",".next/**","*.lock","package-lock.json"]',
  shadow_backup_retention_hours INTEGER NOT NULL DEFAULT 24,
  failsafe_on_timeout TEXT NOT NULL DEFAULT 'fail-open',
  write_local_markdown INTEGER NOT NULL DEFAULT 0,
  auto_open_on_conflict INTEGER NOT NULL DEFAULT 0,
  require_human_approval INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  session_id TEXT,
  project_root TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  ts INTEGER NOT NULL,
  trace_id TEXT,
  turn_seq INTEGER,
  causal_parent_id TEXT
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  project_root TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'brainstorm',
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL DEFAULT 'human',
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  decision TEXT,
  decision_threshold REAL NOT NULL DEFAULT 0.5
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  last_read_id INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, member_id)
);

CREATE TABLE IF NOT EXISTS room_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note',
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '[]',
  ts INTEGER NOT NULL,
  vote TEXT,
  injection_blocked INTEGER NOT NULL DEFAULT 0,
  injection_findings_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS chronos_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,
  verified_result TEXT NOT NULL,
  rewind_observed INTEGER NOT NULL DEFAULT 0,
  task_context TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL,
  trace_id TEXT,
  turn_seq INTEGER,
  causal_parent_id TEXT
);

CREATE TABLE IF NOT EXISTS build_locks (
  lock_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  pid INTEGER,
  command TEXT NOT NULL DEFAULT '',
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS port_leases (
  port INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  pid INTEGER,
  purpose TEXT NOT NULL DEFAULT '',
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS merge_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  worktree_root TEXT NOT NULL,
  branch TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  summary TEXT NOT NULL DEFAULT '',
  conflict_files_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warn',
  session_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_agents_project_status ON agents(project_root, status);
CREATE INDEX IF NOT EXISTS idx_file_claims_session_kind ON file_claims(session_id, kind);
CREATE INDEX IF NOT EXISTS idx_file_claims_path_kind ON file_claims(path, kind, expires_at);
CREATE INDEX IF NOT EXISTS idx_file_events_session_ts ON file_events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_file_events_path_ts ON file_events(path, ts);
CREATE INDEX IF NOT EXISTS idx_rooms_project_status ON rooms(project_root, status);
CREATE INDEX IF NOT EXISTS idx_room_messages_room_id ON room_messages(room_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_events_ts ON audit_events(ts DESC);
CREATE INDEX IF NOT EXISTS idx_chronos_feedback_session_ts ON chronos_feedback(session_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_merge_queue_status ON merge_queue(status, id ASC);
CREATE INDEX IF NOT EXISTS idx_remote_alerts_status ON remote_alerts(status, id DESC);
`;

const MIGRATION_COLUMNS = {
  agents: [
    ["repo_root", "TEXT NOT NULL DEFAULT ''"],
    ["worktree_root", "TEXT NOT NULL DEFAULT ''"],
    ["branch", "TEXT NOT NULL DEFAULT ''"],
    ["orphaned_at", "INTEGER"],
    ["context_tokens", "INTEGER NOT NULL DEFAULT 0"],
    ["context_limit", "INTEGER NOT NULL DEFAULT 0"],
    ["context_pct", "REAL NOT NULL DEFAULT 0"],
    ["spend_usd", "REAL NOT NULL DEFAULT 0"],
    ["cache_hit_pct", "REAL NOT NULL DEFAULT 0"],
    ["allowed_dirs_json", "TEXT NOT NULL DEFAULT '[]'"],
  ],
  file_claims: [
    ["scope", "TEXT NOT NULL DEFAULT 'file'"],
    ["mode", "TEXT NOT NULL DEFAULT 'exclusive'"],
    ["base_hash", "TEXT"],
    ["advisory", "INTEGER NOT NULL DEFAULT 0"],
    ["repo_root", "TEXT NOT NULL DEFAULT ''"],
    ["worktree_root", "TEXT NOT NULL DEFAULT ''"],
    ["branch", "TEXT NOT NULL DEFAULT ''"],
    ["trace_id", "TEXT"],
    ["turn_seq", "INTEGER"],
    ["causal_parent_id", "TEXT"],
  ],
  file_events: [
    ["origin", "TEXT NOT NULL DEFAULT 'agent_direct'"],
    ["event_type", "TEXT NOT NULL DEFAULT 'file_op'"],
    ["worktree_root", "TEXT NOT NULL DEFAULT ''"],
    ["turn_seq", "INTEGER"],
    ["trace_id", "TEXT"],
    ["causal_parent_id", "TEXT"],
  ],
  audit_events: [
    ["trace_id", "TEXT"],
    ["turn_seq", "INTEGER"],
    ["causal_parent_id", "TEXT"],
  ],
  board_settings: [
    ["preset", "TEXT NOT NULL DEFAULT 'parallel-dev'"],
    ["pid_orphan_grace_seconds", "INTEGER NOT NULL DEFAULT 15"],
    ["allow_stale_takeover", "INTEGER NOT NULL DEFAULT 1"],
    ["scope_creep_threshold_percent", "INTEGER NOT NULL DEFAULT 30"],
    ["ignore_patterns_json", `TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_IGNORE_PATTERNS)}'`],
    ["shadow_backup_retention_hours", "INTEGER NOT NULL DEFAULT 24"],
    ["failsafe_on_timeout", "TEXT NOT NULL DEFAULT 'fail-open'"],
    ["write_local_markdown", "INTEGER NOT NULL DEFAULT 0"],
    ["auto_open_on_conflict", "INTEGER NOT NULL DEFAULT 0"],
    ["require_human_approval", "INTEGER NOT NULL DEFAULT 0"],
  ],
  chronos_feedback: [
    ["task_context", "TEXT NOT NULL DEFAULT ''"],
    ["trace_id", "TEXT"],
    ["turn_seq", "INTEGER"],
    ["causal_parent_id", "TEXT"],
  ],
};

if (!global._agentBoardDbs) global._agentBoardDbs = new Map();
const dbCache = global._agentBoardDbs;

function createError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function clampText(value, maxLen) {
  const cleaned = redactSecrets(String(value ?? "")).replace(/\0/g, "").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen);
}

function clampInt(raw, min, max, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function computeFileHash(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

function globToRegex(pattern) {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 3;
      } else {
        regex += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchGlobPattern(pattern, targetPath, baseDir = "") {
  if (!pattern || !targetPath) return false;
  const normPattern = String(pattern).replace(/\\/g, "/");
  const normTarget = String(targetPath).replace(/\\/g, "/");
  const normBase = baseDir ? String(baseDir).replace(/\\/g, "/").replace(/\/+$/, "") : "";
  const relTarget =
    normBase && normTarget.startsWith(`${normBase}/`) ? normTarget.slice(normBase.length + 1) : normTarget;
  const baseName = path.posix.basename(normTarget);

  const candidates = [normTarget, relTarget];
  if (!normPattern.includes("/")) {
    candidates.push(baseName);
  }

  if (minimatchFn) {
    return candidates.some((c) => minimatchFn(c, normPattern, { dot: true }));
  }
  const re = globToRegex(normPattern);
  return candidates.some((c) => re.test(c));
}

function isIgnoredPath(filePath, ignorePatterns, baseDir = "") {
  if (!Array.isArray(ignorePatterns) || ignorePatterns.length === 0) return false;
  return ignorePatterns.some((pat) => matchGlobPattern(pat, filePath, baseDir));
}

export function checkPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function resolveBoardDbPath(options = {}) {
  const env = options.env || process.env;
  if (options.dbPath && typeof options.dbPath === "string") {
    return path.resolve(options.dbPath);
  }
  if (env.AGENT_BOARD_DB && String(env.AGENT_BOARD_DB).trim()) {
    return path.resolve(String(env.AGENT_BOARD_DB).trim());
  }
  const { routerDataDir } = resolveHarnessPaths(env);
  return path.join(routerDataDir || path.join(os.homedir(), ".9router"), "agent-board.db");
}

export function normalizeBoardPath(rawPath, baseDir = null) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw createError("Path must be a non-empty string", 400);
  }
  if (rawPath.includes("\0")) {
    throw createError("Path must not contain NUL bytes", 400);
  }
  const trimmed = rawPath.trim();
  const resolved = baseDir ? path.resolve(String(baseDir), trimmed) : path.resolve(trimmed);
  if (!path.isAbsolute(resolved)) {
    throw createError("Path must resolve to an absolute path", 400);
  }

  try {
    if (fs.existsSync(resolved)) {
      return fs.realpathSync(resolved);
    }
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw createError(`Symlink loop detected for path: ${resolved}`, 400);
    }
  }

  const tail = [];
  let cursor = resolved;
  while (cursor !== path.dirname(cursor)) {
    if (fs.existsSync(cursor)) {
      try {
        const realBase = fs.realpathSync(cursor);
        return tail.length > 0 ? path.join(realBase, ...tail.reverse()) : realBase;
      } catch (err) {
        if (err?.code === "ELOOP") {
          throw createError(`Symlink loop detected for path: ${resolved}`, 400);
        }
        return resolved;
      }
    }
    tail.push(path.basename(cursor));
    cursor = path.dirname(cursor);
  }

  try {
    const realRoot = fs.realpathSync(cursor);
    return tail.length > 0 ? path.join(realRoot, ...tail.reverse()) : realRoot;
  } catch {
    return resolved;
  }
}

function normalizeClaimPath(rawPath, scope, baseDir = null) {
  if (scope === "repo-lock") {
    if (typeof rawPath === "string" && rawPath.trim()) {
      return normalizeBoardPath(rawPath, baseDir);
    }
    return baseDir ? normalizeBoardPath(baseDir) : "*";
  }
  if (scope === "glob") {
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
      throw createError("Glob pattern must be a non-empty string without NUL bytes", 400);
    }
    const trimmed = rawPath.trim();
    if (path.isAbsolute(trimmed)) return trimmed.replace(/\\/g, "/");
    return baseDir ? path.posix.join(String(baseDir).replace(/\\/g, "/"), trimmed.replace(/\\/g, "/")) : trimmed.replace(/\\/g, "/");
  }
  return normalizeBoardPath(rawPath, baseDir);
}

function withNullByteSafeParams(adapter) {
  const clean = (params) => (Array.isArray(params) ? params.map(stripNullBytes) : params);
  return {
    ...adapter,
    run: (sql, params = []) => adapter.run(sql, clean(params)),
    get: (sql, params = []) => adapter.get(sql, clean(params)),
    all: (sql, params = []) => adapter.all(sql, clean(params)),
  };
}

function applyMigrations(adapter) {
  for (const [table, columns] of Object.entries(MIGRATION_COLUMNS)) {
    const existing = adapter.all(`PRAGMA table_info(${table})`);
    const existingNames = new Set(existing.map((col) => col.name));
    for (const [colName, colDef] of columns) {
      if (!existingNames.has(colName)) {
        adapter.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`);
      }
    }
  }
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_agents_worktree_status ON agents(worktree_root, status)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_file_claims_worktree ON file_claims(worktree_root, kind, expires_at)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_file_events_session_trace ON file_events(session_id, trace_id)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_file_events_causal_parent ON file_events(causal_parent_id)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_audit_events_session_trace ON audit_events(session_id, trace_id)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_audit_events_causal_parent ON audit_events(causal_parent_id)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_file_claims_session_trace ON file_claims(session_id, trace_id)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_file_claims_causal_parent ON file_claims(causal_parent_id)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_chronos_feedback_session_trace ON chronos_feedback(session_id, trace_id)");
  adapter.exec("CREATE INDEX IF NOT EXISTS idx_chronos_feedback_causal_parent ON chronos_feedback(causal_parent_id)");
}

async function openBoardAdapter(dbPath) {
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

  adapter = withNullByteSafeParams(adapter);
  adapter.exec(SCHEMA_SQL);
  applyMigrations(adapter);

  if (fs.existsSync(dbPath)) {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {}
  }

  return adapter;
}

export async function getAgentBoardDb(options = {}) {
  const dbPath = resolveBoardDbPath(options);
  const existing = dbCache.get(dbPath);
  if (existing) return existing;

  const promise = openBoardAdapter(dbPath).catch((err) => {
    dbCache.delete(dbPath);
    throw err;
  });
  dbCache.set(dbPath, promise);
  return promise;
}

export async function closeAgentBoardDb(options = {}) {
  const dbPath = typeof options === "string" ? path.resolve(options) : resolveBoardDbPath(options);
  const entry = dbCache.get(dbPath);
  if (!entry) return;
  dbCache.delete(dbPath);
  try {
    const adapter = await entry;
    if (typeof adapter?.close === "function") adapter.close();
  } catch {}
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw createError("sessionId is required", 400);
  }
  if (sessionId.includes("\0")) {
    throw createError("sessionId must not contain NUL bytes", 400);
  }
  const trimmed = sessionId.trim();
  if (trimmed.length > 128) {
    throw createError("sessionId exceeds 128 characters", 400);
  }
  return trimmed;
}

function normalizeOptionalRoot(rawRoot, fallback = "") {
  if (typeof rawRoot === "string" && rawRoot.trim()) {
    return normalizeBoardPath(rawRoot.trim());
  }
  return fallback;
}

function resolveAgentGitFields(input, fallbackCwd = "") {
  const explicitRepo = normalizeOptionalRoot(input.repoRoot ?? input.repo_root, "");
  const explicitWorktree = normalizeOptionalRoot(input.worktreeRoot ?? input.worktree_root, "");
  const explicitBranch = typeof (input.branch) === "string" ? input.branch.trim() : "";

  if (explicitRepo || explicitWorktree || explicitBranch) {
    return {
      repo_root: explicitRepo || explicitWorktree,
      worktree_root: explicitWorktree,
      branch: explicitBranch,
    };
  }

  const targetDir = fallbackCwd || "";
  if (!targetDir) {
    return { repo_root: "", worktree_root: "", branch: "" };
  }
  const ctx = resolveGitContext(targetDir);
  if (!ctx) {
    return { repo_root: "", worktree_root: "", branch: "" };
  }
  return ctx;
}

function extractOptionalCausalFields(input = {}) {
  const rawTraceId = input.traceId ?? input.trace_id;
  const traceId = typeof rawTraceId === "string" && rawTraceId.trim() ? clampText(rawTraceId, 128) : null;
  const rawTurnSeq = input.turnSeq ?? input.turn_seq;
  const parsedTurn = typeof rawTurnSeq === "number" ? rawTurnSeq : (typeof rawTurnSeq === "string" && rawTurnSeq.trim() !== "" ? Number(rawTurnSeq) : NaN);
  const turnSeq = Number.isInteger(parsedTurn) && parsedTurn >= 0 ? parsedTurn : null;
  const rawParentId = input.causalParentId ?? input.causal_parent_id;
  const causalParentId = typeof rawParentId === "string" && rawParentId.trim() ? clampText(rawParentId, 128) : null;
  return { traceId, turnSeq, causalParentId };
}

export async function recordAudit(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const action = clampText(input.action || "unknown", 64);
  const actor = clampText(input.actor || "system", 128);
  const sessionId = input.sessionId ? validateSessionId(input.sessionId) : null;
  const projectRoot = normalizeOptionalRoot(input.projectRoot, "");
  const ts = Number.isFinite(input.ts ?? options.now) ? (input.ts ?? options.now) : Date.now();
  const detailsJson = JSON.stringify(redactSecretsInValue(input.details ?? {}));
  const { traceId, turnSeq, causalParentId } = extractOptionalCausalFields(input);

  const res = db.run(
    `INSERT INTO audit_events (action, actor, session_id, project_root, details_json, ts, trace_id, turn_seq, causal_parent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [action, actor, sessionId, projectRoot, detailsJson, ts, traceId, turnSeq, causalParentId]
  );
  return db.get("SELECT * FROM audit_events WHERE id = ?", [res.lastInsertRowid]);
}

export async function listAudit(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const conditions = [];
  const args = [];
  if (params.action) {
    conditions.push("action = ?");
    args.push(String(params.action).trim());
  }
  if (params.sessionId) {
    conditions.push("session_id = ?");
    args.push(validateSessionId(params.sessionId));
  }
  if (params.projectRoot) {
    conditions.push("project_root = ?");
    args.push(normalizeBoardPath(params.projectRoot));
  }
  if (Number.isFinite(params.since)) {
    conditions.push("ts >= ?");
    args.push(params.since);
  }
  const limit = clampInt(params.limit, 1, 1000, 200);
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  args.push(limit);

  return db.all(
    `SELECT * FROM audit_events ${whereSql} ORDER BY ts DESC, id DESC LIMIT ?`,
    args
  );
}

export async function exportAudit(params = {}, options = {}) {
  const events = await listAudit({ ...params, limit: params.limit ?? 1000 }, options);
  return {
    exportedAt: Number.isFinite(options.now) ? options.now : Date.now(),
    count: events.length,
    events: events.map((e) => ({
      ...e,
      details: (() => {
        try {
          return JSON.parse(e.details_json || "{}");
        } catch {
          return {};
        }
      })(),
    })),
  };
}

export async function getSettings(projectRoot, options = {}) {
  const db = await getAgentBoardDb(options);
  const normRoot = normalizeOptionalRoot(projectRoot, "");
  const row = db.get("SELECT * FROM board_settings WHERE project_root = ?", [normRoot]);
  if (!row) {
    return { project_root: normRoot, ...DEFAULT_SETTINGS };
  }
  const resolved = resolveSettings({
    preset: row.preset || DEFAULT_PRESET_NAME,
    conflict_policy: row.conflict_policy,
    lease_minutes: row.lease_minutes,
    stale_minutes: row.stale_minutes,
    protect_deletes: Boolean(row.protect_deletes),
    recent_edit_minutes: row.recent_edit_minutes,
    pid_orphan_grace_seconds: row.pid_orphan_grace_seconds,
    allow_stale_takeover: Boolean(row.allow_stale_takeover),
    scope_creep_threshold_percent: row.scope_creep_threshold_percent,
    ignore_patterns: row.ignore_patterns_json,
    shadow_backup_retention_hours: row.shadow_backup_retention_hours,
    failsafe_on_timeout: row.failsafe_on_timeout,
    write_local_markdown: Boolean(row.write_local_markdown),
    auto_open_on_conflict: Boolean(row.auto_open_on_conflict),
    require_human_approval: Boolean(row.require_human_approval),
  });
  return {
    project_root: row.project_root,
    ...resolved,
    updated_at: Number(row.updated_at || 0),
  };
}

export async function setSettings(projectRoot, patch = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const normRoot = normalizeOptionalRoot(projectRoot, "");
  const current = await getSettings(normRoot, options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  const nextInput = patch.preset && patch.preset !== current.preset
    ? { ...patch }
    : { preset: current.preset, overrides: current, ...patch };
  const resolved = resolveSettings(nextInput, { strict: true });

  if (!VALID_POLICIES.has(resolved.conflict_policy)) {
    throw createError(`Invalid conflict_policy: ${resolved.conflict_policy}`, 400);
  }

  db.run(
    `INSERT INTO board_settings (
      project_root, preset, conflict_policy, lease_minutes, stale_minutes, protect_deletes,
      recent_edit_minutes, pid_orphan_grace_seconds, allow_stale_takeover,
      scope_creep_threshold_percent, ignore_patterns_json, shadow_backup_retention_hours,
      failsafe_on_timeout, write_local_markdown, auto_open_on_conflict,
      require_human_approval, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_root) DO UPDATE SET
      preset = excluded.preset,
      conflict_policy = excluded.conflict_policy,
      lease_minutes = excluded.lease_minutes,
      stale_minutes = excluded.stale_minutes,
      protect_deletes = excluded.protect_deletes,
      recent_edit_minutes = excluded.recent_edit_minutes,
      pid_orphan_grace_seconds = excluded.pid_orphan_grace_seconds,
      allow_stale_takeover = excluded.allow_stale_takeover,
      scope_creep_threshold_percent = excluded.scope_creep_threshold_percent,
      ignore_patterns_json = excluded.ignore_patterns_json,
      shadow_backup_retention_hours = excluded.shadow_backup_retention_hours,
      failsafe_on_timeout = excluded.failsafe_on_timeout,
      write_local_markdown = excluded.write_local_markdown,
      auto_open_on_conflict = excluded.auto_open_on_conflict,
      require_human_approval = excluded.require_human_approval,
      updated_at = excluded.updated_at`,
    [
      normRoot,
      resolved.preset,
      resolved.conflict_policy,
      resolved.lease_minutes,
      resolved.stale_minutes,
      resolved.protect_deletes ? 1 : 0,
      resolved.recent_edit_minutes,
      resolved.pid_orphan_grace_seconds,
      resolved.allow_stale_takeover ? 1 : 0,
      resolved.scope_creep_threshold_percent,
      JSON.stringify(resolved.ignore_patterns),
      resolved.shadow_backup_retention_hours,
      resolved.failsafe_on_timeout,
      resolved.write_local_markdown ? 1 : 0,
      resolved.auto_open_on_conflict ? 1 : 0,
      resolved.require_human_approval ? 1 : 0,
      now,
    ]
  );

  await recordAudit(
    {
      action: "settings_change",
      actor: options.actor || "human",
      projectRoot: normRoot,
      details: { previous: current, next: resolved },
      ts: now,
    },
    options
  );

  return getSettings(normRoot, options);
}

export async function registerAgent(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(input.sessionId);
  const rawHarness = String(input.harness || "other").trim().toLowerCase();
  const harness = VALID_HARNESSES.has(rawHarness) ? rawHarness : "other";
  const model = clampText(input.model || "", 120);
  const cwd = normalizeOptionalRoot(input.cwd, "");
  const projectRoot = normalizeOptionalRoot(input.projectRoot, cwd || "");
  const gitFields = resolveAgentGitFields(input, cwd || projectRoot);
  const task = clampText(input.task || "", 500);
  const rawStatus = String(input.status || "active").trim().toLowerCase();
  const status = VALID_AGENT_STATUSES.has(rawStatus) ? rawStatus : "active";
  const pid = Number.isInteger(input.pid) && input.pid > 0 ? input.pid : null;
  const parentSessionId = input.parentSessionId ? validateSessionId(input.parentSessionId) : null;
  const hasAllowedDirs = Array.isArray(input.allowedDirs);
  const allowedDirsJson = hasAllowedDirs
    ? JSON.stringify(normalizeAllowedDirs(input.allowedDirs, projectRoot || cwd || process.cwd()))
    : "[]";
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();

  db.run(
    `INSERT INTO agents (
      session_id, harness, model, cwd, project_root, repo_root, worktree_root, branch,
      task, status, started_at, last_heartbeat, pid, parent_session_id, allowed_dirs_json, orphaned_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(session_id) DO UPDATE SET
      harness = excluded.harness,
      model = excluded.model,
      cwd = excluded.cwd,
      project_root = excluded.project_root,
      repo_root = CASE WHEN excluded.repo_root != '' THEN excluded.repo_root ELSE agents.repo_root END,
      worktree_root = CASE WHEN excluded.worktree_root != '' THEN excluded.worktree_root ELSE agents.worktree_root END,
      branch = CASE WHEN excluded.branch != '' THEN excluded.branch ELSE agents.branch END,
      task = CASE WHEN excluded.task != '' THEN excluded.task ELSE agents.task END,
      status = excluded.status,
      last_heartbeat = excluded.last_heartbeat,
      pid = COALESCE(excluded.pid, agents.pid),
      parent_session_id = COALESCE(excluded.parent_session_id, agents.parent_session_id),
      allowed_dirs_json = CASE WHEN ? = 1 THEN excluded.allowed_dirs_json ELSE agents.allowed_dirs_json END,
      orphaned_at = NULL`,
    [
      sessionId,
      harness,
      model,
      cwd,
      projectRoot,
      gitFields.repo_root,
      gitFields.worktree_root,
      gitFields.branch,
      task,
      status,
      now,
      now,
      pid,
      parentSessionId,
      allowedDirsJson,
      hasAllowedDirs ? 1 : 0,
    ]
  );

  return db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
}

export async function heartbeat(sessionIdInput, patch = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(sessionIdInput);
  const existing = db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
  if (!existing) return null;

  const now = Number.isFinite(patch.now ?? options.now) ? (patch.now ?? options.now) : Date.now();
  let nextStatus = existing.status === "stale" || existing.status === "orphaned" ? "active" : existing.status;
  if (patch.status !== undefined) {
    const candidate = String(patch.status).trim().toLowerCase();
    if (!VALID_AGENT_STATUSES.has(candidate)) {
      throw createError(`Invalid status: ${candidate}`, 400);
    }
    nextStatus = candidate;
  }
  const nextTask = patch.task !== undefined ? clampText(patch.task, 500) : existing.task;
  const nextCwd = patch.cwd !== undefined ? normalizeOptionalRoot(patch.cwd, existing.cwd) : existing.cwd;
  const nextProjectRoot =
    patch.projectRoot !== undefined
      ? normalizeOptionalRoot(patch.projectRoot, nextCwd || existing.project_root)
      : existing.project_root || nextCwd;
  const nextPid = Number.isInteger(patch.pid) && patch.pid > 0 ? patch.pid : existing.pid;
  const nextModel = patch.model !== undefined ? clampText(patch.model, 120) : existing.model;
  const nextCtxTokens = patch.contextTokens !== undefined ? clampInt(patch.contextTokens, 0, 10_000_000, existing.context_tokens || 0) : (existing.context_tokens || 0);
  const nextCtxLimit = patch.contextLimit !== undefined ? clampInt(patch.contextLimit, 0, 10_000_000, existing.context_limit || 0) : (existing.context_limit || 0);
  const derivedPct =
    patch.contextPct !== undefined
      ? Math.min(100, Math.max(0, Number(patch.contextPct) || 0))
      : nextCtxLimit > 0
        ? Math.min(100, Math.max(0, (nextCtxTokens / nextCtxLimit) * 100))
        : (existing.context_pct || 0);
  const nextSpendUsd =
    patch.spendUsd !== undefined && Number.isFinite(Number(patch.spendUsd))
      ? Math.max(0, Number(patch.spendUsd))
      : (existing.spend_usd || 0);
  const nextCacheHitPct =
    patch.cacheHitPct !== undefined && Number.isFinite(Number(patch.cacheHitPct))
      ? Math.min(100, Math.max(0, Number(patch.cacheHitPct)))
      : (existing.cache_hit_pct || 0);

  const gitFields = resolveAgentGitFields(patch, nextCwd || nextProjectRoot);
  const nextRepoRoot = gitFields.repo_root || existing.repo_root || "";
  const nextWorktreeRoot = gitFields.worktree_root || existing.worktree_root || "";
  const nextBranch = gitFields.branch || existing.branch || "";

  const settings = await getSettings(nextProjectRoot, options);
  const leaseMinutes = clampInt(patch.extendLeaseMinutes, 1, 1440, settings.lease_minutes);
  const newExpiry = now + leaseMinutes * 60_000;
  const nextAllowedDirsJson = Array.isArray(patch.allowedDirs)
    ? JSON.stringify(normalizeAllowedDirs(patch.allowedDirs, nextProjectRoot || nextCwd || process.cwd()))
    : existing.allowed_dirs_json || "[]";

  db.transaction(() => {
    db.run(
      `UPDATE agents
       SET status = ?, model = ?, task = ?, cwd = ?, project_root = ?, repo_root = ?, worktree_root = ?, branch = ?,
           pid = ?, context_tokens = ?, context_limit = ?, context_pct = ?, spend_usd = ?, cache_hit_pct = ?,
           allowed_dirs_json = ?, last_heartbeat = ?, orphaned_at = NULL
       WHERE session_id = ?`,
      [
        nextStatus,
        nextModel,
        nextTask,
        nextCwd,
        nextProjectRoot,
        nextRepoRoot,
        nextWorktreeRoot,
        nextBranch,
        nextPid,
        nextCtxTokens,
        nextCtxLimit,
        derivedPct,
        nextSpendUsd,
        nextCacheHitPct,
        nextAllowedDirsJson,
        now,
        sessionId,
      ]
    );
    if (nextStatus === "done" || nextStatus === "completed") {
      db.run(
        `UPDATE file_claims
         SET kind = 'released'
         WHERE session_id = ? AND kind IN ('planned', 'editing')`,
        [sessionId]
      );
    } else if (nextStatus === "active") {
      db.run(
        `UPDATE file_claims
         SET expires_at = ?, advisory = 0
         WHERE session_id = ? AND kind IN ('planned', 'editing') AND expires_at > ?`,
        [newExpiry, sessionId, now - 1]
      );
    }
  });

  return db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
}

export async function endAgent(sessionIdInput, opts = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(sessionIdInput);
  const existing = db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
  if (!existing) return null;

  const now = Number.isFinite(opts.now ?? options.now) ? (opts.now ?? options.now) : Date.now();
  const status = opts.status && VALID_AGENT_STATUSES.has(opts.status) ? opts.status : "done";
  const shouldRelease = opts.releaseClaims !== false;

  db.transaction(() => {
    db.run(
      "UPDATE agents SET status = ?, last_heartbeat = ? WHERE session_id = ?",
      [status, now, sessionId]
    );
    if (shouldRelease) {
      db.run(
        "UPDATE file_claims SET kind = 'released' WHERE session_id = ? AND kind IN ('planned', 'editing')",
        [sessionId]
      );
    }
  });

  const updated = db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
  const rawWorktreePath = opts.worktreePath || opts.worktreeRoot || existing.worktree_root || "";
  if (rawWorktreePath && opts.cleanupWorktree !== false) {
    const rawRepo = existing.repo_root || existing.project_root || "";
    const gitRepoRoot = rawRepo.endsWith(`${path.sep}.git`) || rawRepo.endsWith("/.git")
      ? path.dirname(rawRepo)
      : rawRepo;
    if (gitRepoRoot && fs.existsSync(gitRepoRoot) && fs.existsSync(rawWorktreePath)) {
      let realWorktree = "";
      let managedRoot = "";
      try {
        realWorktree = fs.realpathSync(rawWorktreePath);
        managedRoot = path.join(fs.realpathSync(gitRepoRoot), ".worktrees");
      } catch {}
      const rel = realWorktree && managedRoot ? path.relative(managedRoot, realWorktree) : "";
      const isManagedWorktree = Boolean(
        rel && !rel.startsWith("..") && !path.isAbsolute(rel)
      );
      if (isManagedWorktree) {
        try {
          execFileSync("git", ["worktree", "remove", "--force", "--", realWorktree], {
            cwd: gitRepoRoot,
            stdio: "ignore",
            timeout: 15_000,
          });
        } catch {}
        try {
          execFileSync("git", ["worktree", "prune"], {
            cwd: gitRepoRoot,
            stdio: "ignore",
            timeout: 15_000,
          });
        } catch {}
        if (existing.branch && existing.branch.startsWith("agent/")) {
          try {
            execFileSync("git", ["branch", "-d", "--", existing.branch], {
              cwd: gitRepoRoot,
              stdio: "ignore",
              timeout: 15_000,
            });
          } catch {}
        }
      }
    }
  }
  if (opts.includeDrift) {
    const drift = await getDriftReport({ sessionId }, options);
    return { ...updated, drift };
  }
  return updated;
}

export async function detectOrphans(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const now = Number.isFinite(params.now ?? options.now) ? (params.now ?? options.now) : Date.now();
  const normRoot = normalizeOptionalRoot(params.projectRoot, "");
  const settings = await getSettings(normRoot, options);
  const graceSeconds = clampInt(
    params.pidOrphanGraceSeconds,
    0,
    3600,
    settings.pid_orphan_grace_seconds
  );
  const graceMs = graceSeconds * 1000;
  const pidChecker = typeof options.isPidAlive === "function" ? options.isPidAlive : checkPidAlive;

  const rows = normRoot
    ? db.all(
        `SELECT session_id, pid, last_heartbeat, orphaned_at FROM agents
         WHERE project_root = ? AND status IN ('active', 'idle', 'waiting') AND pid IS NOT NULL AND pid > 0`,
        [normRoot]
      )
    : db.all(
        `SELECT session_id, pid, last_heartbeat, orphaned_at FROM agents
         WHERE status IN ('active', 'idle', 'waiting') AND pid IS NOT NULL AND pid > 0`
      );

  const orphanedSessions = [];
  for (const row of rows) {
    if (pidChecker(row.pid)) continue;
    const elapsedSinceBeat = now - Number(row.last_heartbeat || 0);
    const firstSeenDead = row.orphaned_at || now;
    const elapsedSinceDead = now - firstSeenDead;

    if (graceMs === 0 || elapsedSinceBeat >= graceMs || elapsedSinceDead >= graceMs) {
      db.transaction(() => {
        db.run(
          "UPDATE agents SET status = 'orphaned', orphaned_at = COALESCE(orphaned_at, ?) WHERE session_id = ?",
          [now, row.session_id]
        );
        db.run(
          "UPDATE file_claims SET advisory = 1 WHERE session_id = ? AND kind IN ('planned', 'editing')",
          [row.session_id]
        );
      });
      orphanedSessions.push(row.session_id);
    } else if (!row.orphaned_at) {
      db.run("UPDATE agents SET orphaned_at = ? WHERE session_id = ?", [now, row.session_id]);
    }
  }

  return { orphanedCount: orphanedSessions.length, orphanedSessions };
}

export async function markStale(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const now = Number.isFinite(params.now ?? options.now) ? (params.now ?? options.now) : Date.now();
  const normRoot = normalizeOptionalRoot(params.projectRoot, "");

  let staleMinutes = params.staleMinutes;
  if (staleMinutes === undefined || staleMinutes === null) {
    const settings = await getSettings(normRoot, options);
    staleMinutes = settings.stale_minutes;
  } else {
    staleMinutes = clampInt(staleMinutes, 1, 1440, DEFAULT_SETTINGS.stale_minutes);
  }

  const cutoff = now - staleMinutes * 60_000;
  const staleRows = normRoot
    ? db.all(
        `SELECT session_id FROM agents
         WHERE project_root = ? AND status IN ('active', 'idle', 'waiting') AND last_heartbeat < ?`,
        [normRoot, cutoff]
      )
    : db.all(
        `SELECT session_id FROM agents
         WHERE status IN ('active', 'idle', 'waiting') AND last_heartbeat < ?`,
        [cutoff]
      );

  if (staleRows.length === 0) {
    return { markedCount: 0, staleSessions: [] };
  }

  const staleSessions = staleRows.map((r) => r.session_id);
  const placeholders = staleSessions.map(() => "?").join(", ");
  db.run(
    `UPDATE agents SET status = 'stale' WHERE session_id IN (${placeholders})`,
    staleSessions
  );

  return { markedCount: staleSessions.length, staleSessions };
}

export async function takeoverStaleAgent(staleSessionIdInput, newSessionIdInput, options = {}) {
  const db = await getAgentBoardDb(options);
  const staleSessionId = validateSessionId(staleSessionIdInput);
  const newSessionId = validateSessionId(newSessionIdInput);
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  const staleAgent = db.get("SELECT * FROM agents WHERE session_id = ?", [staleSessionId]);
  if (!staleAgent) {
    throw createError(`Agent session not found: ${staleSessionId}`, 404);
  }
  if (staleAgent.status !== "stale" && staleAgent.status !== "orphaned") {
    throw createError(`Agent ${staleSessionId} is ${staleAgent.status}, not stale or orphaned`, 409);
  }
  const newAgent = db.get("SELECT * FROM agents WHERE session_id = ?", [newSessionId]);
  if (!newAgent) {
    throw createError(`Target agent session not found: ${newSessionId}`, 404);
  }

  const settings = await getSettings(staleAgent.project_root || newAgent.project_root, options);
  if (!settings.allow_stale_takeover) {
    throw createError("Stale takeover is disabled by project policy", 403);
  }

  const newExpiry = now + settings.lease_minutes * 60_000;
  let transferredCount = 0;

  db.transaction(() => {
    const res = db.run(
      `UPDATE file_claims
       SET session_id = ?, advisory = 0, expires_at = ?
       WHERE session_id = ? AND kind IN ('planned', 'editing')`,
      [newSessionId, newExpiry, staleSessionId]
    );
    transferredCount = Number(res.changes || 0);
    db.run(
      "UPDATE agents SET status = 'completed' WHERE session_id = ?",
      [staleSessionId]
    );
  });

  await recordAudit(
    {
      action: "takeover",
      actor: options.actor || newSessionId,
      sessionId: staleSessionId,
      projectRoot: staleAgent.project_root || newAgent.project_root,
      details: { staleSessionId, newSessionId, transferredCount },
      ts: now,
    },
    options
  );

  return { staleSessionId, newSessionId, transferredCount };
}

export async function forceReleaseClaims(sessionIdInput, actor = "human", options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(sessionIdInput);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const agent = db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
  if (!agent) {
    throw createError(`Agent session not found: ${sessionId}`, 404);
  }

  const res = db.run(
    "UPDATE file_claims SET kind = 'released' WHERE session_id = ? AND kind IN ('planned', 'editing')",
    [sessionId]
  );
  const releasedCount = Number(res.changes || 0);

  await recordAudit(
    {
      action: "force_release",
      actor,
      sessionId,
      projectRoot: agent.project_root || "",
      details: { releasedCount },
      ts: now,
    },
    options
  );

  return { sessionId, releasedCount };
}

export async function listAgents(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const now = Number.isFinite(params.now ?? options.now) ? (params.now ?? options.now) : Date.now();
  const normRoot = normalizeOptionalRoot(params.projectRoot, "");
  const includeDone = Boolean(params.includeDone);
  const includeStale = params.includeStale !== false;

  if (params.detectOrphansFirst) {
    await detectOrphans({ projectRoot: normRoot, now }, options);
  }
  if (params.markStaleFirst !== false) {
    await markStale({ projectRoot: normRoot, staleMinutes: params.staleMinutes, now }, options);
  }

  const conditions = [];
  const args = [];
  if (normRoot) {
    conditions.push("project_root = ?");
    args.push(normRoot);
  }
  if (!includeDone) {
    conditions.push("status NOT IN ('done', 'completed')");
  }
  if (!includeStale) {
    conditions.push("status != 'stale'");
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const agents = db.all(
    `SELECT * FROM agents ${whereSql} ORDER BY last_heartbeat DESC, started_at DESC`,
    args
  );

  return agents.map((agent) => {
    const claims = db.all(
      `SELECT id, path, kind, intent, scope, mode, base_hash, advisory, repo_root, worktree_root, branch, created_at, expires_at
       FROM file_claims
       WHERE session_id = ? AND kind IN ('planned', 'editing') AND expires_at > ?
       ORDER BY created_at ASC`,
      [agent.session_id, now]
    );
    return { ...agent, claims };
  });
}

export async function addClaims(sessionIdInput, paths, opts = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(sessionIdInput);
  const agent = db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
  if (!agent) {
    throw createError(`Agent session not found: ${sessionId}`, 404);
  }

  const kind = String(opts.kind || "planned").trim().toLowerCase();
  if (!VALID_CLAIM_KINDS.has(kind)) {
    throw createError(`Invalid claim kind: ${kind}`, 400);
  }
  const scope = String(opts.scope || "file").trim().toLowerCase();
  if (!VALID_CLAIM_SCOPES.has(scope)) {
    throw createError(`Invalid claim scope: ${scope}`, 400);
  }
  const mode = String(opts.mode || "exclusive").trim().toLowerCase();
  if (!VALID_CLAIM_MODES.has(mode)) {
    throw createError(`Invalid claim mode: ${mode}`, 400);
  }

  const intent = clampText(opts.intent || "", 300);
  const now = Number.isFinite(opts.now ?? options.now) ? (opts.now ?? options.now) : Date.now();
  const optCwd = normalizeOptionalRoot(opts.cwd, "");
  const baseDir = normalizeOptionalRoot(opts.projectRoot, optCwd || agent.cwd || agent.project_root || "");

  const repoRoot = normalizeOptionalRoot(opts.repoRoot ?? opts.repo_root, agent.repo_root || "");
  const worktreeRoot = normalizeOptionalRoot(opts.worktreeRoot ?? opts.worktree_root, agent.worktree_root || "");
  const branch = typeof opts.branch === "string" && opts.branch.trim() ? opts.branch.trim() : agent.branch || "";

  const settings = await getSettings(normalizeOptionalRoot(opts.projectRoot, agent.project_root || optCwd || ""), options);
  const leaseMinutes = clampInt(opts.leaseMinutes, 1, 1440, settings.lease_minutes);
  const expiresAt = now + leaseMinutes * 60_000;

  const pathList = scope === "repo-lock" && (!paths || (Array.isArray(paths) && paths.length === 0))
    ? [worktreeRoot || baseDir || "*"]
    : Array.isArray(paths)
      ? paths
      : [paths];
  if (pathList.length === 0) {
    throw createError("At least one path is required", 400);
  }

  const normalizedPaths = [...new Set(pathList.map((p) => normalizeClaimPath(p, scope, baseDir || null)))];
  const { traceId, turnSeq, causalParentId } = extractOptionalCausalFields(opts);
  const saved = [];

  db.transaction(() => {
    for (const normPath of normalizedPaths) {
      const baseHash = opts.baseHash
        ? clampText(opts.baseHash, 64)
        : scope === "file"
          ? computeFileHash(normPath)
          : null;

      const existing = db.get(
        `SELECT id FROM file_claims
         WHERE session_id = ? AND path = ? AND kind IN ('planned', 'editing')
         ORDER BY id DESC LIMIT 1`,
        [sessionId, normPath]
      );
      if (existing) {
        db.run(
          `UPDATE file_claims
           SET kind = ?, intent = ?, scope = ?, mode = ?, base_hash = COALESCE(?, base_hash),
               advisory = 0, repo_root = ?, worktree_root = ?, branch = ?, expires_at = ?,
               trace_id = COALESCE(?, trace_id), turn_seq = COALESCE(?, turn_seq), causal_parent_id = COALESCE(?, causal_parent_id)
           WHERE id = ?`,
          [kind, intent, scope, mode, baseHash, repoRoot, worktreeRoot, branch, expiresAt, traceId, turnSeq, causalParentId, existing.id]
        );
        saved.push(db.get("SELECT * FROM file_claims WHERE id = ?", [existing.id]));
      } else {
        const res = db.run(
          `INSERT INTO file_claims (
            session_id, path, kind, intent, scope, mode, base_hash, advisory,
            repo_root, worktree_root, branch, created_at, expires_at, trace_id, turn_seq, causal_parent_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [sessionId, normPath, kind, intent, scope, mode, baseHash, repoRoot, worktreeRoot, branch, now, expiresAt, traceId, turnSeq, causalParentId]
        );
        saved.push(db.get("SELECT * FROM file_claims WHERE id = ?", [res.lastInsertRowid]));
      }
    }
  });

  return saved;
}

export async function releaseClaims(sessionIdInput, paths = null, opts = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(sessionIdInput);
  const agent = db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
  const baseDir = agent?.cwd || agent?.project_root || "";
  const targetKind = opts.kind === "done" ? "done" : "released";

  if (!paths || (Array.isArray(paths) && paths.length === 0)) {
    const res = db.run(
      "UPDATE file_claims SET kind = ? WHERE session_id = ? AND kind IN ('planned', 'editing')",
      [targetKind, sessionId]
    );
    return { releasedCount: Number(res.changes || 0) };
  }

  const pathList = Array.isArray(paths) ? paths : [paths];
  const normalizedPaths = pathList.map((p) => normalizeBoardPath(p, baseDir || null));
  const placeholders = normalizedPaths.map(() => "?").join(", ");
  const res = db.run(
    `UPDATE file_claims SET kind = ?
     WHERE session_id = ? AND kind IN ('planned', 'editing') AND path IN (${placeholders})`,
    [targetKind, sessionId, ...normalizedPaths]
  );
  return { releasedCount: Number(res.changes || 0) };
}

export async function transferClaims(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const fromSession = validateSessionId(input.fromSession);
  const toSession = input.toSession ? validateSessionId(input.toSession) : null;
  const stage = String(input.stage || "accept_handoff").trim();
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();
  const expiresAt = Number.isFinite(input.expiresAt) ? input.expiresAt : now + 30 * 60_000;
  const fromAgent = db.get("SELECT project_root, cwd FROM agents WHERE session_id = ?", [fromSession]);
  const baseDir = fromAgent?.project_root || fromAgent?.cwd || null;
  const normPaths =
    Array.isArray(input.paths) && input.paths.length > 0
      ? input.paths.map((p) => normalizeBoardPath(p, baseDir))
      : null;

  if (stage === "pending_handoff") {
    let pendingCount = 0;
    db.transaction(() => {
      if (normPaths) {
        const placeholders = normPaths.map(() => "?").join(", ");
        const res = db.run(
          `UPDATE file_claims
           SET kind = 'pending_handoff', expires_at = ?
           WHERE session_id = ? AND kind IN ('planned', 'editing') AND path IN (${placeholders})`,
          [expiresAt, fromSession, ...normPaths]
        );
        pendingCount = Number(res.changes || 0);
      } else {
        const res = db.run(
          `UPDATE file_claims
           SET kind = 'pending_handoff', expires_at = ?
           WHERE session_id = ? AND kind IN ('planned', 'editing')`,
          [expiresAt, fromSession]
        );
        pendingCount = Number(res.changes || 0);
      }
    });
    return { fromSession, toSession, stage, pendingCount, transferredCount: 0 };
  }

  if (!toSession) {
    throw createError("toSession is required", 400);
  }
  const sourceKinds = stage === "accept_handoff" ? ["pending_handoff"] : ["pending_handoff", "planned", "editing"];
  const kindPlaceholders = sourceKinds.map(() => "?").join(", ");
  let transferredCount = 0;

  db.transaction(() => {
    if (normPaths) {
      const pathPlaceholders = normPaths.map(() => "?").join(", ");
      const res = db.run(
        `UPDATE file_claims
         SET session_id = ?, kind = 'editing', expires_at = ?
         WHERE session_id = ? AND kind IN (${kindPlaceholders}) AND expires_at >= ? AND path IN (${pathPlaceholders})`,
        [toSession, expiresAt, fromSession, ...sourceKinds, now, ...normPaths]
      );
      transferredCount = Number(res.changes || 0);
    } else {
      const res = db.run(
        `UPDATE file_claims
         SET session_id = ?, kind = 'editing', expires_at = ?
         WHERE session_id = ? AND kind IN (${kindPlaceholders}) AND expires_at >= ?`,
        [toSession, expiresAt, fromSession, ...sourceKinds, now]
      );
      transferredCount = Number(res.changes || 0);
    }
  });

  return { fromSession, toSession, stage, transferredCount };
}

function claimMatchesPath(claim, normPath, baseDir = "") {
  if (claim.scope === "repo-lock") return true;
  if (claim.scope === "glob") {
    return matchGlobPattern(claim.path, normPath, claim.worktree_root || baseDir);
  }
  return claim.path === normPath;
}

function sameWorktree(worktreeA, worktreeB) {
  if (worktreeA && worktreeB) return worktreeA === worktreeB;
  return true;
}

export async function recordFileEvent(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(input.sessionId);
  const agent = db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]);
  if (!agent) {
    throw createError(`Agent session not found: ${sessionId}`, 404);
  }

  const op = String(input.op || "").trim().toLowerCase();
  if (!VALID_EVENT_OPS.has(op)) {
    throw createError(`Invalid file event op: ${op}`, 400);
  }

  const inputCwd = normalizeOptionalRoot(input.cwd, "");
  const baseDir = normalizeOptionalRoot(input.projectRoot, inputCwd || agent.cwd || agent.project_root || "");
  const normPath = normalizeBoardPath(input.path, baseDir || null);
  const tool = clampText(input.tool || "", 64);
  const ts = Number.isFinite(input.ts ?? options.now) ? (input.ts ?? options.now) : Date.now();
  const shaBefore = input.shaBefore ? clampText(input.shaBefore, 64) : null;
  const shaAfter = input.shaAfter ? clampText(input.shaAfter, 64) : null;
  const linesChanged = clampInt(input.linesChanged, 0, 1000000, 0);
  const worktreeRoot = normalizeOptionalRoot(input.worktreeRoot ?? input.worktree_root, agent.worktree_root || "");
  const chronosOn = isChronosEnabled(options);
  const optionalCausal = extractOptionalCausalFields(input);
  const turnSeq = chronosOn ? optionalCausal.turnSeq : null;
  const traceId = chronosOn ? optionalCausal.traceId : null;
  const causalParentId = chronosOn ? optionalCausal.causalParentId : null;

  let origin = input.origin ? String(input.origin).trim().toLowerCase() : "";
  if (!VALID_EVENT_ORIGINS.has(origin)) {
    const commandHint = String(input.command || tool || "");
    origin = TOOL_GENERATED_RE.test(commandHint) ? "tool_generated" : "agent_direct";
  }

  let insertedId = null;
  const readPinAlerts = [];

  db.transaction(() => {
    const res = db.run(
      `INSERT INTO file_events (
        session_id, path, op, tool, origin, event_type, worktree_root, ts, sha_before, sha_after, lines_changed, turn_seq, trace_id, causal_parent_id
      ) VALUES (?, ?, ?, ?, ?, 'file_op', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [sessionId, normPath, op, tool, origin, worktreeRoot, ts, shaBefore, shaAfter, linesChanged, turnSeq, traceId, causalParentId]
    );
    insertedId = res.lastInsertRowid;

    if (op === "edit" || op === "write" || op === "create") {
      db.run(
        `UPDATE file_claims SET kind = 'editing'
         WHERE session_id = ? AND path = ? AND kind = 'planned'`,
        [sessionId, normPath]
      );
    }

    const pinRows = db.all(
      `SELECT fc.session_id, fc.path, fc.scope, fc.worktree_root, a.worktree_root AS agent_worktree_root
       FROM file_claims fc
       JOIN agents a ON a.session_id = fc.session_id
       WHERE fc.session_id != ?
         AND fc.mode = 'read-pin'
         AND fc.kind IN ('planned', 'editing')
         AND fc.advisory = 0
         AND fc.expires_at > ?
         AND a.status NOT IN ('done', 'completed', 'stale', 'orphaned')`,
      [sessionId, ts]
    );

    const notified = new Set();
    for (const pin of pinRows) {
      if (notified.has(pin.session_id)) continue;
      const pinWorktree = pin.worktree_root || pin.agent_worktree_root || "";
      if (!sameWorktree(worktreeRoot, pinWorktree)) continue;
      if (!claimMatchesPath(pin, normPath, baseDir)) continue;
      notified.add(pin.session_id);

      db.run(
        `INSERT INTO file_events (
          session_id, path, op, tool, origin, event_type, worktree_root, ts, sha_before, sha_after, lines_changed
        ) VALUES (?, ?, 'edit', 'read_pin_watcher', 'agent_direct', 'read_pin_stale', ?, ?, ?, ?, 0)`,
        [pin.session_id, normPath, pinWorktree, ts, shaBefore, shaAfter]
      );
      const alertMsg = `File ${normPath} changed by ${sessionId}; re-read before generating code`;
      const pinRoomId = `sys-pin-${pin.session_id}`.slice(0, 64);
      db.run(
        `INSERT OR IGNORE INTO rooms (id, topic, project_root, mode, status, created_by, created_at, decision_threshold)
         VALUES (?, ?, ?, 'review', 'open', 'system', ?, 0.5)`,
        [pinRoomId, `Read-pin alerts: ${pin.session_id}`, agent.project_root || baseDir || "", ts]
      );
      db.run(
        `INSERT OR IGNORE INTO room_members (room_id, member_id, role, last_read_id, joined_at)
         VALUES (?, ?, 'member', 0, ?)`,
        [pinRoomId, pin.session_id, ts]
      );
      db.run(
        `INSERT INTO room_messages (room_id, from_id, kind, title, body, refs_json, ts, injection_blocked, injection_findings_json)
         VALUES (?, 'system', 'warning', 'read_pin_stale', ?, ?, ?, 0, '[]')`,
        [pinRoomId, alertMsg, JSON.stringify([normPath]), ts]
      );
      readPinAlerts.push({
        type: "read_pin_stale",
        sessionId: pin.session_id,
        editedBy: sessionId,
        path: normPath,
        roomId: pinRoomId,
        message: alertMsg,
      });
    }
  });

  const eventRow = db.get("SELECT * FROM file_events WHERE id = ?", [insertedId]);
  return { ...eventRow, readPinAlerts };
}

function parseOptionalSessionId(rawSessionId) {
  if (rawSessionId === undefined || rawSessionId === null) return null;
  if (typeof rawSessionId !== "string") {
    throw createError("sessionId must be a string", 400);
  }
  if (rawSessionId.includes("\0")) {
    throw createError("sessionId must not contain NUL bytes", 400);
  }
  if (!rawSessionId.trim()) return null;
  return validateSessionId(rawSessionId);
}

export async function checkConflicts(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = parseOptionalSessionId(params.sessionId);
  const now = Number.isFinite(params.now ?? options.now) ? (params.now ?? options.now) : Date.now();
  const op = String(params.op || "edit").trim().toLowerCase();
  const claimMode = String(params.mode || "exclusive").trim().toLowerCase();

  const agent = sessionId ? db.get("SELECT * FROM agents WHERE session_id = ?", [sessionId]) : null;
  const cwdFallback = normalizeOptionalRoot(params.cwd, "");
  const baseDir = normalizeOptionalRoot(
    params.projectRoot,
    cwdFallback || agent?.cwd || agent?.project_root || ""
  );
  const effectiveProjectRoot = normalizeOptionalRoot(
    params.projectRoot,
    agent?.project_root || cwdFallback || ""
  );
  const gitFields = resolveAgentGitFields(params, cwdFallback || baseDir);
  const currentWorktreeRoot = gitFields.worktree_root || agent?.worktree_root || "";
  const settings = await getSettings(effectiveProjectRoot, options);

  let rawPaths = Array.isArray(params.paths) ? params.paths : params.path ? [params.path] : [];
  let isDeleteOp = DELETE_OPS.has(op);
  const conflicts = [];

  if (typeof params.command === "string" && params.command.trim()) {
    const shellFindings = classifyShellCommand(params.command, {
      cwd: cwdFallback || baseDir,
      taintContext: sessionId ? getSessionTaint(sessionId) : null,
      sessionId,
      challengeId: params.challengeId,
      approvalToken: params.approvalToken,
    });
    for (const f of shellFindings) {
      if (f.worktreeLevel) {
        const wtSql = sessionId
          ? `SELECT DISTINCT fc.session_id, fc.worktree_root, a.harness, a.task, a.worktree_root AS agent_wt
             FROM file_claims fc
             JOIN agents a ON a.session_id = fc.session_id
             WHERE fc.session_id != ?
               AND fc.kind IN ('planned', 'editing', 'pending_handoff')
               AND fc.advisory = 0
               AND fc.expires_at > ?
               AND a.status NOT IN ('done', 'completed', 'stale', 'orphaned')`
          : `SELECT DISTINCT fc.session_id, fc.worktree_root, a.harness, a.task, a.worktree_root AS agent_wt
             FROM file_claims fc
             JOIN agents a ON a.session_id = fc.session_id
             WHERE fc.kind IN ('planned', 'editing', 'pending_handoff')
               AND fc.advisory = 0
               AND fc.expires_at > ?
               AND a.status NOT IN ('done', 'completed', 'stale', 'orphaned')`;
        const wtArgs = sessionId ? [sessionId, now] : [now];
        const wtRows = db.all(wtSql, wtArgs);
        for (const row of wtRows) {
          const otherWt = row.worktree_root || row.agent_wt || "";
          if (!sameWorktree(currentWorktreeRoot, otherWt)) continue;
          conflicts.push({
            path: currentWorktreeRoot || baseDir || f.op,
            otherSessionId: row.session_id,
            otherHarness: row.harness || "other",
            otherTask: row.task || "",
            reason: "worktree_destructive",
            op: f.op,
            detail: f.reason,
            severity: "high",
          });
        }
      } else if (f.paths.length > 0) {
        isDeleteOp = true;
        rawPaths = [...rawPaths, ...f.paths];
      }
    }
  }

  if (rawPaths.length === 0) {
    if (sessionId) return conflicts;
    const conditions = [
      "fc.kind IN ('planned', 'editing', 'pending_handoff')",
      "fc.advisory = 0",
      "fc.mode != 'read-pin'",
      "fc.expires_at > ?",
      "a.status NOT IN ('done', 'completed', 'stale', 'orphaned')",
    ];
    const args = [now];
    if (effectiveProjectRoot) {
      conditions.push("a.project_root = ?");
      args.push(effectiveProjectRoot);
    }
    const activeClaims = db.all(
      `SELECT fc.path, fc.session_id, fc.kind, fc.intent, fc.mode, fc.scope, fc.worktree_root,
              a.harness, a.task, a.project_root, a.cwd, a.worktree_root AS agent_wt
       FROM file_claims fc
       JOIN agents a ON a.session_id = fc.session_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY fc.path ASC, fc.created_at ASC`,
      args
    );
    const seenNoPath = new Set();
    for (let i = 0; i < activeClaims.length; i += 1) {
      for (let j = i + 1; j < activeClaims.length; j += 1) {
        const a = activeClaims[i];
        const b = activeClaims[j];
        if (a.session_id === b.session_id) continue;
        if (a.mode === "shared-write" && b.mode === "shared-write") continue;
        const wtA = a.worktree_root || a.agent_wt || "";
        const wtB = b.worktree_root || b.agent_wt || "";
        if (!sameWorktree(wtA, wtB)) continue;
        const baseA = a.project_root || a.cwd || "";
        const baseB = b.project_root || b.cwd || "";
        const overlaps =
          a.path === b.path ||
          claimMatchesPath(a, b.path, baseB) ||
          claimMatchesPath(b, a.path, baseA);
        if (!overlaps) continue;
        const pairKey =
          a.session_id < b.session_id
            ? `${a.session_id}::${b.session_id}::${a.path}`
            : `${b.session_id}::${a.session_id}::${b.path}`;
        if (seenNoPath.has(pairKey)) continue;
        seenNoPath.add(pairKey);
        conflicts.push({
          path: a.path,
          sessionId: a.session_id,
          otherSessionId: b.session_id,
          otherHarness: b.harness || "other",
          otherTask: b.task || "",
          reason: "claimed",
          severity: a.kind === "editing" || b.kind === "editing" ? "high" : "medium",
        });
      }
    }
    return conflicts;
  }

  const normalizedPaths = [...new Set(rawPaths.map((p) => normalizeBoardPath(p, baseDir || null)))];
  const seenSessionPath = new Set();

const CORE_CONFLICT_FILES = new Set([
  "agent-board-hook.py",
  "chat.js",
  "chatCore.js",
  "agentBoard.js",
  "taintGuard.js",
  "atomicBudget.js",
  "route.js",
]);
const PROLONGED_CONFLICT_MS = 60_000;

function isCoreConflictFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const parts = filePath.split(/[/\\]+/).filter(Boolean);
  const base = parts[parts.length - 1] || "";
  return CORE_CONFLICT_FILES.has(base);
}

  const activeClaimsSql = sessionId
    ? `SELECT fc.session_id, fc.path, fc.kind, fc.intent, fc.scope, fc.mode, fc.advisory,
              fc.worktree_root, fc.created_at, fc.base_hash, a.harness, a.task, a.worktree_root AS agent_wt
       FROM file_claims fc
       JOIN agents a ON a.session_id = fc.session_id
       WHERE fc.session_id != ?
         AND fc.kind IN ('planned', 'editing', 'pending_handoff')
         AND fc.advisory = 0
         AND fc.expires_at > ?
         AND a.status NOT IN ('done', 'completed', 'stale', 'orphaned')`
    : `SELECT fc.session_id, fc.path, fc.kind, fc.intent, fc.scope, fc.mode, fc.advisory,
              fc.worktree_root, fc.created_at, fc.base_hash, a.harness, a.task, a.worktree_root AS agent_wt
       FROM file_claims fc
       JOIN agents a ON a.session_id = fc.session_id
       WHERE fc.kind IN ('planned', 'editing', 'pending_handoff')
         AND fc.advisory = 0
         AND fc.expires_at > ?
         AND a.status NOT IN ('done', 'completed', 'stale', 'orphaned')`;
  const activeClaimArgs = sessionId ? [sessionId, now] : [now];
  const allCandidateClaims = db.all(activeClaimsSql, activeClaimArgs);

  for (const normPath of normalizedPaths) {
    for (const row of allCandidateClaims) {
      const otherWt = row.worktree_root || row.agent_wt || "";
      if (!sameWorktree(currentWorktreeRoot, otherWt)) continue;
      if (!claimMatchesPath(row, normPath, baseDir)) continue;
      if (row.mode === "read-pin") continue;
      if (!isDeleteOp && claimMode === "shared-write" && row.mode === "shared-write") continue;

      const key = `${normPath}::${row.session_id}`;
      if (seenSessionPath.has(key)) continue;
      seenSessionPath.add(key);

      const reason = isDeleteOp && settings.protect_deletes ? "delete_on_claimed" : "claimed";
      const severity =
        reason === "delete_on_claimed" ? "high" : row.kind === "editing" ? "high" : "medium";
      const waitDurationMs = Math.max(0, now - Number(row.created_at || now));
      const holderSha256 = row.base_hash || computeFileHash(normPath);
      conflicts.push({
        path: normPath,
        otherSessionId: row.session_id,
        otherHarness: row.harness || "other",
        otherTask: row.task || "",
        otherIntent: row.intent || "",
        reason,
        severity,
        queueStatus: "WAIT_OR_NEGOTIATE",
        waitOrNegotiate: true,
        holderSessionId: row.session_id,
        holderTask: row.task || "",
        holderSha256,
        waitDurationMs,
        isCoreFile: isCoreConflictFile(normPath),
      });
    }

    const recentCutoff = now - settings.recent_edit_minutes * 60_000;
    const eventSql = sessionId
      ? `SELECT fe.session_id, MAX(fe.ts) AS last_ts, fe.worktree_root, a.harness, a.task, a.worktree_root AS agent_wt
         FROM file_events fe
         JOIN agents a ON a.session_id = fe.session_id
         WHERE fe.path = ?
           AND fe.session_id != ?
           AND fe.event_type = 'file_op'
           AND fe.ts >= ?
           AND a.status NOT IN ('done', 'completed', 'stale', 'orphaned')
         GROUP BY fe.session_id`
      : `SELECT fe.session_id, MAX(fe.ts) AS last_ts, fe.worktree_root, a.harness, a.task, a.worktree_root AS agent_wt
         FROM file_events fe
         JOIN agents a ON a.session_id = fe.session_id
         WHERE fe.path = ?
           AND fe.event_type = 'file_op'
           AND fe.ts >= ?
           AND a.status NOT IN ('done', 'completed', 'stale', 'orphaned')
         GROUP BY fe.session_id`;
    const eventArgs = sessionId ? [normPath, sessionId, recentCutoff] : [normPath, recentCutoff];
    const eventRows = db.all(eventSql, eventArgs);

    for (const row of eventRows) {
      const otherWt = row.worktree_root || row.agent_wt || "";
      if (!sameWorktree(currentWorktreeRoot, otherWt)) continue;
      const key = `${normPath}::${row.session_id}`;
      if (seenSessionPath.has(key)) continue;
      seenSessionPath.add(key);
      conflicts.push({
        path: normPath,
        otherSessionId: row.session_id,
        otherHarness: row.harness || "other",
        otherTask: row.task || "",
        reason: "recently_edited",
        severity: "medium",
      });
    }
  }

  let storedAllowedDirs = [];
  if (typeof agent?.allowed_dirs_json === "string" && agent.allowed_dirs_json.trim()) {
    try {
      const parsedDirs = JSON.parse(agent.allowed_dirs_json);
      if (Array.isArray(parsedDirs)) storedAllowedDirs = parsedDirs;
    } catch {
      storedAllowedDirs = [];
    }
  }
  const fenceRoot = effectiveProjectRoot || baseDir || process.cwd();
  const effectiveAllowedDirs = Array.isArray(params.allowedDirs)
    ? normalizeAllowedDirs(params.allowedDirs, fenceRoot)
    : normalizeAllowedDirs(storedAllowedDirs, fenceRoot);
  if (effectiveAllowedDirs.length > 0 && normalizedPaths.length > 0) {
    const fenceRes = checkScopeFence({
      paths: normalizedPaths,
      allowedDirs: effectiveAllowedDirs,
      projectRoot: fenceRoot,
    });
    if (!fenceRes.allowed && Array.isArray(fenceRes.violations)) {
      for (const v of fenceRes.violations) {
        conflicts.push({
          path: v.path,
          otherSessionId: sessionId || "scope-fence",
          otherHarness: "scope-fence",
          otherTask: "",
          reason: "scope_fence_violation",
          severity: "high",
          allowedDirs: effectiveAllowedDirs,
          detail: v.reason || `Outside allowed_dirs (${effectiveAllowedDirs.join(", ")})`,
        });
      }
    }
  }

  const firstConflict = conflicts.find((c) => c && c.reason !== "scope_fence_violation") || null;
  const shouldAutoSummon = Boolean(
    sessionId &&
      firstConflict &&
      (settings.conflict_policy === "warn" || settings.conflict_policy === "block") &&
      (settings.auto_open_on_conflict ||
        isCoreConflictFile(firstConflict.path) ||
        Number(firstConflict.waitDurationMs || 0) >= PROLONGED_CONFLICT_MS)
  );

  if (shouldAutoSummon) {
    const first = firstConflict;
    const topic = `Conflict: ${first.path || "worktree"}`;
    let existingRoom = db.get(
      "SELECT id FROM rooms WHERE project_root = ? AND mode = 'conflict-resolution' AND status = 'open' AND topic = ? ORDER BY created_at DESC LIMIT 1",
      [effectiveProjectRoot, topic]
    );
    let roomId = existingRoom?.id || null;
    if (!roomId) {
      roomId = `room_${crypto.randomBytes(6).toString("hex")}`;
      db.transaction(() => {
        db.run(
          `INSERT INTO rooms (id, topic, project_root, mode, status, created_by, created_at, decision_threshold)
           VALUES (?, ?, ?, 'conflict-resolution', 'open', ?, ?, 0.5)`,
          [roomId, topic, effectiveProjectRoot, sessionId, now]
        );
        db.run(
          `INSERT OR IGNORE INTO room_members (room_id, member_id, role, last_read_id, joined_at)
           VALUES (?, ?, 'owner', 0, ?)`,
          [roomId, sessionId, now]
        );
        if (first.otherSessionId) {
          db.run(
            `INSERT OR IGNORE INTO room_members (room_id, member_id, role, last_read_id, joined_at)
             VALUES (?, ?, 'member', 0, ?)`,
            [roomId, first.otherSessionId, now]
          );
        }
        const reportBody = `Path: ${first.path || ""}\nReason: ${first.reason}\nOther session: ${first.otherSessionId || ""}${first.otherTask ? `\nHolder task: ${first.otherTask}` : ""}${first.otherIntent ? `\nIntent: ${first.otherIntent}` : ""}`;
        db.run(
          `INSERT INTO room_messages (room_id, from_id, kind, title, body, refs_json, ts, injection_blocked, injection_findings_json)
           VALUES (?, ?, 'conflict_report', ?, ?, ?, ?, 0, '[]')`,
          [roomId, sessionId, topic, reportBody, JSON.stringify(first.path ? [first.path] : []), now]
        );
        const existingAlert = db.get(
          "SELECT id FROM remote_alerts WHERE kind = 'conflict' AND status = 'open' AND title = ? LIMIT 1",
          [topic]
        );
        if (!existingAlert) {
          db.run(
            `INSERT INTO remote_alerts (kind, severity, session_id, title, body, payload_json, status, created_at)
             VALUES ('conflict', 'high', ?, ?, ?, ?, 'open', ?)`,
            [
              sessionId,
              topic,
              reportBody,
              JSON.stringify({
                path: first.path || "",
                sessionId,
                otherSessionId: first.otherSessionId || "",
                roomId,
              }),
              now,
            ]
          );
        }
      });
    }
    first.conflictRoomId = roomId;
  }

  return conflicts;
}

export async function listEvents(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const conditions = [];
  const args = [];

  if (params.sessionId) {
    conditions.push("fe.session_id = ?");
    args.push(validateSessionId(params.sessionId));
  }
  if (params.projectRoot) {
    conditions.push("a.project_root = ?");
    args.push(normalizeBoardPath(params.projectRoot));
  }
  if (params.path) {
    conditions.push("fe.path = ?");
    args.push(normalizeBoardPath(params.path));
  }
  if (params.eventType) {
    conditions.push("fe.event_type = ?");
    args.push(String(params.eventType).trim());
  }
  if (Number.isFinite(params.since)) {
    conditions.push("fe.ts >= ?");
    args.push(params.since);
  }

  const limit = clampInt(params.limit, 1, 500, 100);
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  args.push(limit);

  return db.all(
    `SELECT fe.*, a.harness, a.project_root, a.task
     FROM file_events fe
     JOIN agents a ON a.session_id = fe.session_id
     ${whereSql}
     ORDER BY fe.ts DESC, fe.id DESC
     LIMIT ?`,
    args
  );
}

function normalizePlannedVsActualInput(arg) {
  if (typeof arg !== "string") return arg || {};
  const trimmed = arg.trim();
  if (!trimmed) return {};
  const looksLikePath =
    path.isAbsolute(trimmed) ||
    trimmed.startsWith(".") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    fs.existsSync(trimmed);
  return looksLikePath ? { projectRoot: trimmed } : { sessionId: trimmed };
}

export async function getDriftReport(arg = {}, options = {}) {
  const params = normalizePlannedVsActualInput(arg);
  const db = await getAgentBoardDb(options);
  const activeOnly = Boolean(params.activeOnly ?? options.activeOnly);
  const rawEventLimit = params.eventLimit ?? options.eventLimit;
  const eventLimit = rawEventLimit === undefined ? 500 : clampInt(rawEventLimit, 0, 5000, 500);
  const rawClaimLimit = params.claimLimit ?? options.claimLimit;
  const claimLimit = rawClaimLimit === undefined ? 200 : clampInt(rawClaimLimit, 0, 5000, 200);
  const now = Number.isFinite(params.now ?? options.now) ? (params.now ?? options.now) : Date.now();
  const conditions = [];
  const args = [];

  if (params.sessionId) {
    conditions.push("a.session_id = ?");
    args.push(validateSessionId(params.sessionId));
  }
  if (params.projectRoot) {
    conditions.push("a.project_root = ?");
    args.push(normalizeBoardPath(params.projectRoot));
  }

  const claimConditions = [...conditions];
  const claimArgs = [...args];
  if (activeOnly) {
    claimConditions.push("fc.kind IN ('planned', 'editing', 'pending_handoff')");
    claimConditions.push("fc.expires_at > ?");
    claimConditions.push("a.status NOT IN ('done', 'completed', 'stale', 'orphaned')");
    claimArgs.push(now);
  }
  const claimWhereSql = claimConditions.length > 0 ? `WHERE ${claimConditions.join(" AND ")}` : "";
  const claimRows = (
    claimLimit > 0
      ? db.all(
          `SELECT fc.session_id, fc.path, fc.kind, fc.intent, fc.scope, fc.mode, fc.base_hash, fc.worktree_root, fc.created_at, fc.expires_at, a.project_root
           FROM file_claims fc
           JOIN agents a ON a.session_id = fc.session_id
           ${claimWhereSql}
           ORDER BY fc.id DESC
           LIMIT ?`,
          [...claimArgs, claimLimit]
        ).reverse()
      : db.all(
          `SELECT fc.session_id, fc.path, fc.kind, fc.intent, fc.scope, fc.mode, fc.base_hash, fc.worktree_root, fc.created_at, fc.expires_at, a.project_root
           FROM file_claims fc
           JOIN agents a ON a.session_id = fc.session_id
           ${claimWhereSql}
           ORDER BY fc.created_at ASC`,
          claimArgs
        )
  );

  const eventConditions = [...conditions, "fe.event_type = 'file_op'"];
  const eventWhereSql = `WHERE ${eventConditions.join(" AND ")}`;
  const eventRows = (
    eventLimit > 0
      ? db.all(
          `SELECT fe.session_id, fe.path, fe.op, fe.origin, fe.sha_before, fe.sha_after, fe.ts, a.project_root
           FROM file_events fe
           JOIN agents a ON a.session_id = fe.session_id
           ${eventWhereSql}
           ORDER BY fe.id DESC
           LIMIT ?`,
          [...args, eventLimit]
        ).reverse()
      : db.all(
          `SELECT fe.session_id, fe.path, fe.op, fe.origin, fe.sha_before, fe.sha_after, fe.ts, a.project_root
           FROM file_events fe
           JOIN agents a ON a.session_id = fe.session_id
           ${eventWhereSql}
           ORDER BY fe.ts ASC, fe.id ASC`,
          args
        )
  );

  const effectiveRoot = params.projectRoot
    ? normalizeBoardPath(params.projectRoot)
    : claimRows[0]?.project_root || eventRows[0]?.project_root || "";
  const settings = await getSettings(effectiveRoot, options);
  const ignorePatterns = settings.ignore_patterns || DEFAULT_IGNORE_PATTERNS;

  const filteredEvents = eventRows.filter((e) => !isIgnoredPath(e.path, ignorePatterns, effectiveRoot));
  const plannedSet = new Set(claimRows.map((c) => c.path));
  const actualSet = new Set(filteredEvents.map((e) => e.path));

  const eventsBySession = new Map();
  const eventsByPath = new Map();
  for (const e of filteredEvents) {
    let sList = eventsBySession.get(e.session_id);
    if (!sList) {
      sList = [];
      eventsBySession.set(e.session_id, sList);
    }
    sList.push(e);
    let pList = eventsByPath.get(e.path);
    if (!pList) {
      pList = [];
      eventsByPath.set(e.path, pList);
    }
    pList.push(e);
  }

  const claimsBySession = new Map();
  for (const c of claimRows) {
    let sList = claimsBySession.get(c.session_id);
    if (!sList) {
      sList = [];
      claimsBySession.set(c.session_id, sList);
    }
    sList.push(c);
  }

  const matched = [];
  const matchedSet = new Set();
  const phantomClaims = [];
  const phantomSet = new Set();
  for (const c of claimRows) {
    const sessionEvents = eventsBySession.get(c.session_id) || [];
    const hasMatch = sessionEvents.some((e) => claimMatchesPath(c, e.path, effectiveRoot));
    if (hasMatch) {
      if (!matchedSet.has(c.path)) {
        matchedSet.add(c.path);
        matched.push(c.path);
      }
    } else if (!phantomSet.has(c.path)) {
      phantomSet.add(c.path);
      phantomClaims.push(c.path);
    }
  }

  const unclaimedEdits = [];
  const unclaimedSet = new Set();
  const toolGeneratedEdits = [];
  const toolGeneratedSet = new Set();
  for (const e of filteredEvents) {
    const sessionClaims = claimsBySession.get(e.session_id) || [];
    const isClaimed = sessionClaims.some((c) => claimMatchesPath(c, e.path, effectiveRoot));
    if (!isClaimed) {
      if (e.origin === "tool_generated") {
        if (!toolGeneratedSet.has(e.path)) {
          toolGeneratedSet.add(e.path);
          toolGeneratedEdits.push(e.path);
        }
      } else if (!unclaimedSet.has(e.path)) {
        unclaimedSet.add(e.path);
        unclaimedEdits.push(e.path);
      }
    }
  }

  const externalCollisions = [];
  for (const claim of claimRows) {
    if (!claim.base_hash) continue;
    const pathEvents = eventsByPath.get(claim.path) || [];
    const firstEdit = pathEvents.find((e) => e.ts >= claim.created_at && e.sha_before);
    if (!firstEdit) continue;
    if (firstEdit.sha_before !== claim.base_hash) {
      const priorAgentWrite = db.get(
        `SELECT id FROM file_events
         WHERE path = ? AND event_type = 'file_op' AND ts >= ? AND ts < ?
         LIMIT 1`,
        [claim.path, claim.created_at, firstEdit.ts]
      );
      if (!priorAgentWrite) {
        externalCollisions.push({
          path: claim.path,
          sessionId: claim.session_id,
          baseHash: claim.base_hash,
          preHash: firstEdit.sha_before,
          human_edited: true,
        });
      }
    }
  }

  const totalAgentActual = new Set(
    filteredEvents.filter((e) => e.origin !== "tool_generated").map((e) => e.path)
  ).size;
  const scopeCreepPercent =
    totalAgentActual > 0 ? Math.round((unclaimedEdits.length / totalAgentActual) * 100) : 0;
  const scopeCreep = scopeCreepPercent > settings.scope_creep_threshold_percent;

  return {
    planned: [...plannedSet],
    actual: [...actualSet],
    matched,
    untouchedPlanned: phantomClaims,
    unplannedEdits: unclaimedEdits,
    phantom_claim: phantomClaims,
    unclaimed_edit: unclaimedEdits,
    tool_generated: toolGeneratedEdits,
    external_collision: externalCollisions,
    scope_creep: scopeCreep,
    scopeCreepPercent,
    scopeCreepThresholdPercent: settings.scope_creep_threshold_percent,
    claims: claimRows,
    events: filteredEvents,
  };
}

export async function getPlannedVsActual(arg = {}, options = {}) {
  return getDriftReport(arg, options);
}

export async function writeLocalSnapshot(worktreeRootInput, options = {}) {
  const worktreeRoot = normalizeBoardPath(worktreeRootInput);
  const settings = await getSettings(worktreeRoot, options);
  if (!settings.write_local_markdown) {
    return { written: false, reason: "write_local_markdown_disabled" };
  }

  const agents = await listAgents({ projectRoot: worktreeRoot, now: options.now }, options);
  const events = await listEvents({ projectRoot: worktreeRoot, limit: 20 }, options);

  const lines = [
    "# Agent Board Snapshot",
    "",
    `Worktree: ${worktreeRoot}`,
    `Preset: ${settings.preset} | Policy: ${settings.conflict_policy}`,
    "",
    "## Active Agents",
  ];
  if (agents.length === 0) {
    lines.push("- None");
  } else {
    for (const a of agents) {
      lines.push(`- ${a.session_id} (${a.harness}, ${a.status}, branch: ${a.branch || "unknown"}) - ${a.task || "no task"}`);
      for (const c of a.claims || []) {
        lines.push(`  - [${c.mode}/${c.scope}] ${c.path} (${c.kind})`);
      }
    }
  }
  lines.push("", "## Recent Events");
  if (events.length === 0) {
    lines.push("- None");
  } else {
    for (const e of events) {
      lines.push(`- ${e.session_id}: ${e.op} ${e.path} (${e.origin || "agent_direct"})`);
    }
  }

  const dirPath = path.join(worktreeRoot, ".9router");
  const mdPath = path.join(dirPath, "AGENT_BOARD.md");
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(mdPath, `${lines.join("\n")}\n`, "utf8");

  const gitCtx = resolveGitContext(worktreeRoot);
  const excludeCandidates = [];
  if (gitCtx?.repo_root) {
    excludeCandidates.push(path.join(gitCtx.repo_root, "info", "exclude"));
  }
  excludeCandidates.push(path.join(worktreeRoot, ".git", "info", "exclude"));

  let excludedUpdated = false;
  for (const excludePath of excludeCandidates) {
    const infoDir = path.dirname(excludePath);
    if (fs.existsSync(infoDir) || fs.existsSync(path.dirname(infoDir))) {
      fs.mkdirSync(infoDir, { recursive: true });
      const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
      const entries = existing.split(/\r?\n/).map((l) => l.trim());
      if (!entries.includes(".9router/")) {
        const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
        fs.writeFileSync(excludePath, `${existing}${prefix}.9router/\n`, "utf8");
      }
      excludedUpdated = true;
      break;
    }
  }

  return { written: true, path: mdPath, excludeUpdated: excludedUpdated };
}

export function readAntigravityLeases(customDbPath = null, options = {}) {
  const env = options.env || process.env;
  const dbPath = customDbPath ? path.resolve(customDbPath) : resolveHarnessPaths(env).turnQueueDbPath;
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { exists: false, path: dbPath || "", leases: [] };
  }

  let db = null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resource_leases'")
      .get();
    if (!hasTable) {
      return { exists: true, path: dbPath, leases: [] };
    }
    const rows = db
      .prepare(
        `SELECT resource_id, holder_agent_id, priority_tier, fencing_token, acquired_at, expires_at
         FROM resource_leases
         ORDER BY acquired_at DESC
         LIMIT 50`
      )
      .all();
    const leases = rows.map((r) => ({
      resourceId: redactSecrets(String(r.resource_id || "")),
      holderAgentId: redactSecrets(String(r.holder_agent_id || "")),
      priorityTier: Number(r.priority_tier || 0),
      fencingToken: Number(r.fencing_token || 0),
      acquiredAt: r.acquired_at ?? null,
      expiresAt: r.expires_at ?? null,
    }));
    return { exists: true, path: dbPath, leases };
  } catch {
    return { exists: false, path: dbPath, leases: [] };
  } finally {
    try {
      if (db) db.close();
    } catch {}
  }
}

const VALID_CHRONOS_VERIFIED_RESULTS = new Set(["pass", "fail", "partial"]);
const MAX_CHRONOS_FEEDBACK_ROWS = 1000;
const DEFAULT_CHRONOS_MIN_SESSIONS = 3;
const DEFAULT_CHRONOS_RECOMMENDATION_LIMIT = 10;
const MAX_CHRONOS_RECOMMENDATION_LIMIT = 50;

export function isChronosEnabled(options = {}) {
  const env = options.env || process.env;
  return String(env?.CHRONOS_ENABLED || "").trim() === "1";
}

export function isChronosAutoRouteEnabled(options = {}) {
  if (options.autoRoute === true) return true;
  const env = options.env || process.env;
  return String(env?.CHRONOS_AUTO_ROUTE || "").trim() === "1";
}

function parseBoundedPagination(params = {}, maxLimit = 100, defaultLimit = 20) {
  let limit = defaultLimit;
  if (params.limit !== undefined && params.limit !== null && params.limit !== "") {
    const num = Number(params.limit);
    if (!Number.isInteger(num) || num < 1 || num > maxLimit) {
      throw createError(`limit must be an integer between 1 and ${maxLimit}`, 400);
    }
    limit = num;
  }

  let offset = 0;
  if (params.offset !== undefined && params.offset !== null && params.offset !== "") {
    const num = Number(params.offset);
    if (!Number.isInteger(num) || num < 0 || num > 10000) {
      throw createError("offset must be an integer between 0 and 10000", 400);
    }
    offset = num;
  }

  return { limit, offset };
}

function sanitizeRecorderSession(row) {
  return {
    sessionId: row.session_id,
    harness: row.harness || "other",
    model: redactSecrets(String(row.model || "")),
    status: row.status || "unknown",
    branch: redactSecrets(String(row.branch || "")),
    startedAt: Number(row.started_at || 0),
    lastHeartbeat: Number(row.last_heartbeat || 0),
    eventCount: Number(row.file_event_count || 0) + Number(row.audit_event_count || 0),
    fileEventCount: Number(row.file_event_count || 0),
    auditEventCount: Number(row.audit_event_count || 0),
  };
}

function resolveChronosEventsPath(options = {}) {
  if (typeof options.chronosEventsPath === "string" && options.chronosEventsPath.trim()) {
    return path.resolve(options.chronosEventsPath.trim());
  }
  const env = options.env || process.env;
  if (typeof env?.NINEROUTER_SHADOW_ROOT === "string" && env.NINEROUTER_SHADOW_ROOT.trim()) {
    return path.join(path.resolve(env.NINEROUTER_SHADOW_ROOT.trim()), "chronos-events.jsonl");
  }
  if (typeof env?.NINEROUTER_DATA_DIR === "string" && env.NINEROUTER_DATA_DIR.trim()) {
    return path.join(path.resolve(env.NINEROUTER_DATA_DIR.trim()), "chronos-events.jsonl");
  }
  const { routerDataDir } = resolveHarnessPaths(env);
  const baseDir = routerDataDir || path.join(env?.HOME || os.homedir(), ".9router");
  return path.join(baseDir, "chronos-events.jsonl");
}

function readChronosHookEvents(sessionIdFilter = null, options = {}) {
  if (!isChronosEnabled(options)) return [];
  const eventsPath = resolveChronosEventsPath(options);
  let st;
  try {
    st = fs.lstatSync(eventsPath);
  } catch {
    return [];
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 2 * 1024 * 1024) {
    return [];
  }
  let raw = "";
  try {
    raw = fs.readFileSync(eventsPath, "utf8");
  } catch {
    return [];
  }
  const results = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const sid = typeof parsed.sessionId === "string" ? parsed.sessionId.trim() : "";
    if (!sid) continue;
    if (sessionIdFilter && sid !== sessionIdFilter) continue;
    const parsedTs = Date.parse(String(parsed.ts || ""));
    const ts = Number.isFinite(parsedTs) ? parsedTs : (Number.isFinite(Number(parsed.ts)) ? Number(parsed.ts) : 0);
    const targets = Array.isArray(parsed.targets)
      ? parsed.targets.slice(0, 10).map((t) => redactSecrets(String(t || ""))).filter(Boolean)
      : [];
    const casSnapshots = Array.isArray(parsed.casSnapshots)
      ? parsed.casSnapshots
          .slice(0, 10)
          .filter((c) => c && typeof c.path === "string" && typeof c.sha256 === "string")
          .map((c) => ({ path: redactSecrets(c.path), sha256: String(c.sha256).slice(0, 64) }))
      : undefined;
    results.push({
      sessionId: sid,
      harness: String(parsed.harness || "other"),
      kind: `hook_${String(parsed.op || "op")}`,
      ts,
      tool: redactSecrets(String(parsed.tool || "")),
      op: String(parsed.op || "unknown"),
      ...(targets[0] ? { path: targets[0] } : {}),
      ...(targets.length > 0 ? { targets } : {}),
      ...(parsed.shellEffect ? { shellEffect: String(parsed.shellEffect) } : {}),
      ...(casSnapshots && casSnapshots.length > 0 ? { casSnapshots } : {}),
      turnSeq: Number.isInteger(parsed.turnSeq ?? parsed.turn_seq) ? (parsed.turnSeq ?? parsed.turn_seq) : null,
      traceId: (parsed.traceId ?? parsed.trace_id) ? redactSecrets(String(parsed.traceId ?? parsed.trace_id)) : null,
      causalParentId: (parsed.causalParentId ?? parsed.causal_parent_id) ? redactSecrets(String(parsed.causalParentId ?? parsed.causal_parent_id)) : null,
      source: "hook",
    });
  }
  return results;
}

export async function listFlightRecorderSessions(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const { limit, offset } = parseBoundedPagination(params, 100, 20);
  const rows = db.all(
    `SELECT a.session_id, a.harness, a.model, a.status, a.branch, a.started_at, a.last_heartbeat,
            (SELECT COUNT(*) FROM file_events fe WHERE fe.session_id = a.session_id) AS file_event_count,
            (SELECT COUNT(*) FROM audit_events ae WHERE ae.session_id = a.session_id) AS audit_event_count
     FROM agents a
     ORDER BY a.last_heartbeat DESC, a.started_at DESC`
  );
  const sessions = rows.map(sanitizeRecorderSession);
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));

  const hookEvents = readChronosHookEvents(null, options);
  for (const evt of hookEvents) {
    let existing = byId.get(evt.sessionId);
    if (!existing) {
      existing = {
        sessionId: evt.sessionId,
        harness: evt.harness || "other",
        model: "",
        status: "hook_only",
        branch: "",
        startedAt: evt.ts || 0,
        lastHeartbeat: evt.ts || 0,
        eventCount: 0,
        fileEventCount: 0,
        auditEventCount: 0,
        hookEventCount: 0,
      };
      byId.set(evt.sessionId, existing);
      sessions.push(existing);
    }
    existing.hookEventCount = (existing.hookEventCount || 0) + 1;
    existing.eventCount += 1;
    if (evt.ts > existing.lastHeartbeat) existing.lastHeartbeat = evt.ts;
    if (!existing.startedAt || (evt.ts > 0 && evt.ts < existing.startedAt)) existing.startedAt = evt.ts;
  }

  sessions.sort((a, b) => (b.lastHeartbeat - a.lastHeartbeat) || (b.startedAt - a.startedAt));
  const total = sessions.length;
  const sliced = sessions.slice(offset, offset + limit);
  return {
    sessions: sliced,
    total,
    limit,
    offset,
    hasMore: offset + sliced.length < total,
  };
}

function readGatewayWindow(sessionId, size, options) {
  const env = options.env || process.env;
  const file = env.NINEROUTER_PROMPT_DB_PATH || path.join(env.HOME || os.homedir(), ".9router", "prompt-history.sqlite");
  if (!isChronosEnabled(options) || !fs.existsSync(file)) return { count: 0, events: [] };
  let db;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(file, { readOnly: true });
    const { count } = db.prepare("SELECT COUNT(*) AS count FROM chronos_traces WHERE session_id = ?").get(sessionId);
    let events;
    try {
      events = db.prepare(`SELECT created_at AS ts, trace_id AS traceId, turn_seq AS turnSeq, causal_parent_id AS causalParentId
        FROM chronos_traces WHERE session_id = ? ORDER BY created_at, trace_id LIMIT ?`).all(sessionId, size);
    } catch {
      events = db.prepare(`SELECT created_at AS ts, trace_id AS traceId, turn_seq AS turnSeq, NULL AS causalParentId
        FROM chronos_traces WHERE session_id = ? ORDER BY created_at, trace_id LIMIT ?`).all(sessionId, size);
    }
    return {
      count,
      events: events.map((row) => ({
        ts: row.ts,
        traceId: row.traceId,
        turnSeq: row.turnSeq,
        ...(row.causalParentId ? { causalParentId: redactSecrets(String(row.causalParentId)) } : {}),
        kind: "llm_request",
        source: "gateway",
      })),
    };
  } catch {
    return { count: 0, events: [] };
  } finally {
    db?.close();
  }
}

export async function getFlightRecorderTimeline(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(params.sessionId);
  const { limit, offset } = parseBoundedPagination(params, 200, 50);

  const agent = db.get(
    "SELECT session_id, harness, model, status, branch, started_at, last_heartbeat FROM agents WHERE session_id = ?",
    [sessionId]
  );

  const rows = db.all(
    `SELECT src, id, event_type, op, path, lines_changed, turn_seq, trace_id, causal_parent_id, ts
     FROM (
       SELECT 'file' AS src, id, event_type, op, path, lines_changed, turn_seq, trace_id, causal_parent_id, ts
       FROM file_events
       WHERE session_id = ?
       UNION ALL
       SELECT 'audit' AS src, id, action AS event_type, '' AS op, '' AS path, 0 AS lines_changed, turn_seq, trace_id, causal_parent_id, ts
       FROM audit_events
       WHERE session_id = ?
     )
     ORDER BY ts ASC, id ASC`,
    [sessionId, sessionId]
  );

  const dbEvents = rows.map((row) => {
    const turnSeq = Number.isInteger(row.turn_seq) ? row.turn_seq : null;
    const traceId = row.trace_id ? redactSecrets(String(row.trace_id)) : null;
    const causalParentId = row.causal_parent_id ? redactSecrets(String(row.causal_parent_id)) : null;
    if (row.src === "file") {
      const kind = row.event_type === "read_pin_stale" ? "read_pin_stale" : `file_${row.op || "op"}`;
      const evt = {
        kind,
        ts: Number(row.ts),
        turnSeq,
        traceId,
        ...(causalParentId ? { causalParentId } : {}),
      };
      if (row.path) evt.path = redactSecrets(String(row.path));
      evt.linesChanged = Number(row.lines_changed || 0);
      return evt;
    }
    return {
      kind: `audit_${row.event_type || "event"}`,
      ts: Number(row.ts),
      turnSeq,
      traceId,
      ...(causalParentId ? { causalParentId } : {}),
    };
  });

  const hookEvents = readChronosHookEvents(sessionId, options).map(({ sessionId: _sid, harness: _h, ...rest }) => rest);
  const gateway = readGatewayWindow(sessionId, offset + limit, options);
  const allEvents = [...dbEvents, ...hookEvents, ...gateway.events].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  const total = dbEvents.length + hookEvents.length + gateway.count;

  if (!agent && total === 0) {
    return {
      exists: false,
      sessionId,
      events: [],
      partial: true,
      missingEvidence: ["session_not_found"],
      total: 0,
      limit,
      offset,
      hasMore: false,
    };
  }

  const events = allEvents.slice(offset, offset + limit);

  const missingEvidence = [];
  if (!agent) missingEvidence.push("agent_record");
  if (total === 0) missingEvidence.push("events");
  if (events.some((e) => e.turnSeq === null)) missingEvidence.push("turn_seq");
  if (events.some((e) => e.traceId === null)) missingEvidence.push("trace_id");
  if (offset > 0 || offset + events.length < total) missingEvidence.push("pagination_window");

  return {
    exists: true,
    sessionId,
    events,
    partial: missingEvidence.length > 0,
    missingEvidence,
    total,
    limit,
    offset,
    hasMore: offset + events.length < total,
  };
}

export async function getFlightRecorderBundle(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(params.sessionId);
  const timeline = await getFlightRecorderTimeline({ sessionId, limit: 200, offset: 0 }, options);
  if (!timeline.exists) {
    return {
      exists: false,
      sessionId,
      missingEvidence: timeline.missingEvidence,
    };
  }

  const agentRow = db.get(
    `SELECT a.session_id, a.harness, a.model, a.status, a.branch, a.started_at, a.last_heartbeat,
            (SELECT COUNT(*) FROM file_events fe WHERE fe.session_id = a.session_id) AS file_event_count,
            (SELECT COUNT(*) FROM audit_events ae WHERE ae.session_id = a.session_id) AS audit_event_count
     FROM agents a
     WHERE a.session_id = ?`,
    [sessionId]
  );

  const claimRows = db.all(
    `SELECT path, kind, scope, mode, created_at, expires_at
     FROM file_claims
     WHERE session_id = ?
     ORDER BY created_at ASC
     LIMIT 200`,
    [sessionId]
  );

  const claims = claimRows.map((c) => ({
    path: redactSecrets(String(c.path || "")),
    kind: c.kind || "planned",
    scope: c.scope || "file",
    mode: c.mode || "exclusive",
    createdAt: Number(c.created_at || 0),
    expiresAt: Number(c.expires_at || 0),
  }));

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  return {
    exists: true,
    schemaVersion: "1.0",
    generatedAt: now,
    sessionId,
    session: agentRow ? sanitizeRecorderSession(agentRow) : null,
    claims,
    events: timeline.events,
    partial: timeline.partial,
    missingEvidence: timeline.missingEvidence,
    redacted: true,
  };
}

function normalizeTaskContext(raw) {
  if (raw === undefined || raw === null) return "";
  return clampText(String(raw), 64).toLowerCase().replace(/\s+/g, "-");
}

export async function recordChronosFeedback(input = {}, options = {}) {
  if (!isChronosEnabled(options)) {
    return { recorded: false, reason: "chronos_disabled" };
  }
  const db = await getAgentBoardDb(options);
  const sessionId = validateSessionId(input.sessionId);
  const model = clampText(input.model || "", 120);
  if (!model) {
    throw createError("model is required", 400);
  }
  const verifiedResult = typeof input.verifiedResult === "string" ? input.verifiedResult.trim().toLowerCase() : "";
  if (!VALID_CHRONOS_VERIFIED_RESULTS.has(verifiedResult)) {
    throw createError("Explicit verifiedResult (pass|fail|partial) is required; rewind alone is not evidence of model failure", 400);
  }
  const rewindObserved = input.rewind === true ? 1 : 0;
  const taskContext = normalizeTaskContext(input.taskContext);
  const ts = Number.isFinite(input.ts ?? options.now) ? (input.ts ?? options.now) : Date.now();
  const { traceId, turnSeq, causalParentId } = extractOptionalCausalFields(input);

  const res = db.run(
    `INSERT INTO chronos_feedback (session_id, model, verified_result, rewind_observed, task_context, ts, trace_id, turn_seq, causal_parent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, model, verifiedResult, rewindObserved, taskContext, ts, traceId, turnSeq, causalParentId]
  );

  db.run(
    `DELETE FROM chronos_feedback
     WHERE id NOT IN (SELECT id FROM chronos_feedback ORDER BY id DESC LIMIT ?)`,
    [MAX_CHRONOS_FEEDBACK_ROWS]
  );

  return {
    recorded: true,
    id: Number(res.lastInsertRowid),
    sessionId,
    model,
    verifiedResult,
    rewindObserved: Boolean(rewindObserved),
    taskContext: taskContext || null,
    traceId,
    turnSeq,
    causalParentId,
    ts,
  };
}

export async function listChronosFeedback(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const { limit, offset } = parseBoundedPagination(params, 100, 20);
  const conditions = [];
  const args = [];
  if (params.sessionId) {
    conditions.push("session_id = ?");
    args.push(validateSessionId(params.sessionId));
  }
  const taskContext = normalizeTaskContext(params.taskContext);
  if (taskContext) {
    conditions.push("task_context = ?");
    args.push(taskContext);
  }
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.all(
    `SELECT id, session_id, model, verified_result, rewind_observed, task_context, ts
     FROM chronos_feedback
     ${whereSql}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [...args, limit, offset]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    sessionId: r.session_id,
    model: redactSecrets(String(r.model || "")),
    verifiedResult: r.verified_result,
    rewindObserved: Boolean(r.rewind_observed),
    taskContext: r.task_context ? String(r.task_context) : null,
    ts: Number(r.ts),
  }));
}

export async function getChronosRecommendations(params = {}, options = {}) {
  let minSessions = DEFAULT_CHRONOS_MIN_SESSIONS;
  if (params.minSessions !== undefined && params.minSessions !== null && params.minSessions !== "") {
    const num = Number(params.minSessions);
    if (!Number.isInteger(num) || num < 1 || num > 100) {
      throw createError("minSessions must be an integer between 1 and 100", 400);
    }
    minSessions = num;
  }
  const { limit } = parseBoundedPagination(
    { limit: params.limit },
    MAX_CHRONOS_RECOMMENDATION_LIMIT,
    DEFAULT_CHRONOS_RECOMMENDATION_LIMIT
  );
  const taskContext = normalizeTaskContext(params.taskContext);

  if (!isChronosEnabled(options)) {
    return {
      enabled: false,
      unavailable: true,
      advisoryOnly: true,
      scope: taskContext ? "task_context" : "aggregate",
      isAggregate: !taskContext,
      taskContext: taskContext || null,
      minSessions,
      recommendedModel: null,
      status: "unavailable",
      reason: "chronos_disabled",
      totalCandidates: 0,
      totalDistinctSessions: 0,
      limit,
      truncated: false,
      candidates: [],
    };
  }

  const db = await getAgentBoardDb(options);
  const conditions = [];
  const args = [];
  if (taskContext) {
    conditions.push("task_context = ?");
    args.push(taskContext);
  }
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.all(
    `SELECT session_id, model, verified_result
     FROM chronos_feedback
     ${whereSql}
     ORDER BY ts DESC, id DESC`,
    args
  );

  const dedupedVotes = new Map();
  const distinctSessionSet = new Set();
  for (const row of rows) {
    const sessionId = typeof row.session_id === "string" ? row.session_id.trim() : "";
    const model = redactSecrets(String(row.model || "").trim());
    const verifiedResult = typeof row.verified_result === "string" ? row.verified_result.trim().toLowerCase() : "";
    if (!sessionId || !model || !VALID_CHRONOS_VERIFIED_RESULTS.has(verifiedResult)) continue;
    const voteKey = `${sessionId}\0${model}`;
    if (dedupedVotes.has(voteKey)) continue;
    dedupedVotes.set(voteKey, { sessionId, model, verifiedResult });
    distinctSessionSet.add(sessionId);
  }

  const byModel = new Map();
  for (const vote of dedupedVotes.values()) {
    let entry = byModel.get(vote.model);
    if (!entry) {
      entry = {
        model: vote.model,
        distinctSessions: 0,
        passCount: 0,
        partialCount: 0,
        failCount: 0,
      };
      byModel.set(vote.model, entry);
    }
    entry.distinctSessions += 1;
    if (vote.verifiedResult === "pass") entry.passCount += 1;
    else if (vote.verifiedResult === "partial") entry.partialCount += 1;
    else entry.failCount += 1;
  }

  const allCandidates = Array.from(byModel.values()).map((entry) => {
    const score = Math.round(((entry.passCount + entry.partialCount * 0.5) / entry.distinctSessions) * 10000) / 10000;
    const passRate = Math.round((entry.passCount / entry.distinctSessions) * 10000) / 10000;
    return {
      model: entry.model,
      distinctSessions: entry.distinctSessions,
      passCount: entry.passCount,
      partialCount: entry.partialCount,
      failCount: entry.failCount,
      score,
      passRate,
      eligible: entry.distinctSessions >= minSessions,
    };
  });

  allCandidates.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    if (b.distinctSessions !== a.distinctSessions) return b.distinctSessions - a.distinctSessions;
    return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
  });

  const eligibleCandidates = allCandidates.filter((c) => c.eligible);
  let recommendedModel = null;
  let status = "no_recommendation";
  let reason = "no_feedback";

  if (allCandidates.length === 0) {
    reason = "no_feedback";
  } else if (eligibleCandidates.length === 0) {
    reason = "insufficient_distinct_sessions";
  } else if (eligibleCandidates[0].score <= 0) {
    reason = "no_passing_candidate";
  } else if (
    eligibleCandidates.length > 1 &&
    eligibleCandidates[1].score === eligibleCandidates[0].score &&
    eligibleCandidates[1].passRate === eligibleCandidates[0].passRate &&
    eligibleCandidates[1].distinctSessions === eligibleCandidates[0].distinctSessions
  ) {
    reason = "tie_between_top_candidates";
  } else {
    recommendedModel = eligibleCandidates[0].model;
    status = "recommended";
    reason = "highest_verified_score";
  }

  return {
    enabled: true,
    advisoryOnly: true,
    scope: taskContext ? "task_context" : "aggregate",
    isAggregate: !taskContext,
    taskContext: taskContext || null,
    minSessions,
    recommendedModel,
    status,
    reason,
    totalCandidates: allCandidates.length,
    totalDistinctSessions: distinctSessionSet.size,
    limit,
    truncated: allCandidates.length > limit,
    candidates: allCandidates.slice(0, limit),
  };
}

function toCanonicalChronosModel(modelStr) {
  const trimmed = String(modelStr || "").trim();
  if (!trimmed) return "";
  const { model: clean } = stripModelContextMarker(trimmed);
  const parsed = parseModel(clean);
  if (parsed?.provider && parsed?.model) {
    return `${parsed.provider}/${parsed.model}`.toLowerCase();
  }
  return clean.toLowerCase();
}

export async function applyChronosComboWeights(models, params = {}, options = {}) {
  if (!Array.isArray(models) || models.length <= 1) return models;
  if (!isChronosEnabled(options) || !isChronosAutoRouteEnabled(options)) return models;

  try {
    const rec = await getChronosRecommendations(
      {
        taskContext: params.taskContext,
        minSessions: params.minSessions,
        limit: MAX_CHRONOS_RECOMMENDATION_LIMIT,
      },
      options
    );
    if (!rec || rec.unavailable || !Array.isArray(rec.candidates) || rec.candidates.length === 0) {
      return models;
    }

    const exactMap = new Map();
    const canonicalMap = new Map();
    for (const candidate of rec.candidates) {
      if (!candidate?.eligible || Number(candidate.score) < 0.5) continue;
      if (typeof candidate.model === "string" && candidate.model) {
        if (!exactMap.has(candidate.model)) exactMap.set(candidate.model, candidate);
        const canonical = toCanonicalChronosModel(candidate.model);
        if (canonical && !canonicalMap.has(canonical)) canonicalMap.set(canonical, candidate);
      }
    }

    if (exactMap.size === 0 && canonicalMap.size === 0) return models;

    const promoted = [];
    const remaining = [];
    models.forEach((entry, idx) => {
      const modelName = typeof entry === "string" ? entry : (typeof entry?.model === "string" ? entry.model : "");
      const candidate = modelName
        ? (exactMap.get(modelName) || canonicalMap.get(toCanonicalChronosModel(modelName)))
        : null;
      if (candidate) {
        promoted.push({ entry, idx, candidate });
      } else {
        remaining.push(entry);
      }
    });

    if (promoted.length === 0) return models;

    promoted.sort((a, b) => {
      if (b.candidate.score !== a.candidate.score) return b.candidate.score - a.candidate.score;
      if (b.candidate.passRate !== a.candidate.passRate) return b.candidate.passRate - a.candidate.passRate;
      if (b.candidate.distinctSessions !== a.candidate.distinctSessions) {
        return b.candidate.distinctSessions - a.candidate.distinctSessions;
      }
      return a.idx - b.idx;
    });

    return [...promoted.map((item) => item.entry), ...remaining];
  } catch {
    return models;
  }
}
