import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_ROOT_DIR = path.join(os.tmpdir(), "9router-ephemeral-state");
const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_SLOTS = 16;
const DEFAULT_REDIS_SLOT_COUNT = 16;
const CORRUPT_LOCK_GRACE_MS = 5000;
const LOCK_FILE_RE = /^slot-(\d+)\.lock\.json$/;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function isWithinDir(target, dir) {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveRootDir(rootDir) {
  const raw = typeof rootDir === "string" && rootDir.trim() ? rootDir.trim() : DEFAULT_ROOT_DIR;
  if (raw.includes("\0")) {
    throw new Error("rootDir contains null byte");
  }
  return path.resolve(raw);
}

function buildSlotPaths(resolvedRootDir, slot, redisSlotCount = DEFAULT_REDIS_SLOT_COUNT) {
  const slotDir = path.join(resolvedRootDir, `slot-${slot}`);
  const dataDir = path.join(slotDir, "data");
  const tmpDir = path.join(slotDir, "tmp");
  const lockPath = path.join(resolvedRootDir, `slot-${slot}.lock.json`);
  const agentBoardDb = path.join(dataDir, "agent-board.sqlite");
  const promptDbPath = path.join(dataDir, "prompt-history.sqlite");
  const redisDb = slot % redisSlotCount;
  return {
    slotDir,
    dataDir,
    tmpDir,
    lockPath,
    agentBoardDb,
    promptDbPath,
    redisDb,
  };
}

function readLockRecord(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    if (!raw.trim()) return { ok: false, empty: true, record: null };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, empty: false, record: null };
    }
    return { ok: true, empty: false, record: parsed };
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: false, missing: true, record: null };
    return { ok: false, empty: false, record: null };
  }
}

function evaluateStaleLock(lockPath, currentNow) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { stale: false, missing: true };
    throw err;
  }

  const parsed = readLockRecord(lockPath);
  if (parsed.missing) return { stale: false, missing: true };

  if (!parsed.ok || !parsed.record) {
    if (currentNow - stat.mtimeMs >= CORRUPT_LOCK_GRACE_MS) {
      return { stale: true, reason: "corrupt", record: null };
    }
    return { stale: false, reason: "pending_write" };
  }

  const record = parsed.record;
  const expiresAt = Number(record.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt <= currentNow) {
    return { stale: true, reason: "expired", record };
  }

  const pid = Number(record.pid);
  if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
    return { stale: true, reason: "dead_pid", record };
  }

  return { stale: false, reason: "active", record };
}

function removeFileIgnoreMissing(targetPath) {
  try {
    fs.unlinkSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

export function reapExpiredStateSlots(rootDir, now = Date.now()) {
  const resolvedRootDir = resolveRootDir(rootDir);
  const currentNow = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!fs.existsSync(resolvedRootDir)) {
    return { reaped: [], count: 0 };
  }

  const entries = fs.readdirSync(resolvedRootDir);
  const reaped = [];

  for (const name of entries) {
    const match = LOCK_FILE_RE.exec(name);
    if (!match) continue;
    const slot = Number(match[1]);
    const lockPath = path.join(resolvedRootDir, name);
    const status = evaluateStaleLock(lockPath, currentNow);
    if (!status.stale) continue;

    const claimingPath = `${lockPath}.reaping.${process.pid}.${Date.now()}`;
    try {
      fs.renameSync(lockPath, claimingPath);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }

    try {
      fs.rmSync(path.join(resolvedRootDir, `slot-${slot}`), { recursive: true, force: true });
    } finally {
      removeFileIgnoreMissing(claimingPath);
    }

    reaped.push({
      slot,
      sessionId: status.record?.sessionId ?? null,
      pid: status.record?.pid ?? null,
      reason: status.reason,
      lockPath,
    });
  }

  return {
    reaped,
    count: reaped.length,
  };
}

export function buildEphemeralEnv(slot) {
  if (!slot || typeof slot !== "object" || Array.isArray(slot)) {
    throw new TypeError("slot must be an object");
  }
  const dataDir = slot.dataDir || (slot.slotDir ? path.join(slot.slotDir, "data") : "");
  const tmpDir = slot.tmpDir || (slot.slotDir ? path.join(slot.slotDir, "tmp") : "");
  const agentBoardDb = slot.agentBoardDb || (dataDir ? path.join(dataDir, "agent-board.sqlite") : "");
  const promptDbPath = slot.promptDbPath || (dataDir ? path.join(dataDir, "prompt-history.sqlite") : "");
  const redisDb = slot.redisDb ?? (Number.isInteger(slot.slot) ? slot.slot % DEFAULT_REDIS_SLOT_COUNT : 0);

  if (!dataDir || !tmpDir || !agentBoardDb || !promptDbPath) {
    throw new Error("slot is missing required isolated directory or database paths");
  }

  return {
    DATA_DIR: dataDir,
    TMPDIR: tmpDir,
    AGENT_BOARD_DB: agentBoardDb,
    NINEROUTER_PROMPT_DB_PATH: promptDbPath,
    REDIS_DB: String(redisDb),
  };
}

export function allocateEphemeralStateSlot({
  sessionId,
  rootDir,
  ttlMs = DEFAULT_TTL_MS,
  maxSlots = DEFAULT_MAX_SLOTS,
  redisSlotCount = DEFAULT_REDIS_SLOT_COUNT,
  now = Date.now(),
  pid = process.pid,
} = {}) {
  const cleanSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!cleanSessionId) {
    throw new Error("sessionId is required");
  }

  const effectiveMaxSlots = Number.isInteger(maxSlots) && maxSlots >= 1
    ? maxSlots
    : DEFAULT_MAX_SLOTS;
  const effectiveRedisSlots = Number.isInteger(redisSlotCount) && redisSlotCount >= 1
    ? redisSlotCount
    : DEFAULT_REDIS_SLOT_COUNT;
  const effectiveTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
    ? Number(ttlMs)
    : DEFAULT_TTL_MS;
  const createdAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const expiresAt = createdAt + effectiveTtlMs;
  const effectivePid = Number.isInteger(pid) && pid > 0 ? pid : process.pid;
  const resolvedRootDir = resolveRootDir(rootDir);

  fs.mkdirSync(resolvedRootDir, { recursive: true, mode: 0o700 });
  reapExpiredStateSlots(resolvedRootDir, createdAt);

  for (let slot = 0; slot < effectiveMaxSlots; slot += 1) {
    const paths = buildSlotPaths(resolvedRootDir, slot, effectiveRedisSlots);
    const lockRecord = {
      slot,
      sessionId: cleanSessionId,
      pid: effectivePid,
      createdAt,
      expiresAt,
      redisDb: paths.redisDb,
    };

    let fd = null;
    try {
      fd = fs.openSync(paths.lockPath, "wx", 0o600);
    } catch (err) {
      if (err?.code === "EEXIST") {
        const status = evaluateStaleLock(paths.lockPath, createdAt);
        if (status.stale) {
          const claimingPath = `${paths.lockPath}.reaping.${process.pid}.${Date.now()}`;
          try {
            fs.renameSync(paths.lockPath, claimingPath);
          } catch (renameErr) {
            if (renameErr?.code === "ENOENT") continue;
            throw renameErr;
          }
          removeFileIgnoreMissing(claimingPath);
          try {
            fd = fs.openSync(paths.lockPath, "wx", 0o600);
          } catch (retryErr) {
            if (retryErr?.code === "EEXIST") continue;
            throw retryErr;
          }
        } else {
          continue;
        }
      } else {
        throw err;
      }
    }

    try {
      fs.writeFileSync(fd, `${JSON.stringify(lockRecord, null, 2)}\n`, "utf8");
    } catch (writeErr) {
      try {
        fs.closeSync(fd);
      } catch {}
      removeFileIgnoreMissing(paths.lockPath);
      throw writeErr;
    }
    fs.closeSync(fd);

    fs.rmSync(paths.slotDir, { recursive: true, force: true });
    fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.tmpDir, { recursive: true, mode: 0o700 });

    const allocated = {
      slot,
      sessionId: cleanSessionId,
      pid: effectivePid,
      createdAt,
      expiresAt,
      rootDir: resolvedRootDir,
      slotDir: paths.slotDir,
      lockPath: paths.lockPath,
      dataDir: paths.dataDir,
      tmpDir: paths.tmpDir,
      agentBoardDb: paths.agentBoardDb,
      promptDbPath: paths.promptDbPath,
      redisDb: paths.redisDb,
    };
    allocated.env = buildEphemeralEnv(allocated);
    return allocated;
  }

  const err = new Error(`No ephemeral state slots available (maxSlots=${effectiveMaxSlots})`);
  err.code = "ERR_NO_EPHEMERAL_SLOT";
  throw err;
}

export function releaseEphemeralStateSlot(slotOrOpts, extraOpts = {}) {
  let opts = {};
  if (typeof slotOrOpts === "number") {
    opts = { ...extraOpts, slot: slotOrOpts };
  } else if (slotOrOpts && typeof slotOrOpts === "object" && !Array.isArray(slotOrOpts)) {
    opts = { ...slotOrOpts, ...extraOpts };
  } else {
    throw new TypeError("slotOrOpts must be a slot object or slot number");
  }

  const slot = Number(opts.slot);
  if (!Number.isInteger(slot) || slot < 0) {
    throw new Error(`Invalid slot index: ${String(opts.slot)}`);
  }

  const resolvedRootDir = resolveRootDir(opts.rootDir);
  const paths = buildSlotPaths(resolvedRootDir, slot);
  const lockPath = opts.lockPath ? path.resolve(opts.lockPath) : paths.lockPath;
  const slotDir = opts.slotDir ? path.resolve(opts.slotDir) : paths.slotDir;

  if (!isWithinDir(lockPath, resolvedRootDir) || lockPath === resolvedRootDir) {
    throw new Error(`lockPath escapes rootDir: ${lockPath}`);
  }
  if (!isWithinDir(slotDir, resolvedRootDir) || slotDir === resolvedRootDir) {
    throw new Error(`slotDir escapes rootDir: ${slotDir}`);
  }

  if (opts.sessionId && !opts.force) {
    const parsed = readLockRecord(lockPath);
    if (parsed.ok && parsed.record && parsed.record.sessionId !== opts.sessionId) {
      return {
        released: false,
        reason: "session_mismatch",
        slot,
        lockPath,
      };
    }
  }

  const released = removeFileIgnoreMissing(lockPath);
  if (opts.cleanDir === true) {
    fs.rmSync(slotDir, { recursive: true, force: true });
  }

  return {
    released,
    slot,
    lockPath,
  };
}
