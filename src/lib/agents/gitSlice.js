import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getAgentBoardDb, normalizeBoardPath } from "@/lib/agents/agentBoard";
import { resolveGitContext } from "@/lib/agents/gitContext";

const MAX_GIT_BUFFER = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 5000;
const VERIFY_TIMEOUT_MS = 15000;
const MAX_FILES_PER_SLICE = 80;

function parseGitStatusPorcelainZ(raw) {
  if (!raw) return [];
  const tokens = raw.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if ((status[0] === "R" || status[0] === "C") && i + 1 < tokens.length) {
      i += 1;
    }
    if (filePath && !filePath.includes("\0")) {
      files.push({ status: status.trim() || "M", filePath });
    }
  }
  return files;
}

function inferCommitType(files) {
  if (files.every((f) => f.startsWith("tests/") || /\.test\.[a-z]+$/i.test(f))) return "test";
  if (files.every((f) => /\.md$/i.test(f) || f.startsWith("docs/"))) return "docs";
  if (files.some((f) => f.includes("security") || f.includes("fix") || f.includes("Guard"))) return "fix";
  return "feat";
}

function inferScope(files) {
  const first = files[0] || "core";
  const parts = first.split("/").filter(Boolean);
  if (parts[0] === "src" && parts[1] === "lib" && parts[2]) return parts[2];
  if (parts[0] === "src" && parts[1] === "app" && parts[2] === "api" && parts[3]) return parts[3];
  if (parts[0] === "open-sse" && parts[1]) return parts[1];
  return parts[0] || "core";
}

function loadLeaseAttribution(db, repoRoot) {
  const ownerByFile = new Map();
  const queries = [
    [
      "SELECT path, session_id, created_at AS updated_at FROM file_claims WHERE (worktree_root = ? OR repo_root = ? OR (worktree_root = '' AND repo_root = '')) ORDER BY created_at DESC",
      [repoRoot, repoRoot],
    ],
    [
      "SELECT path, session_id, ts AS updated_at FROM file_events WHERE path != '' AND (worktree_root = ? OR worktree_root = '') ORDER BY ts DESC LIMIT 500",
      [repoRoot],
    ],
  ];
  for (const [sql, params] of queries) {
    try {
      const rows = db.all(sql, params);
      for (const r of rows) {
        if (!r?.path || !r?.session_id) continue;
        const norm = normalizeBoardPath(r.path, repoRoot);
        const rel = norm.startsWith(`${repoRoot}/`) ? path.relative(repoRoot, norm) : r.path;
        if (rel && !rel.startsWith("..") && !ownerByFile.has(rel)) {
          ownerByFile.set(rel, String(r.session_id));
        }
      }
    } catch {
      continue;
    }
  }
  return ownerByFile;
}

function resolveSafeRepoFiles(repoRoot, files) {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES_PER_SLICE) {
    throw new Error("Invalid slice file list");
  }
  const safeFiles = [];
  for (const rawFile of files) {
    if (typeof rawFile !== "string" || !rawFile.trim() || rawFile.includes("\0") || rawFile.startsWith("-")) {
      throw new Error(`Disallowed slice file path: ${String(rawFile)}`);
    }
    const resolved = normalizeBoardPath(rawFile.trim(), repoRoot);
    if (resolved !== repoRoot && !resolved.startsWith(`${repoRoot}/`)) {
      throw new Error(`Slice path escapes repository root: ${rawFile}`);
    }
    const rel = path.relative(repoRoot, resolved);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Invalid relative slice path: ${rawFile}`);
    }
    safeFiles.push(rel);
  }
  return [...new Set(safeFiles)];
}

export async function planGitSlices({ repoRoot, ...dbOpts } = {}) {
  const ctx = resolveGitContext(repoRoot || process.cwd());
  const effectiveRoot = normalizeBoardPath(ctx?.worktree_root || ctx?.repo_root || repoRoot || process.cwd(), process.cwd());
  const raw = execFileSync("git", ["-C", effectiveRoot, "status", "--porcelain=v1", "-z"], {
    encoding: "utf8",
    maxBuffer: MAX_GIT_BUFFER,
    timeout: GIT_TIMEOUT_MS,
  });

  const dirty = parseGitStatusPorcelainZ(raw);
  const db = await getAgentBoardDb(dbOpts);
  const ownerByFile = loadLeaseAttribution(db, effectiveRoot);

  const buckets = new Map();
  for (const item of dirty) {
    const sessionId = ownerByFile.get(item.filePath) || "unassigned";
    const type = inferCommitType([item.filePath]);
    const bucketKey = `${sessionId}::${type}`;
    if (!buckets.has(bucketKey)) {
      buckets.set(bucketKey, { sessionId, type, files: [], statuses: {} });
    }
    const b = buckets.get(bucketKey);
    b.files.push(item.filePath);
    b.statuses[item.filePath] = item.status;
  }

  const slices = [];
  for (const b of buckets.values()) {
    const sorted = [...b.files].sort();
    const scope = inferScope(sorted);
    slices.push({
      sessionId: b.sessionId,
      type: b.type,
      scope,
      suggestedMessage: `${b.type}(${scope}): update ${sorted.length} file${sorted.length === 1 ? "" : "s"}`,
      files: sorted,
      statuses: b.statuses,
      gitAddArgs: ["git", "-C", effectiveRoot, "add", "--", ...sorted],
    });
  }

  return {
    ok: true,
    repoRoot: effectiveRoot,
    branch: ctx?.branch || "",
    totalDirty: dirty.length,
    slices,
  };
}

export function verifyGitSlice({ repoRoot, files, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  const ctx = resolveGitContext(repoRoot || process.cwd());
  const effectiveRoot = normalizeBoardPath(ctx?.worktree_root || ctx?.repo_root || repoRoot || process.cwd(), process.cwd());
  const safeFiles = resolveSafeRepoFiles(effectiveRoot, files);
  if (!ctx?.worktree_root) {
    return {
      ok: false,
      repoRoot: effectiveRoot,
      files: safeFiles,
      checks: [{ check: "git-repo", ok: false, error: "Not a git repository" }],
    };
  }
  const clampedTimeout = Math.max(1000, Math.min(30000, Number(timeoutMs) || VERIFY_TIMEOUT_MS));

  const checks = [];
  try {
    execFileSync("git", ["-C", effectiveRoot, "diff", "--check", "--", ...safeFiles], {
      encoding: "utf8",
      maxBuffer: MAX_GIT_BUFFER,
      timeout: clampedTimeout,
    });
    checks.push({ check: "git-diff-check", ok: true });
  } catch (err) {
    checks.push({ check: "git-diff-check", ok: false, error: String(err?.stdout || err?.message || "diff check failed").slice(0, 400) });
  }

  const jsFiles = safeFiles.filter((f) => /\.(js|mjs|cjs)$/i.test(f));
  for (const rel of jsFiles.slice(0, 20)) {
    const abs = path.join(effectiveRoot, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      execFileSync(process.execPath, ["--check", abs], {
        encoding: "utf8",
        maxBuffer: 256 * 1024,
        timeout: clampedTimeout,
      });
      checks.push({ check: `node-syntax:${rel}`, ok: true });
    } catch (err) {
      checks.push({ check: `node-syntax:${rel}`, ok: false, error: String(err?.stderr || err?.message || "syntax error").slice(0, 400) });
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    repoRoot: effectiveRoot,
    files: safeFiles,
    checks,
  };
}
