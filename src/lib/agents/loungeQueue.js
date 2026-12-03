import crypto from "node:crypto";
import { getAgentBoardDb } from "./agentBoard.js";

const DEFAULT_LEASE_MS = 15 * 60_000;
const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 24 * 60 * 60_000;
const initializedQueueDbs = new WeakSet();

function resolveLeaseMs(raw) {
  if (raw === undefined || raw === null) return DEFAULT_LEASE_MS;
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_LEASE_MS;
  return Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, Math.trunc(num)));
}

async function getQueueDb(options = {}) {
  const db = await getAgentBoardDb(options);
  if (!initializedQueueDbs.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_queue (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT DEFAULT '',
        project_root TEXT DEFAULT '',
        priority INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        assigned_agent TEXT DEFAULT NULL,
        allowed_dirs_json TEXT DEFAULT '[]',
        payload_json TEXT DEFAULT '{}',
        result_json TEXT DEFAULT NULL,
        error TEXT DEFAULT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        claimed_at TEXT DEFAULT NULL,
        claimed_expires_at INTEGER DEFAULT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        completed_at TEXT DEFAULT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_queue_status_priority
        ON task_queue(status, priority DESC, created_at ASC);
    `);
    const cols = db.all("PRAGMA table_info(task_queue)");
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("claimed_expires_at")) {
      db.exec("ALTER TABLE task_queue ADD COLUMN claimed_expires_at INTEGER DEFAULT NULL");
    }
    if (!colNames.has("attempt_count")) {
      db.exec("ALTER TABLE task_queue ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0");
    }
    initializedQueueDbs.add(db);
  }
  return db;
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    description: row.description || "",
    projectRoot: row.project_root || "",
    priority: Number(row.priority || 0),
    status: row.status,
    assignedAgent: row.assigned_agent || null,
    allowedDirs: safeJsonParse(row.allowed_dirs_json, []),
    payload: safeJsonParse(row.payload_json, {}),
    result: safeJsonParse(row.result_json, null),
    error: row.error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    claimedAt: row.claimed_at || null,
    claimedExpiresAt: row.claimed_expires_at != null ? Number(row.claimed_expires_at) : null,
    attemptCount: Number(row.attempt_count || 0),
    completedAt: row.completed_at || null,
  };
}

export async function enqueueLoungeTask(input = {}, options = {}) {
  const mergedOpts = input?.dbPath ? { ...options, dbPath: input.dbPath } : options;
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) {
    throw new Error("Task title is required");
  }
  const now = new Date().toISOString();
  const id = typeof input.id === "string" && input.id.trim()
    ? input.id.trim()
    : crypto.randomUUID();
  const description = typeof input.description === "string" ? input.description : "";
  const projectRoot = typeof input.projectRoot === "string" ? input.projectRoot : "";
  const priority = Number.isFinite(Number(input.priority)) ? Number(input.priority) : 0;
  const allowedDirs = Array.isArray(input.allowedDirs) ? input.allowedDirs : [];
  const payload = input.payload && typeof input.payload === "object" ? input.payload : {};

  const db = await getQueueDb(mergedOpts);
  db.run(
    `INSERT INTO task_queue (
      id, title, description, project_root, priority, status,
      allowed_dirs_json, payload_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    [
      id,
      title,
      description,
      projectRoot,
      priority,
      JSON.stringify(allowedDirs),
      JSON.stringify(payload),
      now,
      now,
    ]
  );
  const row = db.get("SELECT * FROM task_queue WHERE id = ?", [id]);
  return mapRow(row);
}

export async function listLoungeQueue(filters = {}, options = {}) {
  const mergedOpts = filters?.dbPath ? { ...options, dbPath: filters.dbPath } : options;
  const db = await getQueueDb(mergedOpts);
  const clauses = [];
  const params = [];
  if (typeof filters?.status === "string" && filters.status.trim()) {
    clauses.push("status = ?");
    params.push(filters.status.trim());
  }
  if (typeof filters?.projectRoot === "string" && filters.projectRoot.trim()) {
    clauses.push("project_root = ?");
    params.push(filters.projectRoot.trim());
  }
  if (typeof filters?.assignedAgent === "string" && filters.assignedAgent.trim()) {
    clauses.push("assigned_agent = ?");
    params.push(filters.assignedAgent.trim());
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.all(
    `SELECT * FROM task_queue ${where} ORDER BY priority DESC, created_at ASC, rowid ASC`,
    params
  );
  return rows.map(mapRow);
}

export async function claimNextLoungeTask({
  dbPath,
  agentId,
  projectRoot,
  verifyFastPassed,
  leaseMs,
  now: nowInput,
} = {}, options = {}) {
  if (verifyFastPassed === false) {
    return {
      claimed: false,
      paused: true,
      reason: "verify_fast_failed",
      task: null,
    };
  }

  const effectiveDbPath = options?.dbPath ?? dbPath;
  const db = await getQueueDb({ ...options, dbPath: effectiveDbPath });
  const rawNow = nowInput ?? options?.now;
  const nowMs = typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const effectiveLeaseMs = resolveLeaseMs(leaseMs ?? options?.leaseMs);
  const expiresAt = nowMs + effectiveLeaseMs;

  return db.transaction(() => {
    db.run(
      `UPDATE task_queue
       SET status = 'pending', assigned_agent = NULL, claimed_at = NULL, claimed_expires_at = NULL, updated_at = ?
       WHERE status = 'claimed' AND claimed_expires_at IS NOT NULL AND claimed_expires_at <= ?`,
      [nowIso, nowMs]
    );

    const whereParts = ["status = 'pending'"];
    const params = [];
    if (typeof projectRoot === "string" && projectRoot.trim()) {
      whereParts.push("project_root = ?");
      params.push(projectRoot.trim());
    }
    const candidate = db.get(
      `SELECT * FROM task_queue
       WHERE ${whereParts.join(" AND ")}
       ORDER BY priority DESC, created_at ASC, rowid ASC
       LIMIT 1`,
      params
    );

    if (!candidate) {
      return {
        claimed: false,
        paused: false,
        reason: "empty_queue",
        task: null,
      };
    }

    const effectiveAgent = typeof agentId === "string" && agentId.trim() ? agentId.trim() : null;
    db.run(
      `UPDATE task_queue
       SET status = 'claimed', assigned_agent = ?, claimed_at = ?, claimed_expires_at = ?, attempt_count = attempt_count + 1, updated_at = ?
       WHERE id = ?`,
      [effectiveAgent, nowIso, expiresAt, nowIso, candidate.id]
    );

    const claimedTask = mapRow(db.get("SELECT * FROM task_queue WHERE id = ?", [candidate.id]));
    return {
      claimed: true,
      paused: false,
      reason: null,
      task: claimedTask,
    };
  });
}

export async function renewLoungeTask(taskIdOrInput, opts = {}, options = {}) {
  const isObj = taskIdOrInput && typeof taskIdOrInput === "object";
  const taskId = isObj ? taskIdOrInput.taskId || taskIdOrInput.id : taskIdOrInput;
  const agentId = isObj ? taskIdOrInput.agentId : opts?.agentId;
  const rawLeaseMs = isObj ? taskIdOrInput.leaseMs : opts?.leaseMs;
  const rawNow = isObj ? taskIdOrInput.now : opts?.now;
  const mergedOpts = isObj && taskIdOrInput.dbPath ? { ...options, dbPath: taskIdOrInput.dbPath } : options;

  if (typeof taskId !== "string" || !taskId.trim()) {
    throw new Error("Task id is required");
  }

  const id = taskId.trim();
  const nowMs = typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = nowMs + resolveLeaseMs(rawLeaseMs);
  const effectiveAgent = typeof agentId === "string" && agentId.trim() ? agentId.trim() : null;
  const db = await getQueueDb(mergedOpts);

  return db.transaction(() => {
    const existing = db.get("SELECT * FROM task_queue WHERE id = ?", [id]);
    if (!existing) return null;
    if (existing.status !== "claimed") {
      throw new Error(`Invalid task state transition: cannot renew ${existing.status} task`);
    }
    if (effectiveAgent && existing.assigned_agent && existing.assigned_agent !== effectiveAgent) {
      throw new Error("Task is claimed by another agent");
    }
    if (existing.claimed_expires_at != null && Number(existing.claimed_expires_at) <= nowMs) {
      throw new Error("Task claim lease has expired");
    }
    db.run(
      `UPDATE task_queue
       SET claimed_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'claimed'`,
      [expiresAt, nowIso, id]
    );
    return mapRow(db.get("SELECT * FROM task_queue WHERE id = ?", [id]));
  });
}

export async function releaseLoungeTask(taskIdOrInput, opts = {}, options = {}) {
  const isObj = taskIdOrInput && typeof taskIdOrInput === "object";
  const taskId = isObj ? taskIdOrInput.taskId || taskIdOrInput.id : taskIdOrInput;
  const agentId = isObj ? taskIdOrInput.agentId : opts?.agentId;
  const rawNow = isObj ? taskIdOrInput.now : opts?.now;
  const mergedOpts = isObj && taskIdOrInput.dbPath ? { ...options, dbPath: taskIdOrInput.dbPath } : options;

  if (typeof taskId !== "string" || !taskId.trim()) {
    throw new Error("Task id is required");
  }

  const id = taskId.trim();
  const nowMs = typeof rawNow === "number" && Number.isFinite(rawNow) ? rawNow : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const effectiveAgent = typeof agentId === "string" && agentId.trim() ? agentId.trim() : null;
  const db = await getQueueDb(mergedOpts);

  return db.transaction(() => {
    const existing = db.get("SELECT * FROM task_queue WHERE id = ?", [id]);
    if (!existing) return null;
    if (existing.status !== "claimed") {
      throw new Error(`Invalid task state transition from ${existing.status} to pending`);
    }
    if (effectiveAgent && existing.assigned_agent && existing.assigned_agent !== effectiveAgent) {
      throw new Error("Task is claimed by another agent");
    }
    db.run(
      `UPDATE task_queue
       SET status = 'pending', assigned_agent = NULL, claimed_at = NULL, claimed_expires_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'claimed'`,
      [nowIso, id]
    );
    return mapRow(db.get("SELECT * FROM task_queue WHERE id = ?", [id]));
  });
}

export async function completeLoungeTask(taskIdOrInput, result = {}, options = {}) {
  const isObj = taskIdOrInput && typeof taskIdOrInput === "object";
  const taskId = isObj ? taskIdOrInput.taskId || taskIdOrInput.id : taskIdOrInput;
  const effectiveResult = isObj ? (taskIdOrInput.result ?? {}) : result;
  const mergedOpts = isObj && taskIdOrInput.dbPath ? { ...options, dbPath: taskIdOrInput.dbPath } : options;

  if (typeof taskId !== "string" || !taskId.trim()) {
    throw new Error("Task id is required");
  }

  const id = taskId.trim();
  const now = new Date().toISOString();
  const db = await getQueueDb(mergedOpts);

  return db.transaction(() => {
    const existing = db.get("SELECT status FROM task_queue WHERE id = ?", [id]);
    if (!existing) {
      return null;
    }
    if (existing.status !== "pending" && existing.status !== "claimed") {
      throw new Error(`Invalid task state transition from ${existing.status} to completed`);
    }
    db.run(
      `UPDATE task_queue
       SET status = 'completed', result_json = ?, completed_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'claimed')`,
      [JSON.stringify(effectiveResult ?? {}), now, now, id]
    );
    return mapRow(db.get("SELECT * FROM task_queue WHERE id = ?", [id]));
  });
}

export async function failLoungeTask(taskIdOrInput, errorInfo = "", options = {}) {
  const isObj = taskIdOrInput && typeof taskIdOrInput === "object";
  const taskId = isObj ? taskIdOrInput.taskId || taskIdOrInput.id : taskIdOrInput;
  const rawError = isObj ? (taskIdOrInput.error ?? "") : errorInfo;
  const mergedOpts = isObj && taskIdOrInput.dbPath ? { ...options, dbPath: taskIdOrInput.dbPath } : options;

  if (typeof taskId !== "string" || !taskId.trim()) {
    throw new Error("Task id is required");
  }

  const id = taskId.trim();
  const errorText = typeof rawError === "string"
    ? rawError
    : rawError instanceof Error
      ? rawError.message
      : JSON.stringify(rawError);
  const now = new Date().toISOString();
  const db = await getQueueDb(mergedOpts);

  return db.transaction(() => {
    const existing = db.get("SELECT status FROM task_queue WHERE id = ?", [id]);
    if (!existing) {
      return null;
    }
    if (existing.status !== "pending" && existing.status !== "claimed") {
      throw new Error(`Invalid task state transition from ${existing.status} to failed`);
    }
    db.run(
      `UPDATE task_queue
       SET status = 'failed', error = ?, completed_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'claimed')`,
      [errorText, now, now, id]
    );
    return mapRow(db.get("SELECT * FROM task_queue WHERE id = ?", [id]));
  });
}
