import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  checkPidAlive,
  getAgentBoardDb,
  heartbeat,
  normalizeBoardPath,
  recordAudit,
} from "./agentBoard";
import * as meetingRoom from "./meetingRoom";
import { loadProjectProfile } from "./projectProfile.js";
import { classifyShellCommand, tokenizeShell } from "./shellGuard.js";

export const PORT_POOL_MIN = 21000;
export const PORT_POOL_MAX = 21999;
const DEFAULT_LOCK_TTL_MS = 10 * 60_000;
const DEFAULT_PORT_TTL_MS = 30 * 60_000;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;

function createError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sanitizeSlug(raw, fallback = "agent") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  }).trim();
}

export function validateGitRef(rawRef, label = "branch") {
  const ref = String(rawRef || "").trim();
  if (
    !ref ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".lock") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("@{") ||
    !SAFE_GIT_REF_RE.test(ref)
  ) {
    throw createError(`Invalid ${label} ref: ${ref}`, 400);
  }
  return ref;
}

function ensureValidGitRepo(repoRoot) {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, ".git"))) {
    throw createError(`Valid git repoRoot is required: ${repoRoot}`, 400);
  }
}

function listRepoWorktreePaths(repoRoot) {
  const raw = runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  const paths = new Set();
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      paths.add(path.resolve(line.slice("worktree ".length).trim()));
    }
  }
  return paths;
}

function reapDeadRows(db, table, now) {
  const rows = db.all(`SELECT * FROM ${table}`);
  const expiredIds = [];
  const pkCol = table === "build_locks" ? "lock_key" : "port";
  for (const row of rows) {
    const expired = Number(row.expires_at || 0) <= now;
    const pid = Number(row.pid || 0);
    const deadPid = Number.isInteger(pid) && pid > 0 && checkPidAlive(pid) === false;
    if (expired || deadPid) {
      expiredIds.push(row[pkCol]);
    }
  }
  for (const id of expiredIds) {
    db.run(`DELETE FROM ${table} WHERE ${pkCol} = ?`, [id]);
  }
  return expiredIds.length;
}

export async function acquireBuildLock(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = String(input.sessionId || "").trim();
  if (!sessionId) throw createError("sessionId is required", 400);
  const lockKey = sanitizeSlug(input.lockKey || "default-build", "default-build");
  const command = String(input.command || "").trim().slice(0, 256);
  const pid = Number.isInteger(input.pid) && input.pid > 0 ? input.pid : null;
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();
  const ttlMs = Math.min(60 * 60_000, Math.max(5_000, Number(input.ttlMs) || DEFAULT_LOCK_TTL_MS));
  const expiresAt = now + ttlMs;

  return db.transaction(() => {
    reapDeadRows(db, "build_locks", now);
    const holder = db.get("SELECT * FROM build_locks WHERE lock_key = ?", [lockKey]);
    if (holder && holder.session_id !== sessionId) {
      return {
        ok: false,
        status: "LOCKED",
        lockKey,
        holder,
        retryAfterMs: Math.max(1000, Number(holder.expires_at || now) - now),
      };
    }
    db.run(
      `INSERT INTO build_locks (lock_key, session_id, pid, command, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(lock_key) DO UPDATE SET
         pid = COALESCE(excluded.pid, build_locks.pid),
         command = CASE WHEN excluded.command != '' THEN excluded.command ELSE build_locks.command END,
         expires_at = excluded.expires_at`,
      [lockKey, sessionId, pid, command, now, expiresAt]
    );
    return {
      ok: true,
      status: "ACQUIRED",
      lock: db.get("SELECT * FROM build_locks WHERE lock_key = ?", [lockKey]),
    };
  });
}

export async function releaseBuildLock(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = String(input.sessionId || "").trim();
  const lockKey = sanitizeSlug(input.lockKey || "default-build", "default-build");
  const force = Boolean(input.force);
  if (!force && !sessionId) {
    throw createError("sessionId is required to release build lock", 400);
  }
  const res = force
    ? db.run("DELETE FROM build_locks WHERE lock_key = ?", [lockKey])
    : db.run("DELETE FROM build_locks WHERE lock_key = ? AND session_id = ?", [lockKey, sessionId]);
  return { ok: true, released: Number(res.changes || 0) > 0, lockKey };
}

export async function getBuildLockStatus(options = {}) {
  const db = await getAgentBoardDb(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  reapDeadRows(db, "build_locks", now);
  return db.all("SELECT * FROM build_locks ORDER BY acquired_at ASC");
}

export async function acquirePortLease(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = String(input.sessionId || "").trim();
  if (!sessionId) throw createError("sessionId is required", 400);
  const purpose = String(input.purpose || "staging").trim().slice(0, 64);
  const pid = Number.isInteger(input.pid) && input.pid > 0 ? input.pid : null;
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();
  const ttlMs = Math.min(4 * 60 * 60_000, Math.max(5_000, Number(input.ttlMs) || DEFAULT_PORT_TTL_MS));
  const expiresAt = now + ttlMs;
  const requestedPort = Number.isInteger(input.port) ? input.port : null;

  return db.transaction(() => {
    reapDeadRows(db, "port_leases", now);
    if (requestedPort !== null) {
      if (requestedPort < PORT_POOL_MIN || requestedPort > PORT_POOL_MAX) {
        throw createError(`Port must be in range ${PORT_POOL_MIN}-${PORT_POOL_MAX}`, 400);
      }
      const existing = db.get("SELECT * FROM port_leases WHERE port = ?", [requestedPort]);
      if (existing && existing.session_id !== sessionId) {
        return { ok: false, status: "PORT_IN_USE", port: requestedPort, holder: existing };
      }
      db.run(
        `INSERT INTO port_leases (port, session_id, pid, purpose, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(port) DO UPDATE SET
           pid = COALESCE(excluded.pid, port_leases.pid),
           purpose = excluded.purpose,
           expires_at = excluded.expires_at`,
        [requestedPort, sessionId, pid, purpose, now, expiresAt]
      );
      return { ok: true, lease: db.get("SELECT * FROM port_leases WHERE port = ?", [requestedPort]) };
    }

    const usedRows = db.all("SELECT port FROM port_leases ORDER BY port ASC");
    const used = new Set(usedRows.map((r) => Number(r.port)));
    let freePort = null;
    for (let p = PORT_POOL_MIN; p <= PORT_POOL_MAX; p += 1) {
      if (!used.has(p)) {
        freePort = p;
        break;
      }
    }
    if (freePort === null) {
      return { ok: false, status: "POOL_EXHAUSTED" };
    }
    db.run(
      `INSERT INTO port_leases (port, session_id, pid, purpose, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [freePort, sessionId, pid, purpose, now, expiresAt]
    );
    return { ok: true, lease: db.get("SELECT * FROM port_leases WHERE port = ?", [freePort]) };
  });
}

export async function releasePortLease(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = String(input.sessionId || "").trim();
  const port = Number.isInteger(input.port) ? input.port : null;
  if (port !== null && sessionId) {
    const res = db.run("DELETE FROM port_leases WHERE port = ? AND session_id = ?", [port, sessionId]);
    return { ok: true, released: Number(res.changes || 0) };
  }
  if (port !== null && input.force) {
    const res = db.run("DELETE FROM port_leases WHERE port = ?", [port]);
    return { ok: true, released: Number(res.changes || 0) };
  }
  if (sessionId) {
    const res = db.run("DELETE FROM port_leases WHERE session_id = ?", [sessionId]);
    return { ok: true, released: Number(res.changes || 0) };
  }
  throw createError("port or sessionId is required", 400);
}

export async function listPortLeases(options = {}) {
  const db = await getAgentBoardDb(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  reapDeadRows(db, "port_leases", now);
  return db.all("SELECT * FROM port_leases ORDER BY port ASC");
}

export async function raiseRemoteAlert(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const kind = String(input.kind || "notice").trim().slice(0, 48);
  const severity = String(input.severity || "warn").trim().slice(0, 16);
  const sessionId = String(input.sessionId || "").trim().slice(0, 128);
  const title = String(input.title || "").trim().slice(0, 200);
  const body = String(input.body || "").trim().slice(0, 2000);
  if (!title) throw createError("Alert title is required", 400);
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();
  const payloadJson = JSON.stringify(input.payload && typeof input.payload === "object" ? input.payload : {});

  const res = db.run(
    `INSERT INTO remote_alerts (kind, severity, session_id, title, body, payload_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
    [kind, severity, sessionId, title, body, payloadJson, now]
  );
  return db.get("SELECT * FROM remote_alerts WHERE id = ?", [res.lastInsertRowid]);
}

export async function listRemoteAlerts(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const status = String(params.status || "open").trim().toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 50));
  if (status === "all") {
    return db.all("SELECT * FROM remote_alerts ORDER BY id DESC LIMIT ?", [limit]);
  }
  return db.all("SELECT * FROM remote_alerts WHERE status = ? ORDER BY id DESC LIMIT ?", [status, limit]);
}

export async function resolveRemoteAlert(alertId, resolution = "resolved", options = {}) {
  const db = await getAgentBoardDb(options);
  const id = Number(alertId);
  if (!Number.isInteger(id) || id <= 0) throw createError("Invalid alertId", 400);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  db.run(
    "UPDATE remote_alerts SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?",
    [String(resolution || "resolved").slice(0, 120), now, id]
  );
  return db.get("SELECT * FROM remote_alerts WHERE id = ?", [id]);
}

export async function prioritizeConflict(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const winnerSessionId = String(input.winnerSessionId || "").trim();
  const loserSessionId = String(input.loserSessionId || "").trim();
  const filePath = String(input.filePath || "").trim();
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();
  if (!winnerSessionId || !loserSessionId || winnerSessionId === loserSessionId) {
    throw createError("Distinct winnerSessionId and loserSessionId are required", 400);
  }

  const winnerRow = db.get("SELECT * FROM agents WHERE session_id = ?", [winnerSessionId]);
  const loserRow = db.get("SELECT * FROM agents WHERE session_id = ?", [loserSessionId]);
  if (!winnerRow || !loserRow) {
    throw createError("Winner or loser session not found", 404);
  }

  await heartbeat(loserSessionId, { status: "waiting", now }, options);
  await heartbeat(winnerSessionId, { status: "active", now }, options);

  if (filePath) {
    const baseDir = loserRow.project_root || loserRow.cwd || winnerRow.project_root || winnerRow.cwd || null;
    const normPath = normalizeBoardPath(filePath, baseDir);
    const baseName = path.basename(normPath);
    db.run(
      `UPDATE file_claims SET kind = 'released'
       WHERE session_id = ?
         AND kind IN ('planned', 'editing', 'pending_handoff')
         AND (path = ? OR scope = 'repo-lock')`,
      [loserSessionId, normPath]
    );
    const openAlerts = db.all("SELECT id, title, payload_json FROM remote_alerts WHERE status = 'open' AND kind = 'conflict'");
    for (const alert of openAlerts) {
      let alertPath = "";
      try {
        const parsed = JSON.parse(String(alert.payload_json || "{}"));
        alertPath = typeof parsed?.path === "string" ? parsed.path : "";
      } catch {}
      if (
        alertPath === normPath ||
        alert.title === `Conflict: ${normPath}` ||
        alert.title === `Conflict on ${baseName}` ||
        alert.title === `Conflict on ${filePath}`
      ) {
        db.run(
          "UPDATE remote_alerts SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?",
          [`prioritized:${winnerSessionId}`, now, alert.id]
        );
      }
    }
  }

  if (input.roomId && typeof meetingRoom.postMessage === "function") {
    await meetingRoom.postMessage(
      {
        roomId: input.roomId,
        from: "human",
        kind: "decision",
        title: `Priority granted to ${winnerSessionId}`,
        body: `Prioritized ${winnerSessionId} on ${filePath || "shared target"}; paused ${loserSessionId}.`,
        refs: filePath ? [filePath] : [],
      },
      options
    );
  }

  await recordAudit(
    {
      action: "conflict.prioritize",
      actor: "human",
      sessionId: winnerSessionId,
      details: { winnerSessionId, loserSessionId, filePath },
      now,
    },
    options
  );

  return { ok: true, winnerSessionId, loserSessionId, filePath };
}

export async function ensureAgentWorktree(input = {}, options = {}) {
  const repoRoot = path.resolve(String(input.repoRoot || "").trim());
  ensureValidGitRepo(repoRoot);
  const sessionId = sanitizeSlug(input.sessionId, "agent");
  const baseBranch = input.baseBranch
    ? validateGitRef(input.baseBranch, "baseBranch")
    : validateGitRef(runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]), "baseBranch");

  runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", baseBranch]);

  const worktreesDir = path.join(repoRoot, ".worktrees");
  const worktreeRoot = path.resolve(worktreesDir, `agent-${sessionId}`);
  const branch = validateGitRef(`agent/${sessionId}`, "branch");

  if (fs.existsSync(worktreeRoot)) {
    const activeWorktrees = listRepoWorktreePaths(repoRoot);
    if (!activeWorktrees.has(worktreeRoot)) {
      throw createError(`Existing directory is not a registered worktree of ${repoRoot}`, 409);
    }
    return { ok: true, reused: true, repoRoot, worktreeRoot, branch };
  }

  fs.mkdirSync(worktreesDir, { recursive: true, mode: 0o755 });
  const branchExists = (() => {
    try {
      runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  })();

  if (branchExists) {
    runGit(repoRoot, ["worktree", "add", "--", worktreeRoot, branch]);
  } else {
    runGit(repoRoot, ["worktree", "add", "-b", branch, "--", worktreeRoot, baseBranch]);
  }
  return { ok: true, reused: false, repoRoot, worktreeRoot, branch, baseBranch };
}

export async function enqueueMerge(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const sessionId = String(input.sessionId || "").trim();
  const repoRoot = path.resolve(String(input.repoRoot || "").trim());
  const worktreeRoot = path.resolve(String(input.worktreeRoot || "").trim());
  if (!sessionId || !repoRoot || !worktreeRoot) {
    throw createError("sessionId, repoRoot, and worktreeRoot are required", 400);
  }
  ensureValidGitRepo(repoRoot);
  const branch = validateGitRef(input.branch, "branch");
  const targetBranch = validateGitRef(input.targetBranch || "main", "targetBranch");
  const activeWorktrees = listRepoWorktreePaths(repoRoot);
  if (!activeWorktrees.has(worktreeRoot)) {
    throw createError("worktreeRoot must be an active worktree of repoRoot", 400);
  }
  const summary = String(input.summary || "").trim().slice(0, 500);
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();
  const res = db.run(
    `INSERT INTO merge_queue (session_id, repo_root, worktree_root, branch, target_branch, status, summary, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    [sessionId, repoRoot, worktreeRoot, branch, targetBranch, summary, now, now]
  );
  return db.get("SELECT * FROM merge_queue WHERE id = ?", [res.lastInsertRowid]);
}

export async function listMergeQueue(params = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  if (params.repoRoot) {
    return db.all("SELECT * FROM merge_queue WHERE repo_root = ? ORDER BY id ASC", [
      path.resolve(params.repoRoot),
    ]);
  }
  return db.all("SELECT * FROM merge_queue ORDER BY id ASC");
}

function runDefaultVerify(item, repoRoot) {
  let loaded;
  try {
    loaded = loadProjectProfile(item.worktree_root || repoRoot);
  } catch (err) {
    return { ok: false, reason: "profile_load_failed", error: err.message };
  }
  const rawCmd = loaded?.found ? String(loaded.profile?.verify_fast_cmd || "").trim() : "";
  if (!rawCmd) {
    return { ok: true, skipped: true };
  }
  if (/[\0\r\n`<>|;&$()]/.test(rawCmd)) {
    return { ok: false, reason: "unsafe_verify_cmd", command: rawCmd };
  }
  const findings = classifyShellCommand(rawCmd, { cwd: item.worktree_root || repoRoot });
  if (Array.isArray(findings) && findings.length > 0) {
    return { ok: false, reason: "unsafe_verify_cmd", command: rawCmd, findings };
  }
  const tokens = tokenizeShell(rawCmd);
  if (tokens.length === 0 || tokens.some((t) => t.type === "op")) {
    return { ok: false, reason: "unsafe_verify_cmd", command: rawCmd };
  }
  const [exe, ...args] = tokens.map((t) => t.value);
  try {
    execFileSync(exe, args, {
      cwd: item.worktree_root || repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    return { ok: true, command: rawCmd };
  } catch (err) {
    return { ok: false, reason: "verify_cmd_failed", command: rawCmd, error: err.message };
  }
}

export async function processMergeQueue(input = {}, options = {}) {
  const db = await getAgentBoardDb(options);
  const repoRoot = path.resolve(String(input.repoRoot || "").trim());
  ensureValidGitRepo(repoRoot);
  const now = Number.isFinite(input.now ?? options.now) ? (input.now ?? options.now) : Date.now();

  const claimResult = db.transaction(() => {
    const active = db.get(
      "SELECT id FROM merge_queue WHERE repo_root = ? AND status = 'rebasing' LIMIT 1",
      [repoRoot]
    );
    if (active) {
      return { busy: true, itemId: active.id };
    }
    const nextItem = db.get(
      "SELECT * FROM merge_queue WHERE repo_root = ? AND status = 'queued' ORDER BY id ASC LIMIT 1",
      [repoRoot]
    );
    if (!nextItem) return { empty: true };
    const upd = db.run(
      "UPDATE merge_queue SET status = 'rebasing', updated_at = ? WHERE id = ? AND status = 'queued'",
      [now, nextItem.id]
    );
    if (Number(upd.changes || 0) !== 1) {
      return { busy: true, itemId: nextItem.id };
    }
    return { item: nextItem };
  });

  if (claimResult.empty) return { ok: true, status: "EMPTY" };
  if (claimResult.busy) return { ok: false, status: "BUSY", itemId: claimResult.itemId };
  const item = claimResult.item;

  try {
    const branch = validateGitRef(item.branch, "branch");
    const targetBranch = validateGitRef(item.target_branch, "targetBranch");
    const activeWorktrees = listRepoWorktreePaths(repoRoot);
    if (!activeWorktrees.has(path.resolve(item.worktree_root))) {
      db.run("UPDATE merge_queue SET status = 'failed_verify', updated_at = ? WHERE id = ?", [
        Date.now(),
        item.id,
      ]);
      return { ok: false, status: "INVALID_WORKTREE", itemId: item.id };
    }

    const targetDirty = runGit(repoRoot, ["status", "--porcelain", "--", ".", ":(exclude).worktrees"]);
    if (targetDirty) {
      db.run("UPDATE merge_queue SET status = 'queued', updated_at = ? WHERE id = ?", [
        Date.now(),
        item.id,
      ]);
      return { ok: false, status: "TARGET_DIRTY", itemId: item.id };
    }

    try {
      runGit(item.worktree_root, ["rebase", "--", targetBranch]);
    } catch (err) {
      let conflictedFiles = [];
      try {
        const unmerged = runGit(item.worktree_root, ["diff", "--name-only", "--diff-filter=U"]);
        conflictedFiles = unmerged ? unmerged.split(/\r?\n/).filter(Boolean) : [];
      } catch {}
      try {
        runGit(item.worktree_root, ["rebase", "--abort"]);
      } catch {}
      const nextStatus = conflictedFiles.length > 0 ? "conflict" : "failed_rebase";
      db.run(
        "UPDATE merge_queue SET status = ?, conflict_files_json = ?, updated_at = ? WHERE id = ?",
        [nextStatus, JSON.stringify(conflictedFiles), Date.now(), item.id]
      );
      await raiseRemoteAlert(
        {
          kind: "merge_conflict",
          severity: "high",
          sessionId: item.session_id,
          title: `Merge conflict on ${branch}`,
          body: conflictedFiles.join(", ") || err.message,
          payload: { itemId: item.id, branch, conflictedFiles },
        },
        options
      );
      return {
        ok: false,
        status: nextStatus === "conflict" ? "CONFLICT" : "REBASE_FAILED",
        itemId: item.id,
        conflictedFiles,
      };
    }

    const skipVerify = Boolean(input.skipVerify ?? options.skipVerify);
    if (!skipVerify) {
      const verifyRes =
        typeof options.verifyFn === "function"
          ? await options.verifyFn(item)
          : runDefaultVerify(item, repoRoot);
      if (!verifyRes || verifyRes.ok === false) {
        db.run("UPDATE merge_queue SET status = 'failed_verify', updated_at = ? WHERE id = ?", [
          Date.now(),
          item.id,
        ]);
        return { ok: false, status: "VERIFY_FAILED", itemId: item.id, verifyRes };
      }
    }

    const currentBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (currentBranch !== targetBranch) {
      try {
        runGit(repoRoot, ["switch", targetBranch]);
      } catch {
        runGit(repoRoot, ["checkout", targetBranch, "--"]);
      }
    }
    runGit(repoRoot, ["merge", "--ff-only", branch]);
    db.run("UPDATE merge_queue SET status = 'merged', updated_at = ? WHERE id = ?", [Date.now(), item.id]);
    try {
      runGit(repoRoot, ["worktree", "remove", "--force", item.worktree_root]);
    } catch {}
    try {
      runGit(repoRoot, ["worktree", "prune"]);
    } catch {}
    if (branch !== targetBranch) {
      try {
        runGit(repoRoot, ["branch", "-d", "--", branch]);
      } catch {}
    }
    return { ok: true, status: "MERGED", itemId: item.id, branch, targetBranch };
  } catch (err) {
    db.run("UPDATE merge_queue SET status = 'failed_merge', updated_at = ? WHERE id = ?", [
      Date.now(),
      item.id,
    ]);
    throw err;
  }
}
