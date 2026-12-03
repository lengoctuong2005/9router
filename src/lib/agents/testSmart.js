import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SCAN_ROOTS = ["src", "open-sse", "scripts", "cli", "tests"];
const SOURCE_EXTS = [".js", ".mjs", ".cjs", ".jsx"];
const IMPORT_RE =
  /(?:import\s+(?:[^"'`]+?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*|export\s+[^"'`]*?\s+from\s+)["']([^"']+)["']/g;
const SAFE_DIFF_BASE_RE = /^[A-Za-z0-9._/~^@+-]{1,64}$/;

export function validateDiffBase(diffBase) {
  const val = String(diffBase || "HEAD").trim();
  if (!val || val.startsWith("-") || val.includes("..") || !SAFE_DIFF_BASE_RE.test(val)) {
    const err = new Error("Invalid diffBase revision");
    err.status = 400;
    throw err;
  }
  return val;
}

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === ".next" ||
      entry.name === ".next-cli-build" ||
      (entry.name === "app" && path.basename(dir) === "cli")
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXTS.includes(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function resolveImportTarget(fromFile, spec, repoRoot) {
  let candidateBase = null;
  if (spec.startsWith("@/")) {
    candidateBase = path.join(repoRoot, "src", spec.slice(2));
  } else if (spec.startsWith("open-sse/")) {
    candidateBase = path.join(repoRoot, spec);
  } else if (spec.startsWith("./") || spec.startsWith("../")) {
    candidateBase = path.resolve(path.dirname(fromFile), spec);
  } else {
    return null;
  }

  const probes = [
    candidateBase,
    ...SOURCE_EXTS.map((ext) => `${candidateBase}${ext}`),
    ...SOURCE_EXTS.map((ext) => path.join(candidateBase, `index${ext}`)),
  ];
  for (const probe of probes) {
    if (fs.existsSync(probe) && fs.statSync(probe).isFile()) {
      return path.relative(repoRoot, probe).split(path.sep).join("/");
    }
  }
  return null;
}

export function buildReverseImportGraph(repoRoot) {
  const reverseDeps = new Map();
  const testFiles = [];
  for (const root of SCAN_ROOTS) {
    const absRoot = path.join(repoRoot, root);
    for (const file of collectJsFiles(absRoot)) {
      const rel = path.relative(repoRoot, file).split(path.sep).join("/");
      if (
        (rel.startsWith("tests/unit/") || rel.startsWith("tests/translator/")) &&
        rel.endsWith(".test.js") &&
        !rel.endsWith(".real.test.js") &&
        !rel.endsWith(".live.test.js")
      ) {
        testFiles.push(rel);
      }
      let content = "";
      try {
        content = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      IMPORT_RE.lastIndex = 0;
      let match;
      while ((match = IMPORT_RE.exec(content)) !== null) {
        const target = resolveImportTarget(file, match[1], repoRoot);
        if (!target) continue;
        if (!reverseDeps.has(target)) reverseDeps.set(target, new Set());
        reverseDeps.get(target).add(rel);
      }
    }
  }
  return { reverseDeps, testFiles: testFiles.sort() };
}

export function detectGitChangedFiles(repoRoot, diffBase = "HEAD") {
  const safeBase = validateDiffBase(diffBase);
  const out = new Set();
  const tryGit = (args) => {
    try {
      const stdout = execFileSync("git", args, {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const line of stdout.split(/\r?\n/)) {
        const cleaned = line.trim().split(path.sep).join("/");
        if (cleaned) out.add(cleaned);
      }
    } catch {}
  };
  tryGit(["diff", "--name-only", safeBase, "--"]);
  tryGit(["diff", "--name-only", "--cached", "--"]);
  tryGit(["ls-files", "--others", "--exclude-standard"]);
  return [...out].sort();
}

export function selectAffectedTests({ repoRoot = process.cwd(), files = null, diffBase = "HEAD", maxTests = 25 } = {}) {
  const absRoot = path.resolve(repoRoot);
  const changedFiles =
    Array.isArray(files) && files.length > 0
      ? files
          .map((f) => path.relative(absRoot, path.resolve(absRoot, f)))
          .map((f) => f.split(path.sep).join("/"))
      : detectGitChangedFiles(absRoot, diffBase);

  const { reverseDeps, testFiles } = buildReverseImportGraph(absRoot);
  const visited = new Set(changedFiles);
  const queue = [...changedFiles];
  const matched = new Set();

  for (const rel of changedFiles) {
    if (testFiles.includes(rel)) matched.add(rel);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    const parents = reverseDeps.get(current);
    if (!parents) continue;
    for (const parent of parents) {
      if (testFiles.includes(parent)) matched.add(parent);
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
  }

  const selected = [...matched].sort();
  return {
    changedFiles,
    selectedTests: selected.slice(0, maxTests),
    totalMatched: selected.length,
    truncated: selected.length > maxTests,
  };
}
