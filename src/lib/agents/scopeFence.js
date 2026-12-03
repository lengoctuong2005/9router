import fs from "node:fs";
import path from "node:path";

export function resolveRealPathWithAncestors(targetPath) {
  const safePath = typeof targetPath === "string" && targetPath.trim() ? targetPath : process.cwd();
  let current = path.resolve(safePath);
  let hops = 0;

  while (true) {
    const parsed = path.parse(current);
    const rel = current.slice(parsed.root.length);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    let resolved = parsed.root;
    let restarted = false;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const nextPath = path.join(resolved, seg);
      let stat;
      try {
        stat = fs.lstatSync(nextPath);
      } catch (err) {
        if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
          return path.join(resolved, ...segments.slice(i));
        }
        throw err;
      }

      if (stat.isSymbolicLink()) {
        hops += 1;
        if (hops > 40) {
          throw new Error(`Too many levels of symbolic links: ${safePath}`);
        }
        const linkTarget = fs.readlinkSync(nextPath);
        const targetAbs = path.isAbsolute(linkTarget)
          ? path.normalize(linkTarget)
          : path.resolve(resolved, linkTarget);
        const remaining = segments.slice(i + 1);
        current = remaining.length > 0 ? path.join(targetAbs, ...remaining) : targetAbs;
        restarted = true;
        break;
      }

      resolved = nextPath;
    }

    if (!restarted) {
      try {
        return fs.realpathSync(resolved);
      } catch {
        return resolved;
      }
    }
  }
}

export function isWithinDir(target, dir) {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function safeProjectRoot(projectRoot) {
  return typeof projectRoot === "string" && projectRoot.trim() ? projectRoot : process.cwd();
}

export function normalizeAllowedDirs(dirs, projectRoot = process.cwd()) {
  if (!Array.isArray(dirs)) return [];
  const realRoot = resolveRealPathWithAncestors(safeProjectRoot(projectRoot));
  const seen = new Set();
  const normalized = [];

  for (const dir of dirs) {
    if (typeof dir !== "string") continue;
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.isAbsolute(trimmed)
      ? trimmed
      : path.resolve(realRoot, trimmed);
    const resolved = resolveRealPathWithAncestors(candidate);
    if (!isWithinDir(resolved, realRoot)) continue;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    normalized.push(resolved);
  }

  return normalized;
}

function findSuggestedOwner(resolvedTarget, normalizedOwners) {
  let bestOwner = null;
  let bestLen = -1;
  for (const entry of normalizedOwners) {
    if (isWithinDir(resolvedTarget, entry.dir) && entry.dir.length > bestLen) {
      bestLen = entry.dir.length;
      bestOwner = entry.owner;
    }
  }
  return bestOwner;
}

export function checkScopeFence(input = {}, options = {}) {
  const {
    paths = [],
    commandPaths = [],
    allowedDirs,
    projectRoot = process.cwd(),
    ownersByDir = {},
  } = input && typeof input === "object" ? input : {};
  const requireFence = Boolean(options?.requireFence ?? input?.requireFence);

  if (requireFence && (!Array.isArray(allowedDirs) || allowedDirs.length === 0)) {
    throw new Error("allowedDirs must be a non-empty array when requireFence is enabled");
  }

  const candidates = [
    ...(Array.isArray(paths) ? paths : []),
    ...(Array.isArray(commandPaths) ? commandPaths : []),
  ].filter((p) => typeof p === "string" && p.trim().length > 0);

  if (candidates.length === 0 || allowedDirs === undefined || allowedDirs === null) {
    return { allowed: true, violations: [] };
  }

  const realRoot = resolveRealPathWithAncestors(safeProjectRoot(projectRoot));
  const normalizedAllowed = normalizeAllowedDirs(allowedDirs, realRoot);

  const normalizedOwners = [];
  if (ownersByDir && typeof ownersByDir === "object") {
    for (const [dirKey, owner] of Object.entries(ownersByDir)) {
      if (typeof dirKey !== "string" || !dirKey.trim() || typeof owner !== "string" || !owner.trim()) {
        continue;
      }
      const ownerPath = path.isAbsolute(dirKey)
        ? dirKey
        : path.resolve(realRoot, dirKey);
      const resolvedOwnerDir = resolveRealPathWithAncestors(ownerPath);
      if (isWithinDir(resolvedOwnerDir, realRoot)) {
        normalizedOwners.push({ dir: resolvedOwnerDir, owner });
      }
    }
  }

  const violations = [];
  for (const rawPath of candidates) {
    const candidate = path.isAbsolute(rawPath)
      ? rawPath
      : path.resolve(realRoot, rawPath);
    const resolved = resolveRealPathWithAncestors(candidate);
    const inRoot = isWithinDir(resolved, realRoot);
    const inAllowed = inRoot && normalizedAllowed.some((dir) => isWithinDir(resolved, dir));
    if (!inAllowed) {
      violations.push({
        path: rawPath,
        reason: "scope_fence",
        suggestedOwner: findSuggestedOwner(resolved, normalizedOwners),
      });
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
  };
}
