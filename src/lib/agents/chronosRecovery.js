import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extractCausalEnvelope } from "open-sse/utils/sessionManager.js";
import {
  getCasBlob,
  isChronosEnabled,
  MAX_CAS_BLOB_BYTES,
  resolveShadowBackupRoot,
} from "@/lib/agents/shadowBackup";

export const DEFAULT_MAX_RECOVERY_FILES = 500;
export const DEFAULT_MAX_RECOVERY_TOTAL_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_RECOVERY_COPIES = 20;

const BACKUP_ID_RE = /^[a-f0-9]{16}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const RESERVED_SHADOW_DIRS = new Set(["objects", "journals"]);

function createError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function normalizeSha256(sha) {
  if (typeof sha !== "string") return null;
  const trimmed = sha.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : null;
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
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

function assertNoSymlinkPath(targetPath, rootBound = null) {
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
  if (rootBound) {
    const normRoot = path.resolve(rootBound);
    assertNoSymlinkPath(normRoot, null);
    const realRoot = fs.realpathSync(normRoot);
    if (normalized !== realRoot && !normalized.startsWith(realRoot + path.sep)) {
      throw createError(`Target path escapes root: ${targetPath}`, 403);
    }
  }
  return normalized;
}

function mkdirAnchoredNoSymlink(dirPath, rootBound = null) {
  const normalized = assertNoSymlinkPath(dirPath, rootBound);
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
  if (rootBound) {
    const realRoot = fs.realpathSync(path.resolve(rootBound));
    if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
      throw createError(`Directory escape detected: ${dirPath}`, 403);
    }
  }
  return realDir;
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

function writeExclusivePrivateFile(targetPath, data, rootBound) {
  assertNoSymlinkPath(targetPath, rootBound);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(targetPath, flags, 0o600);
  let closed = false;
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
    fs.chmodSync(targetPath, 0o600);
  } catch (err) {
    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    throw err;
  }
}

function isInsideOrEqual(candidate, parent) {
  const rel = path.relative(parent, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveWorkspaceRoot(rawRoot) {
  if (!rawRoot || typeof rawRoot !== "string" || !path.isAbsolute(rawRoot)) {
    throw createError("Workspace not configured", 503);
  }
  assertNoSymlinkPath(rawRoot);
  const real = fs.realpathSync(rawRoot);
  if (real === path.parse(real).root || !fs.statSync(real).isDirectory()) {
    throw createError("Invalid workspace", 503);
  }
  return real;
}

function resolveRecoveryRoot(workspaceRoot, env) {
  const configured = env.CHRONOS_RECOVERY_ROOT;
  const rawRoot = configured
    ? String(configured)
    : path.join(path.dirname(resolveShadowBackupRoot(env)), "chronos-recoveries");

  if (!path.isAbsolute(rawRoot) || rawRoot.includes("\0")) {
    throw createError("Invalid recovery root configuration", 503);
  }

  const normalized = path.resolve(rawRoot);
  if (normalized === path.parse(normalized).root) {
    throw createError("Invalid recovery root configuration", 503);
  }

  const realRecovery = mkdirAnchoredNoSymlink(normalized);
  try {
    fs.chmodSync(realRecovery, 0o700);
  } catch {}

  if (isInsideOrEqual(realRecovery, workspaceRoot) || isInsideOrEqual(workspaceRoot, realRecovery)) {
    throw createError("Recovery root must be outside workspace", 403);
  }

  return realRecovery;
}

function findStoredBackup(id, env) {
  const rootDir = resolveShadowBackupRoot(env);
  const rootStat = assertNotSymlinkIfExists(rootDir);
  if (!rootStat || !rootStat.isDirectory()) {
    throw createError(`Shadow backup not found: ${id}`, 404);
  }
  assertNoSymlinkPath(rootDir);
  const realRoot = fs.realpathSync(rootDir);

  const dateEntries = fs.readdirSync(realRoot, { withFileTypes: true });
  for (const d of dateEntries) {
    if (d.isSymbolicLink() || !d.isDirectory() || RESERVED_SHADOW_DIRS.has(d.name)) continue;
    const dateDir = path.join(realRoot, d.name);
    const backupDir = path.join(dateDir, id);
    const dirStat = assertNotSymlinkIfExists(backupDir);
    if (!dirStat || !dirStat.isDirectory()) continue;

    const manifestPath = path.join(backupDir, "manifest.json");
    const manStat = assertNotSymlinkIfExists(manifestPath);
    if (!manStat) {
      throw createError("Incomplete backup: missing manifest", 422);
    }

    const { buf } = readRegularFileNoSymlink(manifestPath, MAX_CAS_BLOB_BYTES);
    let manifest;
    try {
      manifest = JSON.parse(buf.toString("utf8"));
    } catch {
      throw createError("Corrupt backup manifest", 422);
    }

    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || manifest.id !== id) {
      throw createError("Invalid backup manifest", 422);
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      throw createError("Incomplete backup manifest: no file entries", 422);
    }

    return {
      id: manifest.id,
      createdAt: Number.isFinite(Number(manifest.createdAt)) ? Number(manifest.createdAt) : null,
      dir: fs.realpathSync(backupDir),
      causalEnvelope:
        manifest.causalEnvelope && typeof manifest.causalEnvelope === "object"
          ? extractCausalEnvelope(manifest.causalEnvelope)
          : null,
      files: manifest.files,
    };
  }

  throw createError(`Shadow backup not found: ${id}`, 404);
}

function loadAndVerifyBackupEntry(found, entry, workspaceRoot, env) {
  if (!entry || typeof entry !== "object") {
    throw createError("Incomplete backup manifest entry", 422);
  }
  if (typeof entry.originalPath !== "string" || !path.isAbsolute(entry.originalPath) || entry.originalPath.includes("\0")) {
    throw createError("Invalid originalPath in backup manifest", 422);
  }

  const rel = path.relative(workspaceRoot, path.resolve(entry.originalPath));
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw createError("Backup not in workspace", 403);
  }

  const expectedSha = normalizeSha256(entry.sha256);
  if (!expectedSha) {
    throw createError(`Missing or invalid digest for ${rel}`, 422);
  }

  let buf = null;
  if (entry.backupFile !== undefined && entry.backupFile !== null) {
    if (typeof entry.backupFile !== "string" || !entry.backupFile || entry.backupFile.includes("\0")) {
      throw createError(`Invalid backupFile reference for ${rel}`, 422);
    }
    const srcFile = path.resolve(found.dir, entry.backupFile);
    if (!srcFile.startsWith(found.dir + path.sep)) {
      throw createError(`Backup file escapes backup directory for ${rel}`, 403);
    }
    const st = assertNotSymlinkIfExists(srcFile);
    if (!st) {
      throw createError(`Missing backup file for ${rel}`, 422);
    }
    buf = readRegularFileNoSymlink(srcFile, MAX_CAS_BLOB_BYTES).buf;
  } else {
    buf = getCasBlob(expectedSha, env);
    if (!buf) {
      throw createError(`Missing backup state for ${rel}`, 422);
    }
  }

  if (entry.size !== undefined && entry.size !== null) {
    if (!Number.isInteger(entry.size) || entry.size < 0 || buf.length !== entry.size) {
      throw createError(`Backup file size mismatch for ${rel}`, 422);
    }
  }

  const actualSha = sha256Buffer(buf);
  if (actualSha !== expectedSha) {
    throw createError(`Backup digest mismatch for ${rel}`, 422);
  }

  return {
    originalPath: entry.originalPath,
    relativePath: rel,
    sha256: expectedSha,
    size: buf.length,
    buf,
  };
}

function countExistingRecoveryCopies(recoveryRoot) {
  const entries = fs.readdirSync(recoveryRoot, { withFileTypes: true });
  let count = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (entry.name.startsWith("copy-") || entry.name.startsWith(".staging-")) {
      count += 1;
    }
  }
  return count;
}

export function recoverToNewCopy(id, options = {}) {
  const env = options.env || process.env;
  if (!isChronosEnabled(env)) {
    throw createError("Chronos flight recorder is disabled", 503);
  }
  if (options.confirm !== true) {
    throw createError("Explicit confirmation required", 400);
  }
  if (typeof id !== "string" || !BACKUP_ID_RE.test(id)) {
    throw createError("Expected a stored backup id", 400);
  }

  const workspaceRoot = resolveWorkspaceRoot(options.workspaceRoot ?? env.CHRONOS_WORKSPACE_ROOT);
  const recoveryRoot = resolveRecoveryRoot(workspaceRoot, env);

  const maxFiles = parsePositiveInt(options.maxFiles ?? env.CHRONOS_RECOVERY_MAX_FILES, DEFAULT_MAX_RECOVERY_FILES);
  const maxTotalBytes = parsePositiveInt(
    options.maxTotalBytes ?? env.CHRONOS_RECOVERY_MAX_BYTES,
    DEFAULT_MAX_RECOVERY_TOTAL_BYTES
  );
  const maxCopies = parsePositiveInt(options.maxCopies ?? env.CHRONOS_RECOVERY_MAX_COPIES, DEFAULT_MAX_RECOVERY_COPIES);

  if (countExistingRecoveryCopies(recoveryRoot) >= maxCopies) {
    throw createError("Recovery copy quota exceeded", 429);
  }

  const found = findStoredBackup(id, env);
  if (found.files.length > maxFiles) {
    throw createError(`Backup exceeds recovery file quota (${maxFiles})`, 413);
  }

  const verifiedEntries = [];
  const seenRelPaths = new Set();
  let totalBytes = 0;

  for (const rawEntry of found.files) {
    const verified = loadAndVerifyBackupEntry(found, rawEntry, workspaceRoot, env);
    if (seenRelPaths.has(verified.relativePath)) {
      throw createError(`Duplicate relative path in backup manifest: ${verified.relativePath}`, 422);
    }
    seenRelPaths.add(verified.relativePath);
    totalBytes += verified.size;
    if (totalBytes > maxTotalBytes) {
      throw createError(`Backup exceeds recovery byte quota (${maxTotalBytes})`, 413);
    }
    verifiedEntries.push(verified);
  }

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const suffix = `${id}-${now}-${crypto.randomBytes(6).toString("hex")}`;
  const stagingDir = path.join(recoveryRoot, `.staging-${suffix}`);
  const finalDir = path.join(recoveryRoot, `copy-${suffix}`);

  assertNotSymlinkIfExists(stagingDir);
  assertNotSymlinkIfExists(finalDir);
  if (fs.existsSync(finalDir)) {
    throw createError("Recovery destination collision", 409);
  }

  fs.mkdirSync(stagingDir, { mode: 0o700 });
  fs.chmodSync(stagingDir, 0o700);

  const outputFiles = [];
  try {
    const realStaging = fs.realpathSync(stagingDir);
    for (const item of verifiedEntries) {
      const stagedTarget = path.join(realStaging, item.relativePath);
      mkdirAnchoredNoSymlink(path.dirname(stagedTarget), realStaging);
      writeExclusivePrivateFile(stagedTarget, item.buf, realStaging);
      outputFiles.push({
        originalPath: item.originalPath,
        relativePath: item.relativePath,
        recoveredPath: path.join(finalDir, item.relativePath),
        sha256: item.sha256,
        size: item.size,
      });
    }
    fs.renameSync(realStaging, finalDir);
  } catch (err) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }

  return {
    ok: true,
    mode: "copy",
    id: found.id,
    backupCreatedAt: found.createdAt,
    outputDir: finalDir,
    fileCount: outputFiles.length,
    totalBytes,
    partialBackup: true,
    note: "Recovered backed-up file copies only; does not reconstruct full session state.",
    files: outputFiles,
  };
}
