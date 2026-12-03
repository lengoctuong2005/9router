import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractCausalEnvelope } from "open-sse/utils/sessionManager.js";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths.js";

const LIST_CACHE_TTL_MS = 15_000;
const listCache = new Map();
export const MAX_CAS_BLOB_BYTES = 5 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RESERVED_SHADOW_DIRS = new Set(["objects", "journals"]);

export function isChronosEnabled(env = process.env) {
  const source = env || process.env;
  return String(source.CHRONOS_ENABLED || "") === "1";
}

function normalizeEnvAndOptions(envOrOptions) {
  if (!envOrOptions || typeof envOrOptions !== "object") {
    return { env: process.env, options: {} };
  }
  if (
    "env" in envOrOptions ||
    "now" in envOrOptions ||
    "force" in envOrOptions ||
    "onlyPaths" in envOrOptions ||
    "baseDir" in envOrOptions ||
    "causalEnvelope" in envOrOptions ||
    "checkpointId" in envOrOptions ||
    "createdPaths" in envOrOptions ||
    "sessionId" in envOrOptions ||
    "session_id" in envOrOptions ||
    "traceId" in envOrOptions ||
    "trace_id" in envOrOptions ||
    "turnSeq" in envOrOptions ||
    "turn_seq" in envOrOptions ||
    "causalParentId" in envOrOptions ||
    "causal_parent_id" in envOrOptions
  ) {
    return { env: envOrOptions.env || process.env, options: envOrOptions };
  }
  return { env: envOrOptions, options: {} };
}

export function resolveShadowBackupRoot(env = process.env) {
  const effectiveEnv =
    env && env !== process.env && env.HOME && !env.NATIVE_CONTROL_HOME
      ? { ...env, NATIVE_CONTROL_HOME: env.HOME }
      : env;
  const { routerDataDir } = resolveHarnessPaths(effectiveEnv);
  const fallbackHome = env?.HOME || os.homedir();
  const base = routerDataDir || path.join(fallbackHome, ".9router");
  return path.join(base, "shadow-backup");
}

function formatDateYmd(ts) {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function resolveSafeOriginalPath(rawPath, baseDir = null) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return null;
  }
  const abs = baseDir ? path.resolve(baseDir, rawPath.trim()) : path.resolve(rawPath.trim());
  try {
    return fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

export function backup(paths, envOrOptions = process.env) {
  const { env, options } = normalizeEnvAndOptions(envOrOptions);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const baseDir = options.baseDir ? String(options.baseDir) : null;
  const workspaceRoot = baseDir ? assertNoSymlinkPath(path.resolve(baseDir)) : null;
  const pathList = paths == null ? [] : Array.isArray(paths) ? paths : [paths];

  const sessionId =
    typeof options.sessionId === "string" && options.sessionId.trim()
      ? options.sessionId.trim()
      : null;

  let checkpointId = null;
  if (options.checkpointId !== undefined && options.checkpointId !== null) {
    if (
      typeof options.checkpointId !== "string" ||
      !options.checkpointId.trim() ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(options.checkpointId.trim())
    ) {
      throw createError("Invalid checkpointId", 400);
    }
    checkpointId = options.checkpointId.trim();
  }

  const createdFiles = [];
  const seenCreated = new Set();
  if (options.createdPaths !== undefined) {
    if (!Array.isArray(options.createdPaths)) {
      throw createError("Invalid createdPaths", 400);
    }
    for (const rawCreated of options.createdPaths) {
      if (typeof rawCreated !== "string" || !rawCreated.trim() || rawCreated.includes("\0")) {
        throw createError("Invalid createdPath", 400);
      }
      const trimmed = rawCreated.trim();
      if (!baseDir && !path.isAbsolute(trimmed)) {
        throw createError(`Refusing relative createdPath: ${trimmed}`, 400);
      }
      const candidateAbs = baseDir ? path.resolve(baseDir, trimmed) : path.resolve(trimmed);
      assertNoSymlinkPath(candidateAbs, workspaceRoot);
      const resolved = resolveSafeOriginalPath(trimmed, baseDir);
      if (!resolved || !path.isAbsolute(resolved)) {
        throw createError(`Invalid createdPath: ${trimmed}`, 400);
      }
      if (seenCreated.has(resolved)) continue;
      seenCreated.add(resolved);
      createdFiles.push({ originalPath: resolved, afterSha256: null });
    }
  }

  const rootDir = resolveShadowBackupRoot(env);
  const dateStr = formatDateYmd(now);
  const idSeed = `${now}-${crypto.randomBytes(6).toString("hex")}`;
  const id = crypto.createHash("sha256").update(idSeed).digest("hex").slice(0, 16);
  const backupDir = path.join(rootDir, dateStr, id);
  const filesDir = path.join(backupDir, "files");

  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(rootDir, 0o700);
    fs.chmodSync(path.join(rootDir, dateStr), 0o700);
    fs.chmodSync(backupDir, 0o700);
    fs.chmodSync(filesDir, 0o700);
  } catch {}

  const entries = [];
  const seen = new Set();

  for (let i = 0; i < pathList.length; i += 1) {
    const rawPath = pathList[i];
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) continue;
    const candidateAbs = baseDir ? path.resolve(baseDir, rawPath.trim()) : path.resolve(rawPath.trim());
    assertNoSymlinkPath(candidateAbs, workspaceRoot);
    const resolved = resolveSafeOriginalPath(rawPath, baseDir);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;

    const { buf: data } = readRegularFileNoSymlink(resolved);
    const sha256 = sha256Buffer(data);
    const safeBase = path.basename(resolved).replace(/[^A-Za-z0-9._-]/g, "_");
    const relBackupFile = path.join("files", `${i}_${safeBase}`);
    const absBackupFile = path.join(backupDir, relBackupFile);

    fs.writeFileSync(absBackupFile, data, { mode: 0o600 });
    entries.push({
      originalPath: resolved,
      backupFile: relBackupFile,
      sha256,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }

  const causal = extractCausalEnvelope(options.causalEnvelope || options);
  const hasCausal = Boolean(
    options.causalEnvelope ||
    causal.session_id ||
    causal.trace_id ||
    causal.turn_seq !== null ||
    causal.causal_parent_id
  );

  const manifest = {
    id,
    date: dateStr,
    createdAt: now,
    ...(workspaceRoot ? { projectRoot: workspaceRoot } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(checkpointId ? { checkpointId } : {}),
    ...(hasCausal ? { causalEnvelope: causal } : {}),
    files: entries,
    ...(createdFiles.length > 0 ? { createdFiles } : {}),
  };
  const manifestPath = path.join(backupDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  listCache.delete(rootDir);

  return {
    id,
    date: dateStr,
    dir: backupDir,
    manifestPath,
    createdAt: now,
    ...(workspaceRoot ? { projectRoot: workspaceRoot } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(checkpointId ? { checkpointId } : {}),
    ...(hasCausal ? { causalEnvelope: causal } : {}),
    files: entries,
    ...(createdFiles.length > 0 ? { createdFiles } : {}),
  };
}

export function sealBackup(idOrCheckpointId, afterHashes, envOrOptions = process.env) {
  if (
    typeof idOrCheckpointId !== "string" ||
    !idOrCheckpointId.trim() ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(idOrCheckpointId.trim())
  ) {
    throw createError("Invalid backup id", 400);
  }
  if (!afterHashes || typeof afterHashes !== "object" || Array.isArray(afterHashes)) {
    throw createError("Invalid afterHashes", 400);
  }

  const { env, options } = normalizeEnvAndOptions(envOrOptions);
  const baseDir = options.baseDir ? String(options.baseDir) : null;
  const workspaceRoot = baseDir ? assertNoSymlinkPath(path.resolve(baseDir)) : null;
  const hashMap = new Map();
  for (const [rawPath, rawSha] of Object.entries(afterHashes)) {
    const sha = normalizeSha256(rawSha);
    if (!sha) {
      throw createError(`Invalid sha256 digest for ${rawPath}`, 400);
    }
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) continue;
    const candidateAbs = baseDir ? path.resolve(baseDir, rawPath.trim()) : path.resolve(rawPath.trim());
    assertNoSymlinkPath(candidateAbs, workspaceRoot);
    const resolved = resolveSafeOriginalPath(rawPath, baseDir);
    if (resolved) hashMap.set(resolved, sha);
  }

  const key = idOrCheckpointId.trim();
  const rootDir = resolveShadowBackupRoot(env);
  const backups = listBackups(env);
  const found = backups.find((b) => b.id === key) || backups.find((b) => b.checkpointId === key);
  if (!found) {
    throw createError(`Shadow backup not found: ${idOrCheckpointId}`, 404);
  }

  const manifest = JSON.parse(fs.readFileSync(found.manifestPath, "utf8"));
  let sealedCount = 0;
  for (const entry of manifest.files || []) {
    if (hashMap.has(entry.originalPath) && !entry.afterSha256) {
      entry.afterSha256 = hashMap.get(entry.originalPath);
      sealedCount += 1;
    }
  }
  for (const entry of manifest.createdFiles || []) {
    if (hashMap.has(entry.originalPath) && !entry.afterSha256) {
      entry.afterSha256 = hashMap.get(entry.originalPath);
      sealedCount += 1;
    }
  }

  fs.writeFileSync(found.manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(found.manifestPath, 0o600);
  } catch {}
  listCache.delete(rootDir);

  return {
    id: found.id,
    checkpointId: found.checkpointId || null,
    sealedCount,
  };
}

export function listBackups(envOrOptions = process.env) {
  const { env } = normalizeEnvAndOptions(envOrOptions);
  const rootDir = resolveShadowBackupRoot(env);
  const now = Date.now();
  const cached = listCache.get(rootDir);
  if (cached && now - cached.ts < LIST_CACHE_TTL_MS) {
    return cached.value;
  }

  if (!fs.existsSync(rootDir)) {
    listCache.set(rootDir, { ts: now, value: [] });
    return [];
  }

  const results = [];
  const dateDirs = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const d of dateDirs) {
    if (!d.isDirectory() || RESERVED_SHADOW_DIRS.has(d.name)) continue;
    const datePath = path.join(rootDir, d.name);
    const idDirs = fs.readdirSync(datePath, { withFileTypes: true });
    for (const entry of idDirs) {
      if (!entry.isDirectory()) continue;
      const backupDir = path.join(datePath, entry.name);
      const manifestPath = path.join(backupDir, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        results.push({
          ...manifest,
          dir: backupDir,
          manifestPath,
        });
      } catch {}
    }
  }

  results.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  listCache.set(rootDir, { ts: now, value: results });
  return results;
}

export function restore(idOrLast, options = {}) {
  if (typeof idOrLast !== "string" || !idOrLast.trim() || !/^[A-Za-z0-9_-]+$/.test(idOrLast.trim())) {
    throw createError("Invalid backup id", 400);
  }
  const key = idOrLast.trim();
  const env = options.env || process.env;
  const rawWorkspace = options.projectRoot || options.cwd || options.baseDir || null;
  const workspaceRoot = rawWorkspace ? assertNoSymlinkPath(path.resolve(String(rawWorkspace))) : null;
  const backups = listBackups(env);
  let found;
  if (key === "last") {
    const sessionId =
      typeof options.sessionId === "string" && options.sessionId.trim()
        ? options.sessionId.trim()
        : null;
    found = backups.find((b) => {
      if (b.restoredAt) return false;
      if (sessionId && b.sessionId !== sessionId && b.causalEnvelope?.session_id !== sessionId) {
        return false;
      }
      if (workspaceRoot) {
        if (b.projectRoot) {
          return path.resolve(b.projectRoot) === workspaceRoot;
        }
        const pathsInBackup = [
          ...(b.files || []).map((f) => f.originalPath),
          ...(b.createdFiles || []).map((f) => f.originalPath),
        ];
        if (
          pathsInBackup.length === 0 ||
          !pathsInBackup.every((p) => p === workspaceRoot || p.startsWith(workspaceRoot + path.sep))
        ) {
          return false;
        }
      }
      return true;
    });
  } else {
    found = backups.find((b) => b.id === key) || backups.find((b) => b.checkpointId === key);
  }
  if (!found) {
    throw createError(`Shadow backup not found: ${idOrLast}`, 404);
  }

  const originalSet = new Set([
    ...(found.files || []).map((f) => f.originalPath),
    ...(found.createdFiles || []).map((f) => f.originalPath),
  ]);
  let onlySet = null;
  if (Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0) {
    onlySet = new Set();
    for (const p of options.onlyPaths) {
      const norm = resolveSafeOriginalPath(p, rawWorkspace ? String(rawWorkspace) : null);
      if (!norm || !originalSet.has(norm)) {
        throw createError(`Refusing to restore outside original backup paths: ${p}`, 403);
      }
      onlySet.add(norm);
    }
  }

  if (options.targetPath !== undefined) {
    throw createError("Refusing to restore to custom targetPath outside original paths", 403);
  }

  const force = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);
  const restored = [];
  const removed = [];
  const skipped = [];

  for (const entry of found.files || []) {
    if (onlySet && !onlySet.has(entry.originalPath)) continue;
    if (!path.isAbsolute(entry.originalPath)) {
      throw createError(`Refusing non-absolute restore path: ${entry.originalPath}`, 403);
    }

    const srcFile = path.resolve(found.dir, entry.backupFile);
    if (!srcFile.startsWith(found.dir + path.sep) || !fs.existsSync(srcFile)) {
      skipped.push({ path: entry.originalPath, reason: "backup_file_missing" });
      continue;
    }

    let targetStat = null;
    try {
      assertNoSymlinkPath(entry.originalPath, workspaceRoot);
      targetStat = fs.lstatSync(entry.originalPath);
    } catch (err) {
      if (err && err.status === 403) {
        if (String(err.message || "").includes("escapes workspace root")) {
          throw err;
        }
        skipped.push({ path: entry.originalPath, reason: "symlink_refused" });
        continue;
      }
      if (!err || err.code !== "ENOENT") throw err;
    }

    if (targetStat && !targetStat.isFile()) {
      skipped.push({ path: entry.originalPath, reason: "non_regular_target" });
      continue;
    }

    if (targetStat && !force) {
      if (entry.afterSha256) {
        const currentSha256 = sha256Buffer(readRegularFileNoSymlink(entry.originalPath).buf);
        if (currentSha256 !== entry.afterSha256) {
          skipped.push({ path: entry.originalPath, reason: "modified_after_agent_edit" });
          continue;
        }
      } else if (targetStat.mtimeMs > Number(found.createdAt || 0)) {
        skipped.push({ path: entry.originalPath, reason: "newer_file_exists" });
        continue;
      }
    }

    if (!dryRun) {
      mkdirAnchoredNoSymlink(path.dirname(entry.originalPath), workspaceRoot);
      const restoreMode = targetStat ? (targetStat.mode & 0o777) || 0o644 : 0o644;
      writePrivateAtomicFile(entry.originalPath, fs.readFileSync(srcFile), {
        workspaceRoot,
        mode: restoreMode,
      });
    }
    restored.push(entry.originalPath);
  }

  for (const entry of found.createdFiles || []) {
    if (onlySet && !onlySet.has(entry.originalPath)) continue;
    if (!path.isAbsolute(entry.originalPath)) {
      throw createError(`Refusing non-absolute restore path: ${entry.originalPath}`, 403);
    }

    let targetStat = null;
    try {
      assertNoSymlinkPath(entry.originalPath, workspaceRoot);
      targetStat = fs.lstatSync(entry.originalPath);
    } catch (err) {
      if (err && err.status === 403) {
        if (String(err.message || "").includes("escapes workspace root")) {
          throw err;
        }
        skipped.push({ path: entry.originalPath, reason: "symlink_refused" });
        continue;
      }
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (!targetStat) continue;
    if (targetStat.isSymbolicLink()) {
      skipped.push({ path: entry.originalPath, reason: "symlink_refused" });
      continue;
    }
    if (!targetStat.isFile()) {
      skipped.push({ path: entry.originalPath, reason: "non_regular_target" });
      continue;
    }
    if (!force) {
      if (entry.afterSha256) {
        const currentSha256 = sha256Buffer(readRegularFileNoSymlink(entry.originalPath).buf);
        if (currentSha256 !== entry.afterSha256) {
          skipped.push({ path: entry.originalPath, reason: "modified_after_agent_edit" });
          continue;
        }
      } else if (targetStat.mtimeMs > Number(found.createdAt || 0) + 1500) {
        skipped.push({ path: entry.originalPath, reason: "newer_file_exists" });
        continue;
      }
    }
    if (!dryRun) {
      fs.unlinkSync(entry.originalPath);
    }
    removed.push(entry.originalPath);
  }

  if (!dryRun) {
    if (restored.length > 0 || removed.length > 0) {
      try {
        const manifest = JSON.parse(fs.readFileSync(found.manifestPath, "utf8"));
        manifest.restoredAt = Date.now();
        writePrivateAtomicFile(found.manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
      } catch {}
    }
    listCache.delete(resolveShadowBackupRoot(env));
  }
  return {
    id: found.id,
    checkpointId: found.checkpointId || found.id,
    dryRun,
    restored,
    removed,
    skipped,
  };
}

export function prune(retentionHours = 24, options = {}) {
  const env = options.env || process.env;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const hours = Number.isFinite(Number(retentionHours)) ? Math.max(0, Number(retentionHours)) : 24;
  const cutoff = now - hours * 3_600_000;
  const rootDir = resolveShadowBackupRoot(env);
  if (!fs.existsSync(rootDir)) {
    return { prunedIds: [], prunedCount: 0 };
  }

  const backups = listBackups(env);
  const prunedIds = [];

  for (const b of backups) {
    if (Number(b.createdAt || 0) < cutoff) {
      fs.rmSync(b.dir, { recursive: true, force: true });
      prunedIds.push(b.id);
    }
  }

  const dateDirs = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const d of dateDirs) {
    if (!d.isDirectory() || RESERVED_SHADOW_DIRS.has(d.name)) continue;
    const datePath = path.join(rootDir, d.name);
    try {
      const remaining = fs.readdirSync(datePath);
      if (remaining.length === 0) {
        fs.rmdirSync(datePath);
      }
    } catch {}
  }

  listCache.delete(rootDir);
  return { prunedIds, prunedCount: prunedIds.length };
}

function normalizeSha256(sha) {
  if (typeof sha !== "string") return null;
  const trimmed = sha.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : null;
}

function assertNotSymlinkIfExists(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw createError(`Refusing to follow symlink: ${targetPath}`, 403);
  }
  return st;
}

function assertNoSymlinkPath(targetPath, workspaceRoot = null) {
  const normalized = path.resolve(targetPath);
  const parsed = path.parse(normalized);
  let cursor = parsed.root;
  const rel = normalized.slice(parsed.root.length);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    const st = assertNotSymlinkIfExists(cursor);
    if (!st) break;
  }
  if (workspaceRoot) {
    const normRoot = path.resolve(workspaceRoot);
    assertNoSymlinkPath(normRoot, null);
    const realRoot = fs.realpathSync(normRoot);
    if (normalized !== realRoot && !normalized.startsWith(realRoot + path.sep)) {
      throw createError(`Target path escapes workspace root: ${targetPath}`, 403);
    }
  }
  return normalized;
}

function mkdirAnchoredNoSymlink(dirPath, workspaceRoot = null) {
  const normalized = assertNoSymlinkPath(dirPath, workspaceRoot);
  const parsed = path.parse(normalized);
  let cursor = parsed.root;
  const rel = normalized.slice(parsed.root.length);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    const st = assertNotSymlinkIfExists(cursor);
    if (!st) {
      fs.mkdirSync(cursor, { mode: 0o700 });
    } else if (!st.isDirectory()) {
      throw createError(`Expected directory at ${cursor}`, 403);
    }
  }
  const realDir = fs.realpathSync(normalized);
  if (workspaceRoot) {
    const realRoot = fs.realpathSync(path.resolve(workspaceRoot));
    if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
      throw createError(`Directory escape detected: ${dirPath}`, 403);
    }
  }
  return realDir;
}

function resolveCanonicalSubdir(rootDir, subdirName, createIfMissing) {
  const normalizedRoot = path.resolve(rootDir);
  assertNotSymlinkIfExists(normalizedRoot);
  if (createIfMissing) {
    fs.mkdirSync(normalizedRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(normalizedRoot, 0o700);
  } else {
    const rootStat = assertNotSymlinkIfExists(normalizedRoot);
    if (!rootStat) return null;
  }
  const realRoot = fs.realpathSync(normalizedRoot);
  const subdir = path.join(realRoot, subdirName);
  if (createIfMissing) {
    assertNotSymlinkIfExists(subdir);
    fs.mkdirSync(subdir, { recursive: true, mode: 0o700 });
    fs.chmodSync(subdir, 0o700);
  } else {
    const subStat = assertNotSymlinkIfExists(subdir);
    if (!subStat) return null;
    if (!subStat.isDirectory()) {
      throw createError(`Expected directory at ${subdir}`, 403);
    }
  }
  const realSub = fs.realpathSync(subdir);
  if (realSub !== path.join(realRoot, subdirName)) {
    throw createError(`Canonical path escape detected for ${subdirName}`, 403);
  }
  return realSub;
}

function readRegularFileNoSymlink(filePath, maxBytes = MAX_CAS_BLOB_BYTES) {
  assertNoSymlinkPath(filePath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw createError(`Refusing non-regular file: ${filePath}`, 403);
    }
    if (st.size > maxBytes) {
      throw createError(`File exceeds maximum size of ${maxBytes} bytes`, 413);
    }
    const buf = fs.readFileSync(fd);
    if (buf.length !== st.size || buf.length > maxBytes) {
      throw createError(`File size verification failed: ${filePath}`, 422);
    }
    return { buf, stat: st };
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivateAtomicFile(targetPath, data, { noClobber = false, workspaceRoot = null, mode = 0o600 } = {}) {
  assertNoSymlinkPath(targetPath, workspaceRoot);
  const dir = path.dirname(targetPath);
  const tmpName = `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(tmpPath, openFlags, mode);
  let closed = false;
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
    fs.chmodSync(tmpPath, mode);
    if (noClobber) {
      try {
        fs.linkSync(tmpPath, targetPath);
        fs.unlinkSync(tmpPath);
        return true;
      } catch (err) {
        if (err && err.code === "EEXIST") {
          try {
            fs.unlinkSync(tmpPath);
          } catch {}
          return false;
        }
        if (err && (err.code === "EPERM" || err.code === "EXDEV")) {
          if (fs.existsSync(targetPath)) {
            try {
              fs.unlinkSync(tmpPath);
            } catch {}
            return false;
          }
          fs.renameSync(tmpPath, targetPath);
          return true;
        }
        throw err;
      }
    }
    fs.renameSync(tmpPath, targetPath);
    return true;
  } catch (err) {
    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function putCasBlob(bytes, env = process.env) {
  if (!isChronosEnabled(env)) {
    throw createError("Chronos storage is disabled (CHRONOS_ENABLED=1 required)", 403);
  }
  let buf;
  if (Buffer.isBuffer(bytes)) {
    buf = bytes;
  } else if (bytes instanceof Uint8Array) {
    buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } else if (typeof bytes === "string") {
    buf = Buffer.from(bytes, "utf8");
  } else {
    throw createError("Invalid blob payload", 400);
  }
  if (buf.length > MAX_CAS_BLOB_BYTES) {
    throw createError(`Blob exceeds ${MAX_CAS_BLOB_BYTES} byte limit`, 413);
  }

  const sha256 = sha256Buffer(buf);
  const rootDir = resolveShadowBackupRoot(env);
  const objectsDir = resolveCanonicalSubdir(rootDir, "objects", true);
  const blobPath = path.join(objectsDir, `${sha256}.blob`);
  if (!blobPath.startsWith(objectsDir + path.sep)) {
    throw createError("Invalid CAS blob path", 403);
  }

  const existingStat = assertNotSymlinkIfExists(blobPath);
  if (existingStat) {
    if (!existingStat.isFile()) {
      throw createError("Refusing non-regular CAS target", 403);
    }
    const existing = readRegularFileNoSymlink(blobPath, MAX_CAS_BLOB_BYTES);
    if (sha256Buffer(existing.buf) !== sha256) {
      throw createError("Existing CAS blob failed integrity verification", 422);
    }
    const now = new Date();
    fs.utimesSync(blobPath, now, now);
    return { sha256, size: buf.length, path: blobPath, created: false };
  }

  const created = writePrivateAtomicFile(blobPath, buf, { noClobber: true });
  if (!created) {
    const existing = readRegularFileNoSymlink(blobPath, MAX_CAS_BLOB_BYTES);
    if (sha256Buffer(existing.buf) !== sha256) {
      throw createError("Concurrent CAS blob failed integrity verification", 422);
    }
  }
  return { sha256, size: buf.length, path: blobPath, created };
}

export function getCasBlob(sha, env = process.env) {
  if (!isChronosEnabled(env)) {
    return null;
  }
  const normalizedSha = normalizeSha256(sha);
  if (!normalizedSha) {
    throw createError("Invalid SHA-256 digest", 400);
  }
  const rootDir = resolveShadowBackupRoot(env);
  const objectsDir = resolveCanonicalSubdir(rootDir, "objects", false);
  if (!objectsDir) return null;
  const blobPath = path.join(objectsDir, `${normalizedSha}.blob`);
  if (!blobPath.startsWith(objectsDir + path.sep)) {
    throw createError("Invalid CAS blob path", 403);
  }
  const st = assertNotSymlinkIfExists(blobPath);
  if (!st) return null;
  const { buf } = readRegularFileNoSymlink(blobPath, MAX_CAS_BLOB_BYTES);
  if (sha256Buffer(buf) !== normalizedSha) {
    throw createError(`CAS blob digest mismatch for ${normalizedSha}`, 422);
  }
  return buf;
}

export function getCasStats(env = process.env) {
  const rootDir = resolveShadowBackupRoot(env);
  const objectsDir = path.join(rootDir, "objects");
  if (!isChronosEnabled(env)) {
    return {
      enabled: false,
      rootDir,
      objectsDir,
      objectCount: 0,
      totalBytes: 0,
      maxBlobBytes: MAX_CAS_BLOB_BYTES,
    };
  }
  const canonicalObjectsDir = resolveCanonicalSubdir(rootDir, "objects", false);
  if (!canonicalObjectsDir) {
    return {
      enabled: true,
      rootDir,
      objectsDir,
      objectCount: 0,
      totalBytes: 0,
      maxBlobBytes: MAX_CAS_BLOB_BYTES,
    };
  }
  let objectCount = 0;
  let totalBytes = 0;
  const entries = fs.readdirSync(canonicalObjectsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!/^[0-9a-f]{64}\.blob$/.test(entry.name)) continue;
    const st = fs.lstatSync(path.join(canonicalObjectsDir, entry.name));
    if (st.isSymbolicLink() || !st.isFile()) continue;
    objectCount += 1;
    totalBytes += st.size;
  }
  return {
    enabled: true,
    rootDir,
    objectsDir: canonicalObjectsDir,
    objectCount,
    totalBytes,
    maxBlobBytes: MAX_CAS_BLOB_BYTES,
  };
}

function loadBackupEntryBytes(found, entry, env) {
  const targetSha = normalizeSha256(entry.sha256);
  if (!targetSha) {
    return { ok: false, status: "unknown", reason: "unknown_hash" };
  }
  if (entry.backupFile) {
    const srcFile = path.resolve(found.dir, entry.backupFile);
    if (srcFile.startsWith(found.dir + path.sep)) {
      const st = assertNotSymlinkIfExists(srcFile);
      if (st && st.isFile()) {
        const { buf } = readRegularFileNoSymlink(srcFile, MAX_CAS_BLOB_BYTES);
        if (sha256Buffer(buf) !== targetSha) {
          return { ok: false, status: "unknown", reason: "corrupt_backup_state" };
        }
        return { ok: true, buf, sha256: targetSha };
      }
    }
  }
  const casBuf = getCasBlob(targetSha, env);
  if (casBuf) {
    return { ok: true, buf: casBuf, sha256: targetSha };
  }
  return { ok: false, status: "unknown", reason: "missing_backup_state" };
}

export function previewRestore(id, options = {}) {
  const env = options.env || process.env;
  if (!isChronosEnabled(env)) {
    return {
      status: "disabled",
      canApply: false,
      id: typeof id === "string" ? id.trim() : null,
      entries: [],
      summary: { ready: 0, unchanged: 0, conflict: 0, unknown: 0 },
    };
  }
  const casEntries = Array.isArray(options.casEntries) ? options.casEntries : null;
  let found = null;
  if (casEntries) {
    found = {
      id: typeof id === "string" && id.trim() ? id.trim() : "cas",
      files: casEntries.map((c) => ({
        originalPath: typeof c?.path === "string" ? c.path : "",
        sha256: c?.sha256,
        expectedCurrentSha256: c?.expectedCurrentSha256,
      })),
    };
  } else {
    if (typeof id !== "string" || !id.trim() || !/^[A-Za-z0-9_-]+$/.test(id.trim())) {
      throw createError("Invalid backup id", 400);
    }
    const backups = listBackups(env);
    found = backups.find((b) => b.id === id.trim());
    if (!found) {
      throw createError(`Shadow backup not found: ${id}`, 404);
    }
  }
  const workspaceRoot = options.workspaceRoot ? path.resolve(String(options.workspaceRoot)) : null;

  const expectedHashes = options.expectedHashes && typeof options.expectedHashes === "object" ? options.expectedHashes : null;
  const originalSet = new Set((found.files || []).map((f) => f.originalPath));
  let onlySet = null;
  if (Array.isArray(options.onlyPaths) && options.onlyPaths.length > 0) {
    onlySet = new Set();
    for (const p of options.onlyPaths) {
      const norm = resolveSafeOriginalPath(p);
      if (!norm || !originalSet.has(norm)) {
        throw createError(`Refusing to restore outside original backup paths: ${p}`, 403);
      }
      onlySet.add(norm);
    }
  }

  const entries = [];
  const summary = { ready: 0, unchanged: 0, conflict: 0, unknown: 0 };

  for (const entry of found.files || []) {
    if (onlySet && !onlySet.has(entry.originalPath)) continue;
    if (typeof entry.originalPath !== "string" || !path.isAbsolute(entry.originalPath) || entry.originalPath.includes("\0")) {
      summary.conflict += 1;
      entries.push({ path: entry.originalPath, status: "conflict", reason: "invalid_target_path" });
      continue;
    }

    const source = loadBackupEntryBytes(found, entry, env);
    if (!source.ok) {
      summary.unknown += 1;
      entries.push({
        path: entry.originalPath,
        status: "unknown",
        reason: source.reason,
        targetSha256: normalizeSha256(entry.sha256),
      });
      continue;
    }

    let currentStat = null;
    try {
      assertNoSymlinkPath(entry.originalPath, workspaceRoot);
      currentStat = assertNotSymlinkIfExists(entry.originalPath);
    } catch {
      summary.conflict += 1;
      entries.push({
        path: entry.originalPath,
        status: "conflict",
        reason: "symlink_target",
        targetSha256: source.sha256,
      });
      continue;
    }

    const expectedCurrent = expectedHashes && Object.prototype.hasOwnProperty.call(expectedHashes, entry.originalPath)
      ? expectedHashes[entry.originalPath]
      : entry.expectedCurrentSha256;

    if (!currentStat) {
      if (expectedCurrent !== undefined && expectedCurrent !== null) {
        summary.conflict += 1;
        entries.push({
          path: entry.originalPath,
          status: "conflict",
          reason: "drift_missing_target",
          currentSha256: null,
          expectedCurrentSha256: expectedCurrent,
          targetSha256: source.sha256,
        });
      } else {
        summary.ready += 1;
        entries.push({
          path: entry.originalPath,
          status: "ready",
          action: "create",
          currentSha256: null,
          targetSha256: source.sha256,
        });
      }
      continue;
    }

    if (!currentStat.isFile()) {
      summary.conflict += 1;
      entries.push({
        path: entry.originalPath,
        status: "conflict",
        reason: "non_regular_target",
        targetSha256: source.sha256,
      });
      continue;
    }

    const { buf: currentBuf } = readRegularFileNoSymlink(entry.originalPath, MAX_CAS_BLOB_BYTES);
    const currentSha256 = sha256Buffer(currentBuf);

    if (currentSha256 === source.sha256) {
      if (expectedCurrent !== undefined && expectedCurrent !== currentSha256) {
        summary.conflict += 1;
        entries.push({
          path: entry.originalPath,
          status: "conflict",
          reason: "drift",
          currentSha256,
          expectedCurrentSha256: expectedCurrent,
          targetSha256: source.sha256,
        });
      } else {
        summary.unchanged += 1;
        entries.push({
          path: entry.originalPath,
          status: "unchanged",
          action: "noop",
          currentSha256,
          targetSha256: source.sha256,
        });
      }
      continue;
    }

    if (expectedCurrent !== undefined) {
      if (currentSha256 === normalizeSha256(expectedCurrent)) {
        summary.ready += 1;
        entries.push({
          path: entry.originalPath,
          status: "ready",
          action: "overwrite",
          currentSha256,
          targetSha256: source.sha256,
        });
      } else {
        summary.conflict += 1;
        entries.push({
          path: entry.originalPath,
          status: "conflict",
          reason: "drift",
          currentSha256,
          expectedCurrentSha256: expectedCurrent,
          targetSha256: source.sha256,
        });
      }
      continue;
    }

    summary.conflict += 1;
    entries.push({
      path: entry.originalPath,
      status: "conflict",
      reason: "drift",
      currentSha256,
      expectedCurrentSha256: source.sha256,
      targetSha256: source.sha256,
    });
  }

  const canApply = summary.conflict === 0 && summary.unknown === 0;
  const status = !canApply ? (summary.conflict > 0 ? "conflict" : "unknown") : summary.ready > 0 ? "ready" : "unchanged";
  return {
    status,
    canApply,
    id: found.id,
    entries,
    summary,
  };
}

export function applyRestore(id, options = {}) {
  const env = options.env || process.env;
  if (!isChronosEnabled(env)) {
    return {
      ok: false,
      status: "unsupported",
      reason: "chronos_disabled",
      applied: [],
    };
  }
  const hasOwnerAction =
    options.ownerAction === true ||
    (typeof options.ownerAction === "string" && options.ownerAction.trim().length > 0);
  const preview = previewRestore(id, options);

  if (!hasOwnerAction) {
    return {
      ok: false,
      status: "unsupported",
      reason: "explicit_owner_action_required",
      preview,
      applied: [],
    };
  }
  if (options.force) {
    return {
      ok: false,
      status: "unsupported",
      reason: "force_not_supported_on_drift",
      preview,
      applied: [],
    };
  }
  if (!preview.canApply) {
    return {
      ok: false,
      status: "unsupported",
      reason: preview.summary.conflict > 0 ? "drift_or_conflict" : "unknown_state",
      preview,
      applied: [],
    };
  }

  const readyEntries = preview.entries.filter((e) => e.status === "ready");
  if (readyEntries.length === 0) {
    return {
      ok: true,
      status: "noop",
      preview,
      applied: [],
    };
  }

  const workspaceRoot = options.workspaceRoot ? path.resolve(String(options.workspaceRoot)) : null;
  const casEntries = Array.isArray(options.casEntries) ? options.casEntries : null;
  const found = casEntries
    ? {
        id: preview.id,
        files: casEntries.map((c) => ({
          originalPath: typeof c?.path === "string" ? c.path : "",
          sha256: c?.sha256,
        })),
      }
    : listBackups(env).find((b) => b.id === preview.id);
  const entryMap = new Map((found.files || []).map((f) => [f.originalPath, f]));

  const existingTargets = readyEntries.filter((e) => e.action === "overwrite").map((e) => e.path);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const checkpoint = existingTargets.length > 0 ? backup(existingTargets, { env, now }) : null;

  const rootDir = resolveShadowBackupRoot(env);
  const journalsDir = resolveCanonicalSubdir(rootDir, "journals", true);
  const journalId = `${now}-${crypto.randomBytes(6).toString("hex")}`;
  const journalPath = path.join(journalsDir, `${journalId}.json`);
  const journal = {
    id: journalId,
    backupId: preview.id,
    checkpointId: checkpoint ? checkpoint.id : null,
    ownerAction: options.ownerAction,
    createdAt: now,
    status: "pending",
    entries: readyEntries.map((e) => ({
      originalPath: e.path,
      action: e.action,
      previousSha256: e.currentSha256,
      targetSha256: e.targetSha256,
      status: "pending",
    })),
  };
  writePrivateAtomicFile(journalPath, Buffer.from(JSON.stringify(journal, null, 2), "utf8"));

  const applied = [];
  const rollbackPartial = () => {
    const rollbackErrors = [];
    let restoredCount = 0;
    let unlinkedCount = 0;
    const overwritten = applied.filter((p) => entryMap.has(p) && readyEntries.find((e) => e.path === p)?.action === "overwrite");
    const created = applied.filter((p) => readyEntries.find((e) => e.path === p)?.action === "create");
    if (checkpoint && overwritten.length > 0) {
      const cpMap = new Map((checkpoint.files || []).map((f) => [f.originalPath, f]));
      for (const targetPath of overwritten) {
        try {
          const cpEntry = cpMap.get(targetPath);
          const cpBytes = cpEntry ? loadBackupEntryBytes(checkpoint, cpEntry, env) : null;
          if (!cpBytes || !cpBytes.ok) {
            rollbackErrors.push({ path: targetPath, reason: "checkpoint_missing" });
            continue;
          }
          mkdirAnchoredNoSymlink(path.dirname(targetPath), workspaceRoot);
          writePrivateAtomicFile(targetPath, cpBytes.buf, { workspaceRoot });
          restoredCount += 1;
        } catch (rbErr) {
          rollbackErrors.push({ path: targetPath, reason: rbErr?.message || "rollback_write_failed" });
        }
      }
    }
    for (const createdPath of created) {
      try {
        assertNoSymlinkPath(createdPath, workspaceRoot);
        if (fs.existsSync(createdPath)) {
          fs.unlinkSync(createdPath);
          unlinkedCount += 1;
        }
      } catch (rbErr) {
        rollbackErrors.push({ path: createdPath, reason: rbErr?.message || "rollback_unlink_failed" });
      }
    }
    journal.rollback = {
      ok: rollbackErrors.length === 0,
      restoredCount,
      unlinkedCount,
      errors: rollbackErrors,
    };
    try {
      writePrivateAtomicFile(journalPath, Buffer.from(JSON.stringify(journal, null, 2), "utf8"));
    } catch {}
  };

  for (let i = 0; i < readyEntries.length; i += 1) {
    const item = readyEntries[i];
    const manifestEntry = entryMap.get(item.path);
    const source = loadBackupEntryBytes(found, manifestEntry, env);
    if (!source.ok || source.sha256 !== item.targetSha256) {
      journal.status = "aborted_source_mismatch";
      writePrivateAtomicFile(journalPath, Buffer.from(JSON.stringify(journal, null, 2), "utf8"));
      rollbackPartial();
      return {
        ok: false,
        status: "unsupported",
        reason: "source_verification_failed",
        journalId,
        checkpointId: checkpoint ? checkpoint.id : null,
        failedPath: item.path,
        applied: [],
      };
    }

    try {
      assertNoSymlinkPath(item.path, workspaceRoot);
      const currentStat = assertNotSymlinkIfExists(item.path);
      if (item.currentSha256 === null) {
        if (currentStat !== null) {
          throw createError("Target appeared during apply", 409);
        }
      } else {
        if (!currentStat || !currentStat.isFile()) {
          throw createError("Target missing or non-file during apply", 409);
        }
        const { buf: curBuf } = readRegularFileNoSymlink(item.path, MAX_CAS_BLOB_BYTES);
        if (sha256Buffer(curBuf) !== item.currentSha256) {
          throw createError("Target drifted during apply", 409);
        }
      }
    } catch (checkErr) {
      const isSymlinkOrEscape = checkErr?.status === 403;
      journal.status = isSymlinkOrEscape ? "aborted_symlink_or_escape" : "aborted_drift";
      journal.entries[i].status = "conflict";
      writePrivateAtomicFile(journalPath, Buffer.from(JSON.stringify(journal, null, 2), "utf8"));
      rollbackPartial();
      return {
        ok: false,
        status: "conflict",
        reason: isSymlinkOrEscape ? "symlink_or_escape" : "drift_during_apply",
        journalId,
        checkpointId: checkpoint ? checkpoint.id : null,
        failedPath: item.path,
        applied: [],
      };
    }

    try {
      mkdirAnchoredNoSymlink(path.dirname(item.path), workspaceRoot);
      writePrivateAtomicFile(item.path, source.buf, { workspaceRoot });
      journal.entries[i].status = "applied";
      applied.push(item.path);
    } catch (writeErr) {
      journal.status = "aborted_write_error";
      journal.entries[i].status = "error";
      journal.error = String(writeErr?.message || writeErr || "write_failed").slice(0, 300);
      writePrivateAtomicFile(journalPath, Buffer.from(JSON.stringify(journal, null, 2), "utf8"));
      rollbackPartial();
      return {
        ok: false,
        status: writeErr?.status === 403 ? "conflict" : "error",
        reason: writeErr?.status === 403 ? "symlink_or_escape" : "write_failed",
        journalId,
        checkpointId: checkpoint ? checkpoint.id : null,
        failedPath: item.path,
        applied: [],
      };
    }
  }

  journal.status = "completed";
  writePrivateAtomicFile(journalPath, Buffer.from(JSON.stringify(journal, null, 2), "utf8"));
  listCache.delete(rootDir);

  return {
    ok: true,
    status: "applied",
    id: preview.id,
    journalId,
    checkpointId: checkpoint ? checkpoint.id : null,
    applied,
  };
}
