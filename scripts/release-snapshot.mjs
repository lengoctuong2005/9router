import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_EXCLUDES = new Set([
  ".env",
  ".env.local",
  ".git",
  ".DS_Store",
  ".build-home",
  ".9router",
  ".maintenance-stage",
]);

const EXCLUDE_PREFIXES = ["app.bak-", "cli.js.bak-", "src.bak-", ".maintenance-ready-", ".env."];
const EXCLUDE_SUFFIXES = [".log", ".map"];

function isExcludedName(name, relPath = "") {
  if (DEFAULT_EXCLUDES.has(name)) return true;
  if (EXCLUDE_PREFIXES.some((p) => name.startsWith(p))) return true;
  if (EXCLUDE_SUFFIXES.some((s) => name.endsWith(s))) return true;
  const norm = relPath.split(path.sep).join("/");
  if (norm.includes("node_modules/.cache")) return true;
  if (
    norm === "rust/agent-board-hook/target" ||
    norm === "app/rust/agent-board-hook/target" ||
    norm.endsWith("/rust/agent-board-hook/target") ||
    norm.endsWith("/rust/target")
  ) {
    return true;
  }
  return false;
}

function assertSafeRelativePath(relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0")) {
    throw new Error(`Invalid relative path: ${String(relPath)}`);
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Absolute path not allowed: ${relPath}`);
  }
  const parts = relPath.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`Path traversal segment not allowed: ${relPath}`);
  }
}

function assertSafeVersion(version) {
  if (typeof version !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(version)) {
    throw new Error(`Invalid snapshot version: ${String(version)}`);
  }
}

function isSubPath(parentDir, childDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childDir));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveRealPath(filePath) {
  let existing = path.resolve(filePath);
  const missing = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error(`Cannot resolve path: ${filePath}`);
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(fs.realpathSync(existing), ...missing);
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(65536);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function timestampSlug(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

async function backupSqliteOnline(srcPath, destPath, options = {}) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const sqliteMod = await import("node:sqlite");
  if (typeof sqliteMod.backup === "function") {
    const srcDb = new sqliteMod.DatabaseSync(srcPath, { readOnly: true });
    try {
      srcDb.exec("PRAGMA busy_timeout = 5000;");
      await sqliteMod.backup(srcDb, destPath);
    } finally {
      srcDb.close();
    }
  } else {
    const srcDb = new sqliteMod.DatabaseSync(srcPath, { readOnly: true });
    try {
      srcDb.exec("PRAGMA busy_timeout = 5000;");
      const escaped = destPath.replace(/'/g, "''");
      srcDb.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      srcDb.close();
    }
  }
  const normalizeDb = new sqliteMod.DatabaseSync(destPath);
  try {
    normalizeDb.exec("PRAGMA busy_timeout = 5000;");
    if (options.scrubChallenges) {
      const table = normalizeDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'security_taint_kv'").get();
      if (table) {
        normalizeDb.exec("DELETE FROM security_taint_kv WHERE scope = 'challenge';");
      }
    }
    normalizeDb.exec("PRAGMA journal_mode = DELETE;");
  } finally {
    normalizeDb.close();
  }
  if (process.platform !== "win32") {
    fs.chmodSync(destPath, 0o600);
  }
  const quickCheck = await verifySqliteQuickCheck(destPath);
  return { quickCheck, bytes: fs.statSync(destPath).size, sha256: sha256File(destPath) };
}

async function verifySqliteQuickCheck(dbPath) {
  const sqliteMod = await import("node:sqlite");
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("PRAGMA quick_check").get();
    const result = row ? Object.values(row)[0] : null;
    if (result !== "ok") {
      throw new Error(`SQLite quick_check failed for ${dbPath}: ${result}`);
    }
    return result;
  } finally {
    db.close();
  }
}

function resolveContainedSymlink(linkPath, linkTarget, scopeRoot, { requireTargetExists = true } = {}) {
  if (!linkTarget || path.isAbsolute(linkTarget) || linkTarget.includes("\0")) {
    throw new Error(`Disallowed symlink target at ${linkPath}: ${linkTarget}`);
  }
  const resolvedScope = path.resolve(scopeRoot);
  const resolvedTarget = path.resolve(path.dirname(linkPath), linkTarget);
  if (!isSubPath(resolvedScope, resolvedTarget)) {
    throw new Error(`Escaping symlink detected at ${linkPath} -> ${linkTarget}`);
  }
  const realScope = fs.realpathSync(resolvedScope);
  if (fs.existsSync(resolvedTarget)) {
    const realTarget = fs.realpathSync(resolvedTarget);
    if (!isSubPath(realScope, realTarget)) {
      throw new Error(`Symlink realpath escapes scope at ${linkPath} -> ${linkTarget}`);
    }
    return realTarget;
  }
  if (requireTargetExists) {
    throw new Error(`Dangling or escaping symlink at ${linkPath} -> ${linkTarget}`);
  }
  return resolvedTarget;
}

function assertNoSymlinkAncestors(rootDir, destPath) {
  const realRoot = fs.realpathSync(rootDir);
  const rel = path.relative(path.resolve(rootDir), path.resolve(destPath));
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = path.resolve(rootDir);
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing restore through existing symlink at ${cur}`);
    }
    const realCur = fs.realpathSync(cur);
    if (!isSubPath(realRoot, realCur)) {
      throw new Error(`Restore path realpath escapes root at ${cur}`);
    }
  }
}

function copyTreeToBundle({
  srcRoot,
  bundleRoot,
  bundlePrefix,
  scopeRoot,
  entries,
  filterExcluded = true,
}) {
  const stack = [{ srcDir: path.resolve(srcRoot), relBase: "" }];
  const realScope = fs.realpathSync(scopeRoot);
  while (stack.length > 0) {
    const { srcDir, relBase } = stack.pop();
    const dirItems = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of dirItems) {
      const relInSrc = relBase ? `${relBase}/${item.name}` : item.name;
      if (filterExcluded && isExcludedName(item.name, relInSrc)) continue;
      const srcPath = path.join(srcDir, item.name);
      const bundleRel = `${bundlePrefix}/${relInSrc}`;
      assertSafeRelativePath(bundleRel);
      const destPath = path.join(bundleRoot, ...bundleRel.split("/"));
      const lst = fs.lstatSync(srcPath);
      if (lst.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(srcPath);
        resolveContainedSymlink(srcPath, linkTarget, scopeRoot);
        fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
        fs.symlinkSync(linkTarget, destPath);
        entries.push({
          relPath: bundleRel,
          type: "symlink",
          linkTarget,
          mode: lst.mode & 0o777,
        });
      } else if (lst.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true, mode: 0o700 });
        stack.push({ srcDir: srcPath, relBase: relInSrc });
      } else if (lst.isFile()) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
        fs.copyFileSync(srcPath, destPath);
        const origMode = lst.mode & 0o777;
        const bundleMode = (origMode & 0o111) !== 0 ? 0o700 : 0o600;
        if (process.platform !== "win32") {
          fs.chmodSync(destPath, bundleMode);
        }
        entries.push({
          relPath: bundleRel,
          type: "file",
          bytes: lst.size,
          sha256: sha256File(destPath),
          mode: origMode,
        });
      }
    }
  }
}

function copySingleArtifact({
  srcPath,
  bundleRoot,
  bundleRel,
  scopeRoot,
  entries,
  requireExecutable = false,
  rewriteSymlinkTarget = null,
}) {
  assertSafeRelativePath(bundleRel);
  const lst = fs.lstatSync(srcPath);
  const destPath = path.join(bundleRoot, ...bundleRel.split("/"));
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });

  if (lst.isSymbolicLink()) {
    const rawTarget = fs.readlinkSync(srcPath);
    const resolvedReal = resolveContainedSymlink(srcPath, rawTarget, scopeRoot || path.dirname(srcPath));
    const bundleTarget = typeof rewriteSymlinkTarget === "function"
      ? rewriteSymlinkTarget(rawTarget, resolvedReal) || rawTarget
      : rawTarget;
    fs.symlinkSync(bundleTarget, destPath);
    entries.push({
      relPath: bundleRel,
      type: "symlink",
      linkTarget: bundleTarget,
      ...(bundleTarget !== rawTarget ? { originalLinkTarget: rawTarget } : {}),
      mode: lst.mode & 0o777,
    });
    return;
  }

  if (!lst.isFile()) {
    throw new Error(`Expected file artifact at ${srcPath}`);
  }
  const origMode = lst.mode & 0o777;
  if (requireExecutable && process.platform !== "win32" && (origMode & 0o111) === 0) {
    throw new Error(`Artifact is not executable: ${srcPath}`);
  }
  fs.copyFileSync(srcPath, destPath);
  if (process.platform !== "win32") {
    fs.chmodSync(destPath, (origMode & 0o111) !== 0 ? 0o700 : 0o600);
  }
  entries.push({
    relPath: bundleRel,
    type: "file",
    bytes: lst.size,
    sha256: sha256File(destPath),
    mode: origMode,
  });
}

function collectSystemdFiles(systemdDir) {
  if (!systemdDir || !fs.existsSync(systemdDir)) return [];
  const results = [];
  for (const name of fs.readdirSync(systemdDir).sort()) {
    if (!name.startsWith("9router")) continue;
    const full = path.join(systemdDir, name);
    const lst = fs.lstatSync(full);
    if (name.endsWith(".service") || name.endsWith(".timer")) {
      if (lst.isFile() || lst.isSymbolicLink()) {
        results.push({ srcPath: full, bundleRel: `systemd/${name}` });
      }
    } else if ((name.endsWith(".service.d") || name.endsWith(".timer.d")) && lst.isDirectory()) {
      for (const conf of fs.readdirSync(full).sort()) {
        if (!conf.endsWith(".conf")) continue;
        const confPath = path.join(full, conf);
        const confLst = fs.lstatSync(confPath);
        if (confLst.isFile() || confLst.isSymbolicLink()) {
          results.push({ srcPath: confPath, bundleRel: `systemd/${name}/${conf}` });
        }
      }
    }
  }
  return results;
}

export async function createReleaseSnapshot(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(homeDir, ".9router"));
  const version = options.version || `vnext-${timestampSlug()}`;
  assertSafeVersion(version);

  const snapshotRoot = path.resolve(
    options.snapshotRoot || path.join(homeDir, ".local", "share", "9router", "release-snapshots")
  );
  const bundleDir = path.join(snapshotRoot, version);

  const cliDir = options.cliDir ? path.resolve(options.cliDir) : null;
  const binDir = options.binDir ? path.resolve(options.binDir) : null;
  const prefixScopeRoot = options.prefixRoot
    ? path.resolve(options.prefixRoot)
    : cliDir
      ? path.resolve(cliDir, "..", "..", "..")
      : null;

  for (const guardDir of [dataDir, cliDir, binDir].filter(Boolean)) {
    const realGuard = resolveRealPath(guardDir);
    const realBundle = resolveRealPath(bundleDir);
    if (isSubPath(realGuard, realBundle) || isSubPath(realBundle, realGuard)) {
      throw new Error(`Snapshot destination ${bundleDir} must be independent of ${guardDir}`);
    }
  }
  if (fs.existsSync(bundleDir)) {
    throw new Error(`Snapshot version already exists: ${bundleDir}`);
  }

  fs.mkdirSync(snapshotRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(bundleDir, { mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(bundleDir, 0o700);
  }

  const entries = [];
  const env = options.env || process.env;
  const dbSources = options.sqliteSources || [
    { src: path.join(dataDir, "db", "data.sqlite"), rel: "data/db/data.sqlite", required: true },
    {
      src: path.resolve(env.AGENT_BOARD_DB || path.join(dataDir, "agent-board.db")),
      rel: "data/agent-board.db",
      required: false,
      scrubChallenges: true,
    },
    {
      src: path.resolve(env.NINEROUTER_PROMPT_DB_PATH || path.join(homeDir, ".9router", "prompt-history.sqlite")),
      rel: "data/prompt-history.sqlite",
      required: false,
    },
  ];

  const durableSources = options.durableSources || [
    { src: env.NINEROUTER_PROMPT_SPOOL_PATH || path.join(homeDir, ".9router", "prompt-spool.jsonl"), rel: "data/prompt-spool.jsonl" },
    { src: path.join(env.NINEROUTER_SHADOW_ROOT || env.NINEROUTER_DATA_DIR || dataDir, "chronos-events.jsonl"), rel: "data/chronos-events.jsonl" },
    { src: path.join(env.NINEROUTER_SHADOW_ROOT || env.NINEROUTER_DATA_DIR || dataDir, "events.jsonl"), rel: "data/events.jsonl" },
    { src: path.join(dataDir, "pxpipe", "events.jsonl"), rel: "data/pxpipe/events.jsonl" },
    { src: path.join(dataDir, "pxpipe", "events.jsonl.1"), rel: "data/pxpipe/events.jsonl.1" },
  ];
  for (const item of [...dbSources, ...durableSources]) {
    const realSource = resolveRealPath(item.src);
    const realBundle = resolveRealPath(bundleDir);
    if (isSubPath(realSource, realBundle) || isSubPath(realBundle, realSource)) {
      throw new Error(`Snapshot destination ${bundleDir} overlaps source ${item.src}`);
    }
  }

  for (const item of dbSources) {
    const srcPath = path.resolve(item.src);
    assertSafeRelativePath(item.rel);
    if (!fs.existsSync(srcPath)) {
      if (item.required) {
        throw new Error(`Required SQLite database missing: ${srcPath}`);
      }
      continue;
    }
    const destPath = path.join(bundleDir, ...item.rel.split("/"));
    const info = await backupSqliteOnline(srcPath, destPath, { scrubChallenges: Boolean(item.scrubChallenges) });
    entries.push({
      relPath: item.rel,
      type: "sqlite",
      bytes: info.bytes,
      sha256: info.sha256,
      mode: 0o600,
      quickCheck: info.quickCheck,
    });
  }

  for (const item of durableSources) {
    const srcPath = path.resolve(item.src);
    if (!fs.existsSync(srcPath)) continue;
    if (!fs.lstatSync(srcPath).isFile()) throw new Error(`Expected regular data file: ${srcPath}`);
    copySingleArtifact({ srcPath, bundleRoot: bundleDir, bundleRel: item.rel, entries });
  }

  const shadowDir = path.join(dataDir, "shadow-backup");
  if (fs.existsSync(shadowDir)) {
    if (!fs.lstatSync(shadowDir).isDirectory()) throw new Error(`Expected shadow backup directory: ${shadowDir}`);
    copyTreeToBundle({ srcRoot: shadowDir, bundleRoot: bundleDir, bundlePrefix: "data/shadow-backup", scopeRoot: shadowDir, entries, filterExcluded: false });
  }

  if (cliDir) {
    if (!fs.existsSync(cliDir) || !fs.statSync(cliDir).isDirectory()) {
      throw new Error(`Required CLI runtime directory missing: ${cliDir}`);
    }
    const cliEntry = path.join(cliDir, "cli.js");
    const appServer = path.join(cliDir, "app", "server.js");
    if (!fs.existsSync(cliEntry) || !fs.existsSync(appServer)) {
      throw new Error(`Incomplete CLI runtime directory (missing cli.js or app/server.js): ${cliDir}`);
    }
    copyTreeToBundle({
      srcRoot: cliDir,
      bundleRoot: bundleDir,
      bundlePrefix: "runtime/cli",
      scopeRoot: cliDir,
      entries,
    });
  }

  if (binDir) {
    const binPath = path.join(binDir, "9router");
    if (!fs.existsSync(binPath)) {
      throw new Error(`Required CLI bin entrypoint missing: ${binPath}`);
    }
    const realCliEntry = cliDir ? fs.realpathSync(path.join(cliDir, "cli.js")) : null;
    copySingleArtifact({
      srcPath: binPath,
      bundleRoot: bundleDir,
      bundleRel: "runtime/bin/9router",
      scopeRoot: prefixScopeRoot || path.resolve(binDir, ".."),
      entries,
      rewriteSymlinkTarget: realCliEntry
        ? (_raw, resolvedReal) => (resolvedReal === realCliEntry ? "../cli/cli.js" : null)
        : null,
    });
  }

  const rustHookPaths = options.rustHookPaths || [
    path.join(homeDir, ".local", "bin", "9router-agent-hook"),
    path.join(homeDir, ".local", "share", "9router", "agent-board", "9router-agent-hook"),
  ];
  rustHookPaths.forEach((hookPath, idx) => {
    const resolved = path.resolve(hookPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Required Rust hook binary missing: ${resolved}`);
    }
    copySingleArtifact({
      srcPath: resolved,
      bundleRoot: bundleDir,
      bundleRel: `hooks/rust-${idx}/9router-agent-hook`,
      scopeRoot: path.dirname(resolved),
      entries,
      requireExecutable: true,
    });
  });

  const pythonHookPath = path.resolve(
    options.pythonHookPath || path.join(homeDir, ".local", "share", "9router", "agent-board", "agent-board-hook.py")
  );
  if (!fs.existsSync(pythonHookPath)) {
    throw new Error(`Required Python hook script missing: ${pythonHookPath}`);
  }
  copySingleArtifact({
    srcPath: pythonHookPath,
    bundleRoot: bundleDir,
    bundleRel: "hooks/python/agent-board-hook.py",
    scopeRoot: path.dirname(pythonHookPath),
    entries,
  });

  const agentBoardShareDir = path.dirname(pythonHookPath);
  for (const companionName of [
    "9router-agent-mcp",
    "9router-mcp-hub",
    "9router-activity-hook",
    "9router-pretool-guard",
    "9router-post-verifier",
    "9router-guide-hook",
    "9router-auto-mode",
    "9router-agents-rs",
    "9router-cas",
    "agent-board-mcp.mjs",
  ]) {
    const companionPath = path.join(agentBoardShareDir, companionName);
    if (!fs.existsSync(companionPath)) continue;
    copySingleArtifact({
      srcPath: companionPath,
      bundleRoot: bundleDir,
      bundleRel: `hooks/companion/${companionName}`,
      scopeRoot: agentBoardShareDir,
      entries,
    });
  }

  const systemdDir = options.systemdDir
    ? path.resolve(options.systemdDir)
    : path.join(homeDir, ".config", "systemd", "user");
  for (const unit of collectSystemdFiles(systemdDir)) {
    copySingleArtifact({
      srcPath: unit.srcPath,
      bundleRoot: bundleDir,
      bundleRel: unit.bundleRel,
      scopeRoot: systemdDir,
      entries,
    });
  }

  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const manifest = {
    schemaVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    bundleDir,
    sources: {
      dataDir,
      dataSources: [...dbSources, ...durableSources].map((item) => path.resolve(item.src)),
      cliDir,
      binDir,
      rustHookPaths: rustHookPaths.map((p) => path.resolve(p)),
      pythonHookPath,
      systemdDir,
    },
    entries,
  };

  const manifestJson = JSON.stringify(manifest, null, 2);
  const manifestPath = path.join(bundleDir, "manifest.json");
  const manifestShaPath = path.join(bundleDir, "manifest.sha256");
  fs.writeFileSync(manifestPath, manifestJson, { mode: 0o600 });
  if (process.platform !== "win32") {
    fs.chmodSync(manifestPath, 0o600);
  }
  const manifestDigest = crypto.createHash("sha256").update(manifestJson).digest("hex");
  fs.writeFileSync(manifestShaPath, `${manifestDigest}  manifest.json\n`, { mode: 0o600 });
  if (process.platform !== "win32") {
    fs.chmodSync(manifestShaPath, 0o600);
  }

  await verifyReleaseSnapshot(bundleDir);
  return { manifest, manifestDigest };
}

function collectDiskRelPaths(rootDir) {
  const found = new Map();
  const stack = [{ dir: rootDir, relBase: "" }];
  while (stack.length > 0) {
    const { dir, relBase } = stack.pop();
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${item.name}` : item.name;
      if (rel === "manifest.json" || rel === "manifest.sha256") continue;
      const full = path.join(dir, item.name);
      const lst = fs.lstatSync(full);
      if (lst.isDirectory()) {
        stack.push({ dir: full, relBase: rel });
      } else {
        found.set(rel, { full, lst });
      }
    }
  }
  return found;
}

export async function verifyReleaseSnapshot(bundleDir) {
  const resolvedBundle = path.resolve(bundleDir);
  const manifestPath = path.join(resolvedBundle, "manifest.json");
  const manifestShaPath = path.join(resolvedBundle, "manifest.sha256");
  if (!fs.existsSync(manifestPath) || !fs.existsSync(manifestShaPath)) {
    throw new Error(`Missing manifest or manifest.sha256 in ${resolvedBundle}`);
  }

  const manifestRaw = fs.readFileSync(manifestPath, "utf8");
  const expectedShaLine = fs.readFileSync(manifestShaPath, "utf8").trim().split(/\s+/)[0];
  const actualManifestSha = crypto.createHash("sha256").update(manifestRaw).digest("hex");
  if (!expectedShaLine || expectedShaLine !== actualManifestSha) {
    throw new Error(`Manifest digest mismatch in ${resolvedBundle}`);
  }

  const manifest = JSON.parse(manifestRaw);
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error(`Empty or invalid manifest entries in ${resolvedBundle}`);
  }

  const diskFiles = collectDiskRelPaths(resolvedBundle);
  const seen = new Set();

  for (const entry of manifest.entries) {
    assertSafeRelativePath(entry.relPath);
    if (seen.has(entry.relPath)) {
      throw new Error(`Duplicate manifest entry: ${entry.relPath}`);
    }
    seen.add(entry.relPath);

    const disk = diskFiles.get(entry.relPath);
    if (!disk) {
      throw new Error(`Missing artifact in bundle: ${entry.relPath}`);
    }

    if (entry.type === "symlink") {
      if (!disk.lst.isSymbolicLink()) {
        throw new Error(`Expected symlink at ${entry.relPath}`);
      }
      const actualTarget = fs.readlinkSync(disk.full);
      if (actualTarget !== entry.linkTarget) {
        throw new Error(`Symlink target mismatch at ${entry.relPath}`);
      }
      resolveContainedSymlink(disk.full, actualTarget, resolvedBundle);
    } else if (entry.type === "file" || entry.type === "sqlite") {
      if (!disk.lst.isFile() || disk.lst.isSymbolicLink()) {
        throw new Error(`Expected regular file at ${entry.relPath}`);
      }
      if (disk.lst.size !== entry.bytes) {
        throw new Error(`Size mismatch at ${entry.relPath}`);
      }
      const actualHash = sha256File(disk.full);
      if (actualHash !== entry.sha256) {
        throw new Error(`SHA-256 mismatch at ${entry.relPath}`);
      }
      if (entry.type === "sqlite") {
        await verifySqliteQuickCheck(disk.full);
      }
    } else {
      throw new Error(`Unknown entry type ${entry.type} at ${entry.relPath}`);
    }
  }

  for (const extraRel of diskFiles.keys()) {
    if (!seen.has(extraRel)) {
      throw new Error(`Unexpected file in bundle: ${extraRel}`);
    }
  }

  return {
    ok: true,
    version: manifest.version,
    entryCount: manifest.entries.length,
    manifestSha256: actualManifestSha,
  };
}

export async function restoreReleaseSnapshot(bundleDir, restoreRoot) {
  const resolvedBundle = path.resolve(bundleDir);
  const resolvedRestore = path.resolve(restoreRoot);

  const verification = await verifyReleaseSnapshot(resolvedBundle);
  const manifest = JSON.parse(fs.readFileSync(path.join(resolvedBundle, "manifest.json"), "utf8"));

  const realRestore = resolveRealPath(resolvedRestore);
  if (path.parse(realRestore).root === realRestore || realRestore === fs.realpathSync(os.homedir())) {
    throw new Error(`Refusing restore to unsafe root: ${resolvedRestore}`);
  }
  const forbidden = [
    resolvedBundle,
    manifest.sources?.dataDir,
    ...(manifest.sources?.dataSources || []),
    manifest.sources?.cliDir,
    manifest.sources?.binDir,
    manifest.sources?.systemdDir,
    ...(manifest.sources?.rustHookPaths || []),
    manifest.sources?.pythonHookPath,
  ].filter(Boolean);

  for (const src of forbidden) {
    const realSource = resolveRealPath(src);
    if (isSubPath(realSource, realRestore) || isSubPath(realRestore, realSource)) {
      throw new Error(`Restore root ${resolvedRestore} overlaps with source/bundle ${src}`);
    }
  }

  fs.mkdirSync(resolvedRestore, { recursive: true, mode: 0o700 });
  const restored = [];

  const fileEntries = manifest.entries.filter((e) => e.type !== "symlink");
  const symlinkEntries = manifest.entries.filter((e) => e.type === "symlink");

  for (const entry of fileEntries) {
    assertSafeRelativePath(entry.relPath);
    const srcPath = path.join(resolvedBundle, ...entry.relPath.split("/"));
    const destPath = path.join(resolvedRestore, ...entry.relPath.split("/"));
    assertNoSymlinkAncestors(resolvedRestore, destPath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
    fs.copyFileSync(srcPath, destPath);
    if (process.platform !== "win32") {
      fs.chmodSync(destPath, entry.mode);
    }
    const actualHash = sha256File(destPath);
    if (actualHash !== entry.sha256) {
      throw new Error(`Restored SHA-256 mismatch at ${entry.relPath}`);
    }
    const actualMode = fs.statSync(destPath).mode & 0o777;
    if (process.platform !== "win32" && actualMode !== entry.mode) {
      throw new Error(`Restored mode mismatch at ${entry.relPath}: ${actualMode.toString(8)} != ${entry.mode.toString(8)}`);
    }
    if (entry.type === "sqlite") {
      await verifySqliteQuickCheck(destPath);
    }
    restored.push({ relPath: entry.relPath, type: entry.type, sha256: actualHash, mode: actualMode });
  }

  let pendingLinks = symlinkEntries;
  while (pendingLinks.length) {
    const deferred = [];
    for (const entry of pendingLinks) {
      assertSafeRelativePath(entry.relPath);
      const destPath = path.join(resolvedRestore, ...entry.relPath.split("/"));
      assertNoSymlinkAncestors(resolvedRestore, destPath);
      fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
      const target = resolveContainedSymlink(destPath, entry.linkTarget, resolvedRestore, { requireTargetExists: false });
      if (!fs.existsSync(target)) {
        deferred.push(entry);
        continue;
      }
      fs.symlinkSync(entry.linkTarget, destPath);
      restored.push({ relPath: entry.relPath, type: "symlink", linkTarget: entry.linkTarget });
    }
    if (deferred.length === pendingLinks.length) throw new Error("Dangling or cyclic restore symlinks");
    pendingLinks = deferred;
  }

  return {
    ok: true,
    version: verification.version,
    restoreRoot: resolvedRestore,
    restoredCount: restored.length,
    restored,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--") && rest[i + 1]) {
      args[rest[i].slice(2)] = rest[++i];
    }
  }
  if (cmd === "create") {
    const res = await createReleaseSnapshot({
      version: args.version,
      snapshotRoot: args.dest,
      homeDir: args.home,
      dataDir: args.data,
      cliDir: args.cli,
      binDir: args.bin,
      systemdDir: args.systemd,
      pythonHookPath: args.pythonHook,
      rustHookPaths: args.rustHooks ? args.rustHooks.split(",") : undefined,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, version: res.manifest.version, bundleDir: res.manifest.bundleDir, entries: res.manifest.entries.length, manifestDigest: res.manifestDigest })}\n`);
  } else if (cmd === "verify") {
    const res = await verifyReleaseSnapshot(args.bundle);
    process.stdout.write(`${JSON.stringify(res)}\n`);
  } else if (cmd === "restore") {
    const res = await restoreReleaseSnapshot(args.bundle, args.to);
    process.stdout.write(`${JSON.stringify({ ok: res.ok, version: res.version, restoreRoot: res.restoreRoot, restoredCount: res.restoredCount })}\n`);
  } else {
    process.stderr.write("Usage: release-snapshot.mjs <create|verify|restore> [--arg value ...]\n");
    process.exit(2);
  }
}
