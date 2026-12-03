import path from "node:path";

const LOCK_AND_SECURITY_BASENAMES = new Set([
  "package-lock.json",
  "cargo.lock",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

const ENV_FILE_RE = /^\.env(?:\..+)?$/i;
const SETTINGS_FILE_RE = /^settings(?:\..+)?\.json$/i;
const SKIPPED_TEST_ADD_RE = /\b(?:it|describe|test)\.skip\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|#\[\s*ignore\b/;
const DELETED_TEST_RE = /^\s*(?:it|test|describe)(?:\.(?:only|skip))?\s*\(/;
const SUPPRESSION_PRAGMA_RE = /eslint-disable|@ts-ignore|@ts-expect-error|#\s*noqa\b|#\[\s*allow\s*\(/;
const EMPTY_CATCH_SINGLE_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const CATCH_OPEN_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
const CLOSE_BRACE_ONLY_RE = /^\s*\}/;
const PLACEHOLDER_RE = /\b(?:TODO|FIXME|XXX)\b|\b(?:todo|unimplemented)!\s*\(|\bthrow\s+new\s+Error\s*\(\s*['"`](?:not implemented|unimplemented|todo|stub)['"`]/i;

const SEVERITY_WEIGHT = {
  high: 25,
  medium: 15,
  low: 10,
};

const MAX_DIFF_BYTES = 512 * 1024;
const MAX_FLAGS = 200;

function normalizeRepoPath(filePath) {
  if (typeof filePath !== "string") return "";
  let clean = filePath.trim();
  if (clean.startsWith("a/") || clean.startsWith("b/")) {
    clean = clean.slice(2);
  }
  return clean.replace(/\\/g, "/");
}

function isSensitiveConfigOrLockfile(filePath) {
  if (!filePath) return false;
  const base = path.posix.basename(filePath);
  if (LOCK_AND_SECURITY_BASENAMES.has(base.toLowerCase())) return true;
  if (ENV_FILE_RE.test(base)) return true;
  if (SETTINGS_FILE_RE.test(base)) return true;
  return false;
}

function parseDiffGitPath(line) {
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
  if (!match) return "";
  return normalizeRepoPath(match[2] === "/dev/null" ? match[1] : match[2]);
}

function getRiskLevel(score) {
  if (score >= 50) return "high";
  if (score >= 25) return "medium";
  if (score > 0) return "low";
  return "none";
}

export function scoreDiffRisk(diffText, { plannedFiles = [] } = {}) {
  const start = performance.now();
  if (typeof diffText !== "string" || diffText.length === 0) {
    return {
      clean: true,
      riskCount: 0,
      score: 0,
      riskLevel: "none",
      durationMs: Math.round((performance.now() - start) * 1000) / 1000,
      flags: [],
    };
  }

  const boundedDiff = diffText.length > MAX_DIFF_BYTES ? diffText.slice(0, MAX_DIFF_BYTES) : diffText;

  const plannedSet = new Set(
    Array.isArray(plannedFiles) ? plannedFiles.map(normalizeRepoPath).filter(Boolean) : []
  );

  const flags = [];
  const sensitiveReported = new Set();
  let currentFile = "";
  let deletedCount = 0;
  let newLineNum = 0;
  let pendingCatch = null;

  function pushFlag(flag) {
    if (flags.length < MAX_FLAGS) {
      flags.push(flag);
    }
  }

  function flushFileDeletion() {
    if (currentFile && deletedCount > 250 && !plannedSet.has(currentFile)) {
      pushFlag({
        type: "large_undeclared_deletion",
        severity: "high",
        file: currentFile,
        line: 0,
        message: `${deletedCount} deleted lines outside plannedFiles`,
      });
    }
    deletedCount = 0;
    pendingCatch = null;
  }

  function recordSensitiveFile(file) {
    if (!file || sensitiveReported.has(file)) return;
    if (isSensitiveConfigOrLockfile(file)) {
      sensitiveReported.add(file);
      pushFlag({
        type: "sensitive_config_change",
        severity: "high",
        file,
        line: 0,
        message: `Lockfile or security config modified: ${file}`,
      });
    }
  }

  let pos = 0;
  const len = boundedDiff.length;
  while (pos <= len && flags.length < MAX_FLAGS) {
    const nl = boundedDiff.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    const rawLine = boundedDiff.slice(pos, end);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    pos = end + 1;

    if (line.startsWith("diff --git ")) {
      flushFileDeletion();
      currentFile = parseDiffGitPath(line);
      newLineNum = 0;
      recordSensitiveFile(currentFile);
      if (nl === -1) break;
      continue;
    }

    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target !== "/dev/null") {
        const normalized = normalizeRepoPath(target);
        if (normalized && normalized !== currentFile) {
          currentFile = normalized;
          recordSensitiveFile(currentFile);
        }
      }
      if (nl === -1) break;
      continue;
    }

    if (line.startsWith("--- ") || line.startsWith("index ") || line.startsWith("new file ") || line.startsWith("deleted file ")) {
      if (nl === -1) break;
      continue;
    }

    if (line.startsWith("@@ ")) {
      const hunkMatch = /\+(\d+)/.exec(line);
      newLineNum = hunkMatch ? Number(hunkMatch[1]) : 0;
      pendingCatch = null;
      if (nl === -1) break;
      continue;
    }

    if (line.startsWith("+")) {
      const content = line.slice(1);
      const lineNumber = newLineNum;
      newLineNum += 1;

      if (pendingCatch) {
        if (content.trim().length === 0) {
          if (nl === -1) break;
          continue;
        }
        if (CLOSE_BRACE_ONLY_RE.test(content)) {
          pushFlag({
            type: "empty_catch",
            severity: "medium",
            file: currentFile,
            line: pendingCatch,
            message: "Empty catch block swallows errors",
          });
        }
        pendingCatch = null;
      }

      if (SKIPPED_TEST_ADD_RE.test(content)) {
        pushFlag({
          type: "deleted_or_skipped_test",
          severity: "high",
          file: currentFile,
          line: lineNumber,
          message: "Added skipped or ignored test",
        });
      }

      if (SUPPRESSION_PRAGMA_RE.test(content)) {
        pushFlag({
          type: "suppression_pragma",
          severity: "medium",
          file: currentFile,
          line: lineNumber,
          message: "Added linter or type suppression pragma",
        });
      }

      if (EMPTY_CATCH_SINGLE_RE.test(content)) {
        pushFlag({
          type: "empty_catch",
          severity: "medium",
          file: currentFile,
          line: lineNumber,
          message: "Empty catch block swallows errors",
        });
      } else if (CATCH_OPEN_RE.test(content)) {
        pendingCatch = lineNumber;
      }

      if (PLACEHOLDER_RE.test(content)) {
        pushFlag({
          type: "placeholder_stub",
          severity: "low",
          file: currentFile,
          line: lineNumber,
          message: "Added TODO/FIXME/XXX or stub placeholder",
        });
      }
    } else if (line.startsWith("-")) {
      deletedCount += 1;
      const content = line.slice(1);
      if (DELETED_TEST_RE.test(content)) {
        pushFlag({
          type: "deleted_or_skipped_test",
          severity: "high",
          file: currentFile,
          line: newLineNum,
          message: "Deleted test or describe block",
        });
      }
    } else {
      newLineNum += 1;
      if (pendingCatch) {
        if (line.trim().length > 0) {
          if (CLOSE_BRACE_ONLY_RE.test(line.slice(1))) {
            pushFlag({
              type: "empty_catch",
              severity: "medium",
              file: currentFile,
              line: pendingCatch,
              message: "Empty catch block swallows errors",
            });
          }
          pendingCatch = null;
        }
      }
    }

    if (nl === -1) break;
  }

  flushFileDeletion();

  let score = 0;
  for (const flag of flags) {
    score += SEVERITY_WEIGHT[flag.severity] || 10;
  }
  if (score > 100) score = 100;

  return {
    clean: flags.length === 0,
    riskCount: flags.length,
    score,
    riskLevel: getRiskLevel(score),
    durationMs: Math.round((performance.now() - start) * 1000) / 1000,
    flags,
  };
}
