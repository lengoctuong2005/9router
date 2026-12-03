import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const VALID_SYMBOL_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const DEFAULT_EXTENSIONS = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"];
const DEFAULT_MAX_MATCHES = 500;
const HARD_MAX_MATCHES = 10000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", ".next", ".next-cli-build", "target"]);

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSymbolRegex(symbol) {
  if (typeof symbol !== "string" || !VALID_SYMBOL_RE.test(symbol)) {
    throw new Error(`Invalid symbol identifier: ${String(symbol)}`);
  }
  return new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(symbol)}(?![A-Za-z0-9_$])`, "g");
}

function normalizeExtensions(extensions) {
  if (extensions === undefined || extensions === null) {
    return new Set(DEFAULT_EXTENSIONS);
  }
  if (!Array.isArray(extensions)) {
    throw new Error("extensions must be an array of strings");
  }
  const normalized = new Set();
  for (const ext of extensions) {
    if (typeof ext !== "string") continue;
    const trimmed = ext.trim().toLowerCase();
    if (!trimmed) continue;
    normalized.add(trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
  }
  return normalized;
}

function isWithinDir(targetPath, baseDir) {
  const rel = path.relative(baseDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveSafeRoot(rootDir) {
  if (typeof rootDir !== "string" || !rootDir.trim() || rootDir.includes("\0")) {
    throw new Error("rootDir must be a non-empty string");
  }
  const resolved = path.resolve(rootDir.trim());
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink()) {
    throw new Error("rootDir cannot be a symlink");
  }
  const realRoot = fs.realpathSync(resolved);
  if (!fs.statSync(realRoot).isDirectory()) {
    throw new Error("rootDir must be a directory");
  }
  return realRoot;
}

function assertNoSymlinkSegments(realRoot, targetPath, originalLabel) {
  if (!isWithinDir(targetPath, realRoot)) {
    throw new Error(`Path escapes rootDir: ${originalLabel}`);
  }
  const rel = path.relative(realRoot, targetPath);
  if (rel) {
    let current = realRoot;
    for (const segment of rel.split(path.sep)) {
      current = path.join(current, segment);
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink path rejected: ${originalLabel}`);
      }
    }
  }
  const realTarget = fs.realpathSync(targetPath);
  if (!isWithinDir(realTarget, realRoot)) {
    throw new Error(`Resolved path escapes rootDir: ${originalLabel}`);
  }
  return realTarget;
}

function resolveSearchDirs(realRoot, includeDirs) {
  if (includeDirs === undefined || includeDirs === null) {
    return [realRoot];
  }
  if (!Array.isArray(includeDirs)) {
    throw new Error("includeDirs must be an array of strings");
  }
  if (includeDirs.length === 0) {
    return [realRoot];
  }
  const dirs = [];
  const seen = new Set();
  for (const entry of includeDirs) {
    if (typeof entry !== "string" || !entry.trim() || entry.includes("\0")) {
      throw new Error(`Invalid includeDirs entry: ${String(entry)}`);
    }
    const trimmed = entry.trim();
    const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realRoot, trimmed);
    if (!isWithinDir(candidate, realRoot)) {
      throw new Error(`Path escapes rootDir: ${trimmed}`);
    }
    const rel = path.relative(realRoot, candidate);
    let missing = false;
    if (rel) {
      let current = realRoot;
      for (const segment of rel.split(path.sep)) {
        current = path.join(current, segment);
        let st;
        try {
          st = fs.lstatSync(current);
        } catch (err) {
          if (err && err.code === "ENOENT") {
            missing = true;
            break;
          }
          throw err;
        }
        if (st.isSymbolicLink()) {
          throw new Error(`Symlink path rejected: ${trimmed}`);
        }
      }
    }
    if (missing) continue;
    const realTarget = fs.realpathSync(candidate);
    if (!isWithinDir(realTarget, realRoot)) {
      throw new Error(`Resolved path escapes rootDir: ${trimmed}`);
    }
    if (!fs.statSync(realTarget).isDirectory()) {
      throw new Error(`includeDirs entry is not a directory: ${trimmed}`);
    }
    if (!seen.has(realTarget)) {
      seen.add(realTarget);
      dirs.push(realTarget);
    }
  }
  return dirs;
}

function shouldSkipDirectory(relPosix, dirName) {
  if (SKIP_DIR_NAMES.has(dirName)) return true;
  if (relPosix === "cli/app" || relPosix.startsWith("cli/app/")) return true;
  return false;
}

function collectCandidateFiles(realRoot, searchDirs, extSet) {
  const fileMap = new Map();
  const visitedDirs = new Set();

  function walk(dirPath) {
    if (visitedDirs.has(dirPath)) return;
    visitedDirs.add(dirPath);

    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, entry.name);
      const relPosix = path.relative(realRoot, fullPath).split(path.sep).join("/");

      if (entry.isDirectory()) {
        if (shouldSkipDirectory(relPosix, entry.name)) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        if (!extSet.has(path.extname(entry.name).toLowerCase())) continue;
        const lstat = fs.lstatSync(fullPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
        const realFile = fs.realpathSync(fullPath);
        if (!isWithinDir(realFile, realRoot)) continue;
        if (lstat.size > MAX_FILE_BYTES) continue;
        if (!fileMap.has(relPosix)) {
          fileMap.set(relPosix, { relPosix, absPath: realFile, mode: lstat.mode & 0o777 });
        }
      }
    }
  }

  for (const dir of searchDirs) {
    const relPosix = path.relative(realRoot, dir).split(path.sep).join("/");
    if (relPosix && shouldSkipDirectory(relPosix, path.basename(dir))) continue;
    walk(dir);
  }

  return [...fileMap.values()].sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));
}

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function readUtf8IfText(absPath) {
  const buf = fs.readFileSync(absPath);
  if (buf.includes(0)) return null;
  return {
    text: buf.toString("utf8"),
    sha256: sha256Buffer(buf),
  };
}

function normalizeExpectedHashKey(realRoot, rawKey) {
  if (typeof rawKey !== "string" || !rawKey.trim() || rawKey.includes("\0")) {
    throw new Error(`Invalid expectedHashes key: ${String(rawKey)}`);
  }
  const trimmed = rawKey.trim();
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realRoot, trimmed);
  assertNoSymlinkSegments(realRoot, candidate, trimmed);
  return path.relative(realRoot, candidate).split(path.sep).join("/");
}

function atomicWriteFile(absPath, content, mode) {
  const dir = path.dirname(absPath);
  const base = path.basename(absPath);
  const tmpName = `.${base}.symtmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  const buf = Buffer.from(content, "utf8");
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode || 0o644);
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    if (fd !== null) {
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

export function findSymbolRefs({ rootDir, symbol, extensions, includeDirs, maxMatches = DEFAULT_MAX_MATCHES } = {}) {
  const symbolRe = buildSymbolRegex(symbol);
  const realRoot = resolveSafeRoot(rootDir);
  const extSet = normalizeExtensions(extensions);
  const searchDirs = resolveSearchDirs(realRoot, includeDirs);
  const rawLimit = Number(maxMatches);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(HARD_MAX_MATCHES, Math.floor(rawLimit))
    : DEFAULT_MAX_MATCHES;

  const files = collectCandidateFiles(realRoot, searchDirs, extSet);
  const matches = [];
  const fileHashes = {};
  let truncated = false;

  for (const fileInfo of files) {
    const loaded = readUtf8IfText(fileInfo.absPath);
    if (!loaded) continue;
    const { text, sha256 } = loaded;
    const lines = text.split("\n");
    let fileMatched = false;

    for (let i = 0; i < lines.length; i += 1) {
      const cleanLine = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
      symbolRe.lastIndex = 0;
      let m;
      while ((m = symbolRe.exec(cleanLine)) !== null) {
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        fileMatched = true;
        matches.push({
          file: fileInfo.relPosix,
          line: i + 1,
          column: m.index + 1,
          preview: cleanLine.trim(),
          fileSha256: sha256,
        });
      }
      if (truncated) break;
    }

    if (fileMatched) {
      fileHashes[fileInfo.relPosix] = sha256;
    }
    if (truncated) break;
  }

  return {
    ok: true,
    symbol,
    rootDir: realRoot,
    matches,
    totalMatches: matches.length,
    truncated,
    fileHashes,
  };
}

export function applySymbolRename({
  rootDir,
  fromSymbol,
  toSymbol,
  extensions,
  includeDirs,
  expectedHashes,
  dryRun = false,
} = {}) {
  const fromRe = buildSymbolRegex(fromSymbol);
  if (typeof toSymbol !== "string" || !VALID_SYMBOL_RE.test(toSymbol)) {
    throw new Error(`Invalid toSymbol identifier: ${String(toSymbol)}`);
  }

  const realRoot = resolveSafeRoot(rootDir);
  const extSet = normalizeExtensions(extensions);
  const searchDirs = resolveSearchDirs(realRoot, includeDirs);
  const isDryRun = Boolean(dryRun);

  let normalizedExpectedHashes = null;
  if (expectedHashes !== undefined && expectedHashes !== null) {
    if (typeof expectedHashes !== "object" || Array.isArray(expectedHashes)) {
      throw new Error("expectedHashes must be a plain object mapping file paths to sha256 hex digests");
    }
    normalizedExpectedHashes = {};
    for (const [rawKey, hashVal] of Object.entries(expectedHashes)) {
      if (typeof hashVal !== "string" || !/^[a-f0-9]{64}$/i.test(hashVal.trim())) {
        throw new Error(`Invalid expectedHash value for ${rawKey}`);
      }
      const normKey = normalizeExpectedHashKey(realRoot, rawKey);
      normalizedExpectedHashes[normKey] = hashVal.trim().toLowerCase();
    }
  } else if (!isDryRun) {
    throw new Error("expectedHashes is required when dryRun is false");
  }

  if (fromSymbol === toSymbol) {
    return {
      ok: true,
      fromSymbol,
      toSymbol,
      dryRun: isDryRun,
      filesChanged: 0,
      totalReplacements: 0,
      changedFiles: [],
      fileHashes: {},
    };
  }

  const files = collectCandidateFiles(realRoot, searchDirs, extSet);
  const planned = [];
  const fileHashes = {};
  let totalReplacements = 0;

  for (const fileInfo of files) {
    const loaded = readUtf8IfText(fileInfo.absPath);
    if (!loaded) continue;
    const { text, sha256 } = loaded;
    fromRe.lastIndex = 0;
    let count = 0;
    const nextText = text.replace(fromRe, () => {
      count += 1;
      return toSymbol;
    });
    if (count === 0) continue;

    if (normalizedExpectedHashes !== null) {
      const expected = normalizedExpectedHashes[fileInfo.relPosix];
      if (!expected) {
        throw new Error(`Missing expectedHash for file: ${fileInfo.relPosix}`);
      }
      if (expected !== sha256) {
        throw new Error(`Hash mismatch for ${fileInfo.relPosix}: expected ${expected}, got ${sha256}`);
      }
    }

    const nextSha256 = sha256Buffer(Buffer.from(nextText, "utf8"));
    planned.push({
      file: fileInfo.relPosix,
      absPath: fileInfo.absPath,
      mode: fileInfo.mode,
      replacements: count,
      previousSha256: sha256,
      newSha256: nextSha256,
      nextText,
    });
    fileHashes[fileInfo.relPosix] = isDryRun ? sha256 : nextSha256;
    totalReplacements += count;
  }

  if (!isDryRun) {
    for (const item of planned) {
      assertNoSymlinkSegments(realRoot, item.absPath, item.file);
      const current = readUtf8IfText(item.absPath);
      if (!current || current.sha256 !== item.previousSha256) {
        throw new Error(`File changed concurrently before write: ${item.file}`);
      }
      atomicWriteFile(item.absPath, item.nextText, item.mode);
    }
  }

  return {
    ok: true,
    fromSymbol,
    toSymbol,
    dryRun: isDryRun,
    filesChanged: planned.length,
    totalReplacements,
    changedFiles: planned.map((item) => ({
      file: item.file,
      replacements: item.replacements,
      previousSha256: item.previousSha256,
      newSha256: item.newSha256,
    })),
    fileHashes,
  };
}
