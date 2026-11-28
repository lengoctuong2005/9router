import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const CACHE_TTL_MS = 30_000;
const GIT_TIMEOUT_MS = 300;
const gitContextCache = new Map();

function normalizeDir(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) return "";
  const resolved = path.resolve(dirPath.trim());
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

export function clearGitContextCache() {
  gitContextCache.clear();
}

export function resolveGitContext(cwd, options = {}) {
  const normCwd = normalizeDir(cwd);
  if (!normCwd || !fs.existsSync(normCwd)) return null;

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const bypassCache = Boolean(options.bypassCache);
  if (!bypassCache) {
    const cached = gitContextCache.get(normCwd);
    if (cached && now - cached.ts < CACHE_TTL_MS) {
      return cached.value;
    }
  }

  let value = null;
  try {
    const output = runGit(["rev-parse", "--git-common-dir", "--show-toplevel"], normCwd);
    const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2) {
      const rawCommonDir = lines[0];
      const rawToplevel = lines[1];
      const absCommonDir = path.isAbsolute(rawCommonDir)
        ? rawCommonDir
        : path.resolve(normCwd, rawCommonDir);
      const repo_root = normalizeDir(absCommonDir);
      const worktree_root = normalizeDir(rawToplevel);

      let branch = "";
      try {
        branch = runGit(["symbolic-ref", "--short", "HEAD"], normCwd);
      } catch {
        try {
          branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], normCwd);
        } catch {
          branch = "";
        }
      }

      value = { repo_root, worktree_root, branch };
    }
  } catch {
    value = null;
  }

  gitContextCache.set(normCwd, { ts: now, value });
  return value;
}
