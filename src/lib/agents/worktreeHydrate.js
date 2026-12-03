import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_SYMLINK_DIRS = Object.freeze(["node_modules", "tests/node_modules"]);

function isWithinDir(target, dir) {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function validateDirectoryRoot(rawPath, label) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error(`${label} must be a non-empty directory path`);
  }
  const resolved = path.resolve(rawPath.trim());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    throw new Error(`${label} does not exist: ${resolved} (${err?.code || err?.message})`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} is not a directory: ${resolved}`);
  }
  return fs.realpathSync(resolved);
}

function validateRelativeEntryPath(rawPath, label) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error(`Invalid ${label} path: ${String(rawPath)}`);
  }
  const trimmed = rawPath.trim();
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new Error(`Absolute path is disallowed for ${label}: ${trimmed}`);
  }
  const segments = trimmed.split(/[/\\]+/);
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`Path traversal segment is disallowed for ${label}: ${trimmed}`);
  }
  const cleanedSegments = segments.filter((seg) => seg !== "" && seg !== ".");
  if (cleanedSegments.length === 0) {
    throw new Error(`Empty relative path for ${label}: ${trimmed}`);
  }
  return cleanedSegments.join(path.sep);
}

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function assertNoSymlinkEscape(targetPath, rootDir, label) {
  const rel = path.relative(rootDir, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes root for ${label}: ${targetPath}`);
  }
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = rootDir;
  for (const seg of segments) {
    current = path.join(current, seg);
    const st = lstatSafe(current);
    if (!st) break;
    if (st.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = fs.realpathSync(current);
      } catch (err) {
        throw new Error(`Broken symlink in ${label}: ${current} (${err?.code || err?.message})`);
      }
      if (!isWithinDir(realTarget, rootDir)) {
        throw new Error(`Symlink escape blocked for ${label}: ${current} -> ${realTarget}`);
      }
    }
  }
}

function hasAnySymlinkInChain(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return true;
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = rootDir;
  for (const seg of segments) {
    current = path.join(current, seg);
    const st = lstatSafe(current);
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function resolveCargoTargetDir(realRepoRoot, sharedCargoTarget) {
  if (sharedCargoTarget === false) {
    return null;
  }
  const repoTarget = path.join(realRepoRoot, "rust", "agent-board-hook", "target");
  const st = lstatSafe(repoTarget);
  if (st) {
    assertNoSymlinkEscape(repoTarget, realRepoRoot, "CARGO_TARGET_DIR");
    const realTarget = fs.realpathSync(repoTarget);
    if (fs.statSync(realTarget).isDirectory() && isWithinDir(realTarget, realRepoRoot)) {
      return realTarget;
    }
  }
  if (typeof sharedCargoTarget === "string" && sharedCargoTarget.trim()) {
    const raw = sharedCargoTarget.trim();
    if (raw.includes("\0")) {
      throw new Error("sharedCargoTarget contains null byte");
    }
    const segments = raw.split(/[/\\]+/);
    if (segments.some((seg) => seg === "..")) {
      throw new Error(`Path traversal segment is disallowed for sharedCargoTarget: ${raw}`);
    }
    return path.resolve(raw);
  }
  return path.join(os.homedir(), ".cache", "9router", "cargo-target");
}

export function hydrateWorktree({
  repoRoot,
  worktreeRoot,
  symlinkDirs = DEFAULT_SYMLINK_DIRS,
  copyFiles = [],
  envFiles = [],
  sharedCargoTarget = true,
  dryRun = false,
} = {}) {
  const realRepoRoot = validateDirectoryRoot(repoRoot, "repoRoot");
  const realWorktreeRoot = validateDirectoryRoot(worktreeRoot, "worktreeRoot");

  if (realRepoRoot === realWorktreeRoot) {
    throw new Error("repoRoot and worktreeRoot must be distinct real directories");
  }

  const cargoTargetDir = resolveCargoTargetDir(realRepoRoot, sharedCargoTarget);

  const dirList = Array.isArray(symlinkDirs) ? symlinkDirs : [];
  const validatedSymlinkRels = dirList.map((rawEntry) =>
    validateRelativeEntryPath(rawEntry, "symlinkDirs")
  );

  const rawCopySpecs = [];
  if (Array.isArray(copyFiles)) {
    for (const entry of copyFiles) {
      rawCopySpecs.push({ raw: entry, isEnv: false });
    }
  }
  if (Array.isArray(envFiles)) {
    for (const entry of envFiles) {
      rawCopySpecs.push({ raw: entry, isEnv: true });
    }
  }

  const seenCopyRel = new Set();
  const validatedCopySpecs = [];
  for (const spec of rawCopySpecs) {
    const rel = validateRelativeEntryPath(spec.raw, spec.isEnv ? "envFiles" : "copyFiles");
    if (seenCopyRel.has(rel)) continue;
    seenCopyRel.add(rel);
    validatedCopySpecs.push({
      rel,
      isEnv: spec.isEnv || path.basename(rel).startsWith(".env"),
    });
  }

  const symlinksPlanned = [];
  const filesPlanned = [];
  const skipped = [];

  for (const rel of validatedSymlinkRels) {
    const srcPath = path.join(realRepoRoot, rel);
    const destPath = path.join(realWorktreeRoot, rel);

    assertNoSymlinkEscape(srcPath, realRepoRoot, `symlink source ${rel}`);
    assertNoSymlinkEscape(path.dirname(destPath), realWorktreeRoot, `symlink destination parent ${rel}`);

    const srcLstat = lstatSafe(srcPath);
    if (!srcLstat) {
      skipped.push({ path: rel, reason: "missing_source", kind: "symlink" });
      continue;
    }

    const realSrc = fs.realpathSync(srcPath);
    if (!isWithinDir(realSrc, realRepoRoot)) {
      throw new Error(`Symlink escape blocked for symlink source ${rel}: ${realSrc}`);
    }
    if (!fs.statSync(realSrc).isDirectory()) {
      skipped.push({ path: rel, reason: "source_not_directory", kind: "symlink" });
      continue;
    }

    const destLstat = lstatSafe(destPath);
    if (destLstat) {
      skipped.push({ path: rel, reason: "destination_exists", kind: "symlink" });
      continue;
    }

    symlinksPlanned.push({
      path: rel,
      source: realSrc,
      target: destPath,
    });
  }

  for (const spec of validatedCopySpecs) {
    const { rel, isEnv } = spec;
    const srcPath = path.join(realRepoRoot, rel);
    const destPath = path.join(realWorktreeRoot, rel);

    assertNoSymlinkEscape(destPath, realWorktreeRoot, `copy destination ${rel}`);

    const srcLstat = lstatSafe(srcPath);
    if (!srcLstat) {
      skipped.push({ path: rel, reason: "missing_source", kind: "copy" });
      continue;
    }

    if (srcLstat.isSymbolicLink() || hasAnySymlinkInChain(srcPath, realRepoRoot)) {
      skipped.push({ path: rel, reason: "unsafe_symlink_source", kind: "copy" });
      continue;
    }

    if (!srcLstat.isFile()) {
      skipped.push({ path: rel, reason: "not_regular_file", kind: "copy" });
      continue;
    }

    const realSrc = fs.realpathSync(srcPath);
    if (!isWithinDir(realSrc, realRepoRoot)) {
      skipped.push({ path: rel, reason: "unsafe_symlink_source", kind: "copy" });
      continue;
    }

    const destLstat = lstatSafe(destPath);
    if (destLstat) {
      skipped.push({
        path: rel,
        reason: destLstat.isSymbolicLink() ? "destination_is_symlink" : "destination_exists",
        kind: "copy",
      });
      continue;
    }

    filesPlanned.push({
      path: rel,
      source: realSrc,
      target: destPath,
      mode: isEnv ? 0o600 : null,
    });
  }

  if (!dryRun) {
    for (const item of symlinksPlanned) {
      const destParent = path.dirname(item.target);
      fs.mkdirSync(destParent, { recursive: true });
      const realDestParent = fs.realpathSync(destParent);
      if (!isWithinDir(realDestParent, realWorktreeRoot)) {
        throw new Error(`Destination parent escapes worktreeRoot: ${destParent}`);
      }
      fs.symlinkSync(item.source, item.target, "dir");
    }

    for (const item of filesPlanned) {
      const destParent = path.dirname(item.target);
      fs.mkdirSync(destParent, { recursive: true });
      const realDestParent = fs.realpathSync(destParent);
      if (!isWithinDir(realDestParent, realWorktreeRoot)) {
        throw new Error(`Destination parent escapes worktreeRoot: ${destParent}`);
      }
      fs.copyFileSync(item.source, item.target);
      if (item.mode !== null) {
        fs.chmodSync(item.target, item.mode);
      }
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    repoRoot: realRepoRoot,
    worktreeRoot: realWorktreeRoot,
    symlinksCreated: symlinksPlanned,
    filesCopied: filesPlanned,
    skipped,
    CARGO_TARGET_DIR: cargoTargetDir,
    env: cargoTargetDir ? { CARGO_TARGET_DIR: cargoTargetDir } : {},
  };
}
