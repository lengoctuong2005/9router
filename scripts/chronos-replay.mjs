#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const LIMITS = Object.freeze({
  MAX_FILES: 500,
  MAX_TOTAL_BYTES: 10 * 1024 * 1024,
  MAX_FILE_BYTES: 2 * 1024 * 1024,
  MAX_PATCH_BYTES: 2 * 1024 * 1024,
  MAX_HUNKS: 1000,
});

export class ReplayError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ReplayError";
    this.code = code;
  }
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function assertNoSymlinkAncestors(rootDir, relPath) {
  const parts = relPath.split("/");
  let cur = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    if (!fs.existsSync(cur)) break;
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new ReplayError("ERR_SYMLINK_REJECTED", `Symlink encountered at ${relPath}`);
    }
  }
}

export function normalizePatchPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new ReplayError("ERR_INVALID_PATH", "Empty patch path");
  }
  const trimmed = rawPath.split("\t")[0].trim();
  if (trimmed === "/dev/null") return "/dev/null";
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new ReplayError("ERR_INVALID_PATH", `Unsafe characters in path: ${trimmed}`);
  }
  let rel = trimmed;
  if (rel.startsWith("a/") || rel.startsWith("b/")) {
    rel = rel.slice(2);
  }
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    throw new ReplayError("ERR_INVALID_PATH", `Absolute path rejected: ${trimmed}`);
  }
  const segments = rel.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg === ".git") {
      throw new ReplayError("ERR_INVALID_PATH", `Disallowed path segment in: ${trimmed}`);
    }
  }
  return segments.join("/");
}

function copyTreeSafe(srcRoot, dstRoot) {
  const rootStat = fs.lstatSync(srcRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ReplayError("ERR_INVALID_FIXTURE", `Fixture must be a real directory: ${srcRoot}`);
  }
  let fileCount = 0;
  let totalBytes = 0;
  const manifest = new Map();

  function walk(curSrc, relPrefix) {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const srcPath = path.join(curSrc, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = fs.lstatSync(srcPath);
      if (st.isSymbolicLink()) {
        throw new ReplayError("ERR_SYMLINK_REJECTED", `Symlink rejected in tree: ${relPath}`);
      }
      if (st.isDirectory()) {
        fs.mkdirSync(path.join(dstRoot, relPath), { recursive: true });
        walk(srcPath, relPath);
      } else if (st.isFile()) {
        fileCount += 1;
        if (fileCount > LIMITS.MAX_FILES) {
          throw new ReplayError("ERR_LIMIT_EXCEEDED", `File count exceeds ${LIMITS.MAX_FILES}`);
        }
        if (st.size > LIMITS.MAX_FILE_BYTES) {
          throw new ReplayError("ERR_LIMIT_EXCEEDED", `File too large: ${relPath}`);
        }
        totalBytes += st.size;
        if (totalBytes > LIMITS.MAX_TOTAL_BYTES) {
          throw new ReplayError("ERR_LIMIT_EXCEEDED", `Total fixture bytes exceed ${LIMITS.MAX_TOTAL_BYTES}`);
        }
        const data = fs.readFileSync(srcPath);
        fs.writeFileSync(path.join(dstRoot, relPath), data);
        manifest.set(relPath, { sha256: sha256(data), bytes: data.length });
      } else {
        throw new ReplayError("ERR_UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${relPath}`);
      }
    }
  }

  walk(srcRoot, "");
  return manifest;
}

function collectManifestSafe(rootDir) {
  const rootStat = fs.lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ReplayError("ERR_INVALID_DIR", `Expected real directory: ${rootDir}`);
  }
  let fileCount = 0;
  let totalBytes = 0;
  const manifest = new Map();

  function walk(curDir, relPrefix) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(curDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = fs.lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        throw new ReplayError("ERR_SYMLINK_REJECTED", `Symlink rejected in tree: ${relPath}`);
      }
      if (st.isDirectory()) {
        walk(fullPath, relPath);
      } else if (st.isFile()) {
        fileCount += 1;
        if (fileCount > LIMITS.MAX_FILES) {
          throw new ReplayError("ERR_LIMIT_EXCEEDED", `File count exceeds ${LIMITS.MAX_FILES}`);
        }
        if (st.size > LIMITS.MAX_FILE_BYTES) {
          throw new ReplayError("ERR_LIMIT_EXCEEDED", `File too large: ${relPath}`);
        }
        totalBytes += st.size;
        if (totalBytes > LIMITS.MAX_TOTAL_BYTES) {
          throw new ReplayError("ERR_LIMIT_EXCEEDED", `Total bytes exceed ${LIMITS.MAX_TOTAL_BYTES}`);
        }
        const data = fs.readFileSync(fullPath);
        manifest.set(relPath, { sha256: sha256(data), bytes: data.length });
      } else {
        throw new ReplayError("ERR_UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${relPath}`);
      }
    }
  }

  walk(rootDir, "");
  return manifest;
}

export function parseUnifiedDiff(patchText) {
  if (typeof patchText !== "string") {
    throw new ReplayError("ERR_INVALID_PATCH", "Patch must be a string");
  }
  if (Buffer.byteLength(patchText, "utf8") > LIMITS.MAX_PATCH_BYTES) {
    throw new ReplayError("ERR_LIMIT_EXCEEDED", `Patch exceeds ${LIMITS.MAX_PATCH_BYTES} bytes`);
  }
  if (patchText.includes("\0")) {
    throw new ReplayError("ERR_INVALID_PATCH", "Patch contains NUL bytes");
  }

  const rawLines = patchText.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const patches = [];
  const seenTargets = new Set();
  let totalHunks = 0;
  let i = 0;

  while (i < rawLines.length) {
    const line = rawLines[i];
    if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) {
      throw new ReplayError("ERR_BINARY_PATCH", "Binary patches are rejected");
    }
    if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      throw new ReplayError("ERR_UNSUPPORTED_DIFF", "Rename/copy headers are not supported");
    }
    if (!line.startsWith("--- ")) {
      i += 1;
      continue;
    }

    if (i + 1 >= rawLines.length || !rawLines[i + 1].startsWith("+++ ")) {
      throw new ReplayError("ERR_INVALID_PATCH", `Missing +++ header after ${line}`);
    }

    const oldPath = normalizePatchPath(line.slice(4));
    const newPath = normalizePatchPath(rawLines[i + 1].slice(4));
    i += 2;

    if (oldPath === "/dev/null" && newPath === "/dev/null") {
      throw new ReplayError("ERR_INVALID_PATCH", "Both old and new paths are /dev/null");
    }
    if (oldPath !== "/dev/null" && newPath !== "/dev/null" && oldPath !== newPath) {
      throw new ReplayError("ERR_UNSUPPORTED_DIFF", `Cross-path diff rejected: ${oldPath} -> ${newPath}`);
    }

    const targetPath = newPath !== "/dev/null" ? newPath : oldPath;
    if (seenTargets.has(targetPath)) {
      throw new ReplayError("ERR_DUPLICATE_TARGET", `Duplicate patch target: ${targetPath}`);
    }
    seenTargets.add(targetPath);

    const hunks = [];
    while (i < rawLines.length) {
      const cur = rawLines[i];
      if (cur.startsWith("--- ") || cur.startsWith("diff ")) break;
      if (!cur.startsWith("@@ ")) {
        throw new ReplayError("ERR_INVALID_PATCH", `Unexpected line outside hunk for ${targetPath}: ${cur}`);
      }

      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(cur);
      if (!match) {
        throw new ReplayError("ERR_INVALID_PATCH", `Malformed hunk header: ${cur}`);
      }

      totalHunks += 1;
      if (totalHunks > LIMITS.MAX_HUNKS) {
        throw new ReplayError("ERR_LIMIT_EXCEEDED", `Hunk count exceeds ${LIMITS.MAX_HUNKS}`);
      }

      const oldStart = Number.parseInt(match[1], 10);
      const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      const newStart = Number.parseInt(match[3], 10);
      const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
      i += 1;

      const ops = [];
      let seenOld = 0;
      let seenNew = 0;
      let oldNoNewline = false;
      let newNoNewline = false;

      while (i < rawLines.length && (seenOld < oldCount || seenNew < newCount)) {
        const hLine = rawLines[i];
        if (hLine.startsWith(" ")) {
          ops.push({ type: " ", text: hLine.slice(1) });
          seenOld += 1;
          seenNew += 1;
        } else if (hLine.startsWith("-")) {
          ops.push({ type: "-", text: hLine.slice(1) });
          seenOld += 1;
        } else if (hLine.startsWith("+")) {
          ops.push({ type: "+", text: hLine.slice(1) });
          seenNew += 1;
        } else {
          throw new ReplayError("ERR_INVALID_PATCH", `Invalid hunk body line for ${targetPath}: ${hLine}`);
        }
        i += 1;

        if (i < rawLines.length && rawLines[i] === "\\ No newline at end of file") {
          const prevType = ops[ops.length - 1].type;
          if (prevType === "-" || prevType === " ") oldNoNewline = true;
          if (prevType === "+" || prevType === " ") newNoNewline = true;
          i += 1;
        }
      }

      if (i < rawLines.length && rawLines[i] === "\\ No newline at end of file") {
        const prevType = ops.length > 0 ? ops[ops.length - 1].type : "";
        if (prevType === "-" || prevType === " ") oldNoNewline = true;
        if (prevType === "+" || prevType === " ") newNoNewline = true;
        i += 1;
      }

      if (seenOld !== oldCount || seenNew !== newCount) {
        throw new ReplayError(
          "ERR_INVALID_PATCH",
          `Hunk line count mismatch for ${targetPath}: expected -${oldCount}/+${newCount}, got -${seenOld}/+${seenNew}`
        );
      }

      hunks.push({ oldStart, oldCount, newStart, newCount, ops, oldNoNewline, newNoNewline });
    }

    if (hunks.length === 0) {
      throw new ReplayError("ERR_INVALID_PATCH", `No hunks found for ${targetPath}`);
    }

    patches.push({ oldPath, newPath, targetPath, hunks });
  }

  if (patches.length === 0) {
    throw new ReplayError("ERR_EMPTY_PATCH", "Patch contains no file diffs");
  }

  return patches;
}

function splitTextLines(text) {
  text = text.replace(/\r\n/g, "\n");
  if (text.length === 0) return { lines: [], hasTrailingNewline: false };
  if (text.endsWith("\n")) {
    return { lines: text.slice(0, -1).split("\n"), hasTrailingNewline: true };
  }
  return { lines: text.split("\n"), hasTrailingNewline: false };
}

function joinTextLines(lines, hasTrailingNewline) {
  if (lines.length === 0) return "";
  return lines.join("\n") + (hasTrailingNewline ? "\n" : "");
}

export function applyUnifiedDiff(workDir, patches) {
  const resolvedRoot = fs.realpathSync(workDir);

  for (const filePatch of patches) {
    const rel = filePatch.targetPath;
    assertNoSymlinkAncestors(resolvedRoot, rel);
    const absTarget = path.resolve(resolvedRoot, rel);
    if (!absTarget.startsWith(resolvedRoot + path.sep)) {
      throw new ReplayError("ERR_PATH_ESCAPE", `Target escapes workspace: ${rel}`);
    }

    const isCreate = filePatch.oldPath === "/dev/null";
    const isDelete = filePatch.newPath === "/dev/null";
    const exists = fs.existsSync(absTarget);

    if (isCreate && exists) {
      throw new ReplayError("ERR_FILE_EXISTS", `Cannot create existing file: ${rel}`);
    }
    if (!isCreate && !exists) {
      throw new ReplayError("ERR_FILE_MISSING", `Target file missing: ${rel}`);
    }

    let sourceLines = [];
    let hasTrailingNewline = false;

    if (!isCreate) {
      const st = fs.lstatSync(absTarget);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ReplayError("ERR_UNSUPPORTED_FILE_TYPE", `Target is not a regular file: ${rel}`);
      }
      const rawBuf = fs.readFileSync(absTarget);
      if (rawBuf.includes(0)) {
        throw new ReplayError("ERR_BINARY_FILE", `Cannot patch binary file: ${rel}`);
      }
      const split = splitTextLines(rawBuf.toString("utf8"));
      sourceLines = split.lines;
      hasTrailingNewline = split.hasTrailingNewline;
    }

    const outLines = [];
    let cursor = 0;
    let outTrailingNewline = hasTrailingNewline;

    for (const hunk of filePatch.hunks) {
      const hunkIndex = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
      if (hunkIndex < cursor || hunkIndex > sourceLines.length) {
        throw new ReplayError("ERR_HUNK_MISMATCH", `Hunk offset out of range for ${rel} at line ${hunk.oldStart}`);
      }

      while (cursor < hunkIndex) {
        outLines.push(sourceLines[cursor]);
        cursor += 1;
      }

      for (const op of hunk.ops) {
        if (op.type === " " || op.type === "-") {
          if (cursor >= sourceLines.length || sourceLines[cursor] !== op.text) {
            throw new ReplayError("ERR_HUNK_MISMATCH", `Context/delete mismatch in ${rel} at line ${cursor + 1}`);
          }
          if (op.type === " ") {
            outLines.push(sourceLines[cursor]);
          }
          cursor += 1;
        } else if (op.type === "+") {
          outLines.push(op.text);
        }
      }

      if (hunk.newNoNewline) {
        outTrailingNewline = false;
      } else if (hunk.newCount > 0 && (isCreate || cursor >= sourceLines.length)) {
        outTrailingNewline = true;
      }
    }

    while (cursor < sourceLines.length) {
      outLines.push(sourceLines[cursor]);
      cursor += 1;
    }

    if (isDelete) {
      if (outLines.length !== 0) {
        throw new ReplayError("ERR_HUNK_MISMATCH", `Delete patch did not consume entire file: ${rel}`);
      }
      fs.unlinkSync(absTarget);
    } else {
      const nextContent = joinTextLines(outLines, outTrailingNewline);
      if (Buffer.byteLength(nextContent, "utf8") > LIMITS.MAX_FILE_BYTES) {
        throw new ReplayError("ERR_LIMIT_EXCEEDED", `Patched file exceeds ${LIMITS.MAX_FILE_BYTES} bytes: ${rel}`);
      }
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, nextContent, "utf8");
    }
  }
}

export function compareManifests(beforeManifest, afterManifest) {
  const allPaths = new Set([...beforeManifest.keys(), ...afterManifest.keys()]);
  const added = [];
  const modified = [];
  const deleted = [];
  const unchanged = [];

  for (const rel of [...allPaths].sort()) {
    const b = beforeManifest.get(rel);
    const a = afterManifest.get(rel);
    if (!b && a) {
      added.push({ path: rel, bytes: a.bytes, sha256: a.sha256 });
    } else if (b && !a) {
      deleted.push({ path: rel, bytes: b.bytes, sha256: b.sha256 });
    } else if (b.sha256 !== a.sha256) {
      modified.push({ path: rel, beforeSha256: b.sha256, afterSha256: a.sha256, beforeBytes: b.bytes, afterBytes: a.bytes });
    } else {
      unchanged.push(rel);
    }
  }

  return { added, modified, deleted, unchangedCount: unchanged.length };
}

export function compareDirectories(actualDir, expectedDir) {
  const actual = collectManifestSafe(actualDir);
  const expected = collectManifestSafe(expectedDir);
  const allPaths = new Set([...actual.keys(), ...expected.keys()]);
  const missing = [];
  const extra = [];
  const differs = [];

  for (const rel of [...allPaths].sort()) {
    const a = actual.get(rel);
    const e = expected.get(rel);
    if (!a && e) {
      missing.push(rel);
    } else if (a && !e) {
      extra.push(rel);
    } else if (a.sha256 !== e.sha256) {
      differs.push({ path: rel, actualSha256: a.sha256, expectedSha256: e.sha256 });
    }
  }

  return {
    matched: missing.length === 0 && extra.length === 0 && differs.length === 0,
    missing,
    extra,
    differs,
  };
}

export function replayPatch({ fixtureDir, patchFile, expectedDir = null, outDir = null, keep = false }) {
  if (!fixtureDir || !patchFile) {
    throw new ReplayError("ERR_INVALID_ARGS", "fixtureDir and patchFile are required");
  }

  const patchStat = fs.lstatSync(patchFile);
  if (patchStat.isSymbolicLink() || !patchStat.isFile()) {
    throw new ReplayError("ERR_INVALID_PATCH", `Patch must be a regular file: ${patchFile}`);
  }
  if (patchStat.size > LIMITS.MAX_PATCH_BYTES) {
    throw new ReplayError("ERR_LIMIT_EXCEEDED", `Patch file exceeds ${LIMITS.MAX_PATCH_BYTES} bytes`);
  }

  const patchText = fs.readFileSync(patchFile, "utf8");
  const parsedPatches = parseUnifiedDiff(patchText);

  let workDir;
  let ownedTemp = false;
  if (outDir) {
    if (fs.existsSync(outDir)) {
      throw new ReplayError("ERR_OUT_EXISTS", `Output directory already exists: ${outDir}`);
    }
    fs.mkdirSync(outDir, { recursive: true });
    workDir = outDir;
  } else {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-replay-"));
    ownedTemp = true;
  }

  try {
    const beforeManifest = copyTreeSafe(fixtureDir, workDir);
    applyUnifiedDiff(workDir, parsedPatches);
    const afterManifest = collectManifestSafe(workDir);
    const diffSummary = compareManifests(beforeManifest, afterManifest);
    const expectedComparison = expectedDir ? compareDirectories(workDir, expectedDir) : null;

    const result = {
      ok: expectedComparison ? expectedComparison.matched : true,
      fixtureDir: path.resolve(fixtureDir),
      patchFile: path.resolve(patchFile),
      workDir: ownedTemp && !keep ? null : path.resolve(workDir),
      diffSummary,
      expectedComparison,
    };
    return result;
  } finally {
    if (ownedTemp && !keep) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

function parseCliArgs(argv) {
  const opts = { fixtureDir: null, patchFile: null, expectedDir: null, outDir: null, keep: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--keep") {
      opts.keep = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--fixture" && i + 1 < argv.length) {
      opts.fixtureDir = argv[++i];
    } else if (arg === "--patch" && i + 1 < argv.length) {
      opts.patchFile = argv[++i];
    } else if (arg === "--expected" && i + 1 < argv.length) {
      opts.expectedDir = argv[++i];
    } else if (arg === "--out" && i + 1 < argv.length) {
      opts.outDir = argv[++i];
    } else {
      throw new ReplayError("ERR_INVALID_ARGS", `Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/chronos-replay.mjs --fixture <dir> --patch <file> [--expected <dir>] [--out <dir>] [--keep] [--json]",
      "",
      "Options:",
      "  --fixture <dir>    Explicit local fixture/checkpoint directory (read-only)",
      "  --patch <file>     Explicit unified diff file applied as data only",
      "  --expected <dir>   Optional expected output directory to verify against",
      "  --out <dir>        Optional new output directory (must not exist)",
      "  --keep             Keep temporary workspace directory when --out is omitted",
      "  --json             Emit machine-readable JSON output",
      "  -h, --help         Show this help",
      "",
    ].join("\n")
  );
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.code || "ERR_INVALID_ARGS"}: ${err.message}\n`);
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    printUsage();
    return;
  }

  if (!opts.fixtureDir || !opts.patchFile) {
    process.stderr.write("ERR_INVALID_ARGS: --fixture and --patch are required\n");
    process.exitCode = 2;
    return;
  }

  try {
    const res = replayPatch(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const { added, modified, deleted, unchangedCount } = res.diffSummary;
      process.stdout.write(
        `Replay ${res.ok ? "OK" : "MISMATCH"}: +${added.length} ~${modified.length} -${deleted.length} (unchanged: ${unchangedCount})\n`
      );
      if (res.workDir) process.stdout.write(`Workspace: ${res.workDir}\n`);
      if (res.expectedComparison && !res.expectedComparison.matched) {
        process.stdout.write(
          `Expected mismatch: missing=${res.expectedComparison.missing.length} extra=${res.expectedComparison.extra.length} differs=${res.expectedComparison.differs.length}\n`
        );
      }
    }
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    const code = err?.code || "ERR_REPLAY_FAILED";
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: { code, message: err.message } }, null, 2)}\n`);
    } else {
      process.stderr.write(`${code}: ${err.message}\n`);
    }
    process.exitCode = 2;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isMain) {
  main();
}
