#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const cliDir = path.resolve(__dirname, "..");
const appDir = path.resolve(cliDir, "..");
const cliAppDir = process.env.NINEROUTER_CLI_APP_DIR || path.join(cliDir, "app");
const buildHomeDir = path.join(cliDir, ".build-home");
const buildDistDirName = ".next-cli-build";
const buildDistDir = path.join(appDir, buildDistDirName);

// Exclude patterns for files/folders we don't want to copy
const EXCLUDE_PATTERNS = [
  "@img",           // Sharp image processing (not needed with unoptimized images)
  "sharp",          // Sharp core lib (not needed with unoptimized images)
  "detect-libc",    // Sharp dependency
  ".env",           // Environment files
  ".env.local",
  ".build-home",
  ".9router",
  ".git",
  ".env.*.local",
  "*.log",          // Log files
  "tmp",            // Temp files
  ".DS_Store",      // macOS files
];

function shouldExclude(name) {
  return EXCLUDE_PATTERNS.some(pattern => {
    if (pattern.includes("*")) {
      const regex = new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
      return regex.test(name);
    }
    return name === pattern;
  });
}

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) {
    console.warn(`Warning: Source ${src} does not exist`);
    return;
  }
  
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldExclude(entry.name)) {
      continue;
    }

    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    // Skip broken symlinks (common in workspace setups)
    try {
      fs.accessSync(srcPath);
    } catch {
      continue;
    }

    if (entry.isDirectory()) {
      copyRecursive(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      // Resolve and copy target (avoid linking outside bundle)
      try {
        const real = fs.realpathSync(srcPath);
        if (fs.statSync(real).isDirectory()) {
          copyRecursive(real, destPath);
        } else {
          fs.copyFileSync(real, destPath);
        }
      } catch {}
    } else {
      try {
        fs.copyFileSync(srcPath, destPath);
      } catch {}
    }
  }
}

function resolveStandaloneBuild(appDir, buildDistDir) {
  const legacyStandaloneRoot = path.join(appDir, ".next", "standalone");
  const resolvedStandaloneRoot = path.join(buildDistDir, "standalone");
  let standaloneRoot = fs.existsSync(resolvedStandaloneRoot)
    ? resolvedStandaloneRoot
    : legacyStandaloneRoot;

  // Next.js 16 nests standalone output under the project name when
  // NEXT_TRACING_ROOT_MODE=workspace, e.g. standalone/9router/server.js.
  const pkgName = path.basename(appDir);
  const nestedRoot = path.join(standaloneRoot, pkgName);
  if (fs.existsSync(path.join(nestedRoot, "server.js")) && !fs.existsSync(path.join(standaloneRoot, "server.js"))) {
    console.log(`ℹ️  Detected nested standalone output: ${pkgName}/`);
    standaloneRoot = nestedRoot;
  }

  const standaloneApp = fs.existsSync(path.join(standaloneRoot, "server.js"))
    ? standaloneRoot
    : path.join(standaloneRoot, "app");
  if (!fs.existsSync(standaloneApp)) {
    throw new Error(
      "Next.js standalone build not found under .next/standalone; " +
      "expected either .next/standalone/server.js or .next/standalone/app/",
    );
  }

  return { standaloneApp, standaloneRoot };
}

function findTracedNodeModules(standaloneRoot, standaloneApp) {
  const rootNm = path.join(standaloneRoot, "node_modules");
  if (fs.existsSync(rootNm) && !fs.lstatSync(rootNm).isSymbolicLink()) {
    return rootNm;
  }
  const appBase = path.basename(standaloneApp);
  for (const entry of fs.readdirSync(standaloneRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === appBase) continue;
    const candidate = path.join(standaloneRoot, entry.name, "node_modules");
    if (fs.existsSync(candidate) && !fs.lstatSync(candidate).isSymbolicLink()) {
      return candidate;
    }
  }
  return null;
}

function copyStandaloneBuild(appDir, buildDistDir, cliAppDir) {
  const { standaloneApp, standaloneRoot } = resolveStandaloneBuild(appDir, buildDistDir);
  const appNm = path.join(standaloneApp, "node_modules");
  const isSymlinkedAppNm = fs.existsSync(appNm) && fs.lstatSync(appNm).isSymbolicLink();
  const outerStandalone = path.join(buildDistDir, "standalone");
  const tracedNm = isSymlinkedAppNm ? findTracedNodeModules(outerStandalone, standaloneApp) : null;

  if (isSymlinkedAppNm && tracedNm) {
    fs.mkdirSync(cliAppDir, { recursive: true });
    for (const entry of fs.readdirSync(standaloneApp, { withFileTypes: true })) {
      if (entry.name === "node_modules" || shouldExclude(entry.name)) continue;
      const srcPath = path.join(standaloneApp, entry.name);
      const destPath = path.join(cliAppDir, entry.name);
      if (entry.isDirectory()) {
        copyRecursive(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
    copyRecursive(tracedNm, path.join(cliAppDir, "node_modules"));
    return;
  }

  copyRecursive(standaloneApp, cliAppDir);

  const standaloneNodeModules = path.join(standaloneRoot, "node_modules");
  if (standaloneApp !== standaloneRoot && fs.existsSync(standaloneNodeModules)) {
    copyRecursive(standaloneNodeModules, path.join(cliAppDir, "node_modules"));
  }
}

function mergeServerArtifacts(buildDistDir, cliAppDir) {
  const serverSrc = path.join(buildDistDir, "server");
  const serverDest = path.join(cliAppDir, buildDistDirName, "server");
  if (!fs.existsSync(serverSrc)) {
    throw new Error(`Complete Next.js server build not found: ${serverSrc}`);
  }
  copyRecursive(serverSrc, serverDest);
}

function assertRequiredApiArtifacts(cliAppDir) {
  const requiredArtifacts = [
    "app/api/v1/chat/completions/route.js",
    "app/api/v1/messages/route.js",
  ];
  const serverDir = path.join(cliAppDir, buildDistDirName, "server");
  const missingArtifacts = requiredArtifacts
    .map((artifact) => path.join(serverDir, artifact))
    .filter((artifact) => !fs.existsSync(artifact));

  if (missingArtifacts.length > 0) {
    throw new Error(
      `Required CLI API route artifact${missingArtifacts.length === 1 ? " is" : "s are"} missing:\n` +
      missingArtifacts.join("\n"),
    );
  }
}

const DEEPSEEK_POW_FILES = ["deepseek-pow-worker.mjs", "deepseek-pow-hash.js"];

// The PoW worker runs in a worker_threads Worker and resolves its relative
// import from the filesystem, so neither Next bundling nor standalone file
// tracing follows it: tracing ships the worker but drops deepseek-pow-hash.js
// (9router issue 5460). Copy both explicitly instead of relying on tracing.
function copyDeepSeekPowFiles(appDir, cliAppDir) {
  const srcDir = path.join(appDir, "open-sse/lib");
  const destDir = path.join(cliAppDir, "open-sse/lib");
  for (const file of DEEPSEEK_POW_FILES) {
    const src = path.join(srcDir, file);
    if (!fs.existsSync(src)) {
      throw new Error(`DeepSeek PoW source file not found: ${src}`);
    }
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(src, path.join(destDir, file));
  }
}

function assertDeepSeekPowFiles(cliAppDir) {
  const missing = DEEPSEEK_POW_FILES
    .map((file) => path.join(cliAppDir, "open-sse/lib", file))
    .filter((filePath) => !fs.existsSync(filePath));
  if (missing.length > 0) {
    throw new Error(
      `Required DeepSeek PoW worker file${missing.length === 1 ? " is" : "s are"} missing:\n` +
      missing.join("\n"),
    );
  }
}

function ensureModuleInBundle(pkg, { appDir, cliAppDir, requiredFile } = {}) {
  const dest = path.join(cliAppDir, "node_modules", pkg);
  if (fs.existsSync(requiredFile ? path.join(dest, requiredFile) : dest)) {
    console.log(`✅ ${pkg} already bundled`);
    return;
  }
  const candidates = [path.join(appDir, "node_modules", pkg), path.join(path.dirname(appDir), "node_modules", pkg)];
  const src = candidates.find((p) => fs.existsSync(requiredFile ? path.join(p, requiredFile) : p));
  if (requiredFile) {
    if (!src) throw new Error(`Required ${pkg} runtime file not found: ${requiredFile}`);
    if (!fs.existsSync(dest)) copyRecursive(src, dest);
    const target = path.join(dest, requiredFile);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(src, requiredFile), target);
  } else if (src) {
    copyRecursive(src, dest);
  } else {
    console.warn(`⚠️  ${pkg} not found locally`);
    return;
  }
  console.log(`✅ Bundled ${pkg}`);
}

function buildCliPackage() {
  console.log("📦 Building 9Router CLI package with Next.js...\n");

  fs.mkdirSync(buildHomeDir, { recursive: true });
  fs.mkdirSync(path.join(buildHomeDir, "AppData", "Roaming"), { recursive: true });
  fs.mkdirSync(path.join(buildHomeDir, "AppData", "Local"), { recursive: true });

  // Step 0: Sync version from app/cli/package.json to app/package.json
  console.log("0️⃣  Syncing version to app/package.json...");
  const cliPkg = JSON.parse(fs.readFileSync(path.join(cliDir, "package.json"), "utf8"));
  const appPkgPath = path.join(appDir, "package.json");
  const appPkg = JSON.parse(fs.readFileSync(appPkgPath, "utf8"));
  if (appPkg.version !== cliPkg.version) {
    appPkg.version = cliPkg.version;
    fs.writeFileSync(appPkgPath, JSON.stringify(appPkg, null, 2) + "\n");
    console.log(`✅ Version synced: ${cliPkg.version}\n`);
  } else {
    console.log(`✅ Version already synced: ${cliPkg.version}\n`);
  }

  // Step 1: Build app with Next.js (workspace tracing root → traced node_modules in standalone).
  console.log("1️⃣  Building Next.js app...");
  try {
    execSync("npm run build", {
      stdio: "inherit",
      cwd: appDir,
      env: {
        ...process.env,
        HOME: buildHomeDir,
        USERPROFILE: buildHomeDir,
        APPDATA: path.join(buildHomeDir, "AppData", "Roaming"),
        LOCALAPPDATA: path.join(buildHomeDir, "AppData", "Local"),
        NEXT_DIST_DIR: buildDistDirName,
        NEXT_TRACING_ROOT_MODE: "workspace",
      }
    });
    console.log("✅ Next.js build completed\n");
  } catch (error) {
    console.error("❌ Next.js build failed");
    process.exit(1);
  }

  // Step 2: Clean old app/cli/app if exists
  console.log("2️⃣  Cleaning old app/cli/app...");
  if (fs.existsSync(cliAppDir)) {
    fs.rmSync(cliAppDir, { recursive: true, force: true });
  }
  console.log("✅ Cleaned\n");

  // Step 3: Copy Next.js standalone build to app/cli/app.
  // Newer Next.js standalone output writes server.js/package.json plus .next/, src/, and
  // node_modules/ directly under .next/standalone. Older builds may still use a nested app/.
  console.log("3️⃣  Copying Next.js standalone build to app/cli/app...");
  try {
    copyStandaloneBuild(appDir, buildDistDir, cliAppDir);
  } catch (error) {
    console.error("❌ Next.js standalone build not found under .next/standalone");
    console.error("Expected either .next/standalone/server.js or .next/standalone/app/");
    process.exit(1);
  }
  console.log("✅ Copied standalone build\n");

  // Step 3a: Copy custom server (injects real socket IP, strips spoofable XFF).
  const customServerSrc = path.join(appDir, "custom-server.js");
  if (fs.existsSync(customServerSrc)) {
    fs.copyFileSync(customServerSrc, path.join(cliAppDir, "custom-server.js"));
    console.log("✅ Copied custom-server.js\n");
  } else {
    console.error("❌ custom-server.js not found — without it no request can be proven local,");
    console.error("   so the packaged CLI would demand an API key for its own dashboard and /v1.");
    process.exit(1);
  }

  // Step 3b: DeepSeek PoW worker + its hash dependency (runtime-loaded, not traced).
  console.log("3️⃣ b Copying DeepSeek PoW worker files...");
  copyDeepSeekPowFiles(appDir, cliAppDir);
  assertDeepSeekPowFiles(cliAppDir);
  console.log("✅ Copied DeepSeek PoW worker files\n");

  // Step 3c: Ensure sql.js (pure JS fallback) bundled in app/cli/app/node_modules.
  // Strip better-sqlite3 (native) — it lives in ~/.9router/runtime to avoid
  // Windows EBUSY during global CLI updates. node:sqlite (Node ≥22.5) is also
  // available as a no-install middle tier.
  console.log("3️⃣ c Configuring SQLite drivers...");
  ensureModuleInBundle("sql.js", { appDir, cliAppDir, requiredFile: "dist/sql-wasm.wasm" });
  ensureModuleInBundle("confbox", { appDir, cliAppDir });
  ensureModuleInBundle("undici", { appDir, cliAppDir });
  // `open` is external (see serverExternalPackages in next.config.mjs), so it must exist in
  // the bundle's node_modules or every importer throws MODULE_NOT_FOUND at runtime. Output
  // tracing normally copies it; this is the same belt-and-braces guard used for sql.js.
  ensureModuleInBundle("open", { appDir, cliAppDir });
  const betterDir = path.join(cliAppDir, "node_modules", "better-sqlite3");
  if (fs.existsSync(betterDir)) {
    fs.rmSync(betterDir, { recursive: true, force: true });
    console.log("✅ Stripped better-sqlite3 (lives in ~/.9router/runtime)");
  }
  console.log("");

  // Step 4: Copy static files
  console.log("4️⃣  Copying static files...");
  const staticSrc = path.join(appDir, ".next", "static");
  const staticSrcResolved = path.join(buildDistDir, "static");
  const staticDest = path.join(cliAppDir, buildDistDirName, "static");
  if (fs.existsSync(staticSrcResolved) || fs.existsSync(staticSrc)) {
    copyRecursive(fs.existsSync(staticSrcResolved) ? staticSrcResolved : staticSrc, staticDest);
    console.log("✅ Copied static files\n");
  } else {
    console.log("⏭️  No static files found\n");
  }

  // Step 5: Copy public folder if exists
  console.log("5️⃣  Copying public folder...");
  const publicSrc = path.join(appDir, "public");
  const publicDest = path.join(cliAppDir, "public");
  if (fs.existsSync(publicSrc)) {
    copyRecursive(publicSrc, publicDest);
    console.log("✅ Copied public folder\n");
  } else {
    console.log("⏭️  No public folder found\n");
  }

  // Step 6: Copy vendor-chunks (required for production)
  console.log("6️⃣  Copying vendor-chunks...");
  const vendorChunksSrc = path.join(appDir, ".next", "server", "vendor-chunks");
  const vendorChunksSrcResolved = path.join(buildDistDir, "server", "vendor-chunks");
  const vendorChunksDest = path.join(cliAppDir, buildDistDirName, "server", "vendor-chunks");
  if (fs.existsSync(vendorChunksSrcResolved) || fs.existsSync(vendorChunksSrc)) {
    copyRecursive(fs.existsSync(vendorChunksSrcResolved) ? vendorChunksSrcResolved : vendorChunksSrc, vendorChunksDest);
    console.log("✅ Copied vendor-chunks\n");
  } else {
    console.log("⏭️  No vendor-chunks found\n");
  }

  // Step 6b: Merge the complete generated server tree. Next.js standalone output
  // is trace-pruned and can omit route modules or chunks loaded dynamically.
  console.log("6️⃣ b Copying complete server artifacts...");
  mergeServerArtifacts(buildDistDir, cliAppDir);
  assertRequiredApiArtifacts(cliAppDir);
  console.log("✅ Copied complete server artifacts\n");

  // Step 7: Copy MITM server files (not bundled by Next.js standalone)
  console.log("7️⃣  Copying MITM server files...");
  const mitmSrc = path.join(appDir, "src", "mitm");
  const mitmDest = path.join(cliAppDir, "src", "mitm");
  if (fs.existsSync(mitmSrc)) {
    copyRecursive(mitmSrc, mitmDest);
    console.log("✅ Copied MITM files\n");
  } else {
    console.log("⏭️  No MITM files found\n");
  }

  // Step 7b: Copy standalone updater (headless Node process for install progress)
  console.log("7️⃣ b Copying updater files...");
  const updaterSrc = path.join(appDir, "src", "lib", "updater");
  const updaterDest = path.join(cliAppDir, "src", "lib", "updater");
  if (fs.existsSync(updaterSrc)) {
    copyRecursive(updaterSrc, updaterDest);
    console.log("✅ Copied updater files\n");
  } else {
    console.log("⏭️  No updater files found\n");
  }

  console.log("7️⃣ c Copying 3-process IPC & isolated worker runtime files...");
  const runtimeDirs = [
    ["src/lib", "src/lib"],
    ["src/sse", "src/sse"],
    ["src/shared", "src/shared"],
    ["open-sse", "open-sse"],
  ];
  for (const [srcRel, destRel] of runtimeDirs) {
    const src = path.join(appDir, srcRel);
    const dest = path.join(cliAppDir, destRel);
    if (fs.existsSync(src)) {
      copyRecursive(src, dest);
    }
  }
  const runtimeFiles = [
    ["src/lib/dataDir.js", "src/lib/dataDir.js"],
    ["src/lib/localDb.js", "src/lib/localDb.js"],
    ["src/lib/usageDb.js", "src/lib/usageDb.js"],
    ["open-sse/services/systemoneRouter.js", "open-sse/services/systemoneRouter.js"],
    ["open-sse/services/banditRouter.js", "open-sse/services/banditRouter.js"],
    ["open-sse/services/gearbox.js", "open-sse/services/gearbox.js"],
    ["open-sse/services/localDedupCache.js", "open-sse/services/localDedupCache.js"],
    ["open-sse/services/runtimeSteering.js", "open-sse/services/runtimeSteering.js"],
    ["open-sse/rtk/cacheRoi.js", "open-sse/rtk/cacheRoi.js"],
    ["open-sse/executors/browserExecutableCheck.js", "open-sse/executors/browserExecutableCheck.js"],
    ["scripts/release-snapshot.mjs", "scripts/release-snapshot.mjs"],
    ["scripts/canary-health-guard.mjs", "scripts/canary-health-guard.mjs"],
  ];
  for (const [srcRel, destRel] of runtimeFiles) {
    const src = path.join(appDir, srcRel);
    const dest = path.join(cliAppDir, destRel);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }
  const openSseServices = [
    "browserPool.js",
    "lazyRuntime.js",
    "obscura.js",
    "virtualDisplay.js",
    "emptyFailover.js",
    "antigravity429Guard.js",
    "capacityAdapter.js",
    "cleanBoundaryCompact.js",
  ];
  for (const svc of openSseServices) {
    const src = path.join(appDir, "open-sse", "services", svc);
    const dest = path.join(cliAppDir, "open-sse", "services", svc);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }
  syncTransitiveRelativeImports(appDir, cliAppDir);
  assertRelativeImportsResolve(cliAppDir, { appDir });
  const bundledRustTarget = path.join(cliAppDir, "rust", "agent-board-hook", "target");
  if (fs.existsSync(bundledRustTarget)) {
    fs.rmSync(bundledRustTarget, { recursive: true, force: true });
  }
  console.log("✅ Copied IPC & worker runtime files\n");

  // Step 8: Build MITM server (config driven - see app/cli/scripts/buildMitm.js)
  console.log("8️⃣  Building MITM server...");
  try {
    execSync("node scripts/buildMitm.js", { stdio: "inherit", cwd: cliDir });
    console.log("✅ MITM server build completed\n");
  } catch (error) {
    console.error("❌ MITM build failed");
    process.exit(1);
  }

  console.log("✨ CLI package build completed!");
  console.log(`📁 Output: ${cliAppDir}`);

  try {
    const { execSync: exec } = require("child_process");
    const size = exec(`du -sh "${cliAppDir}"`, { encoding: "utf8" }).trim();
    console.log(`📊 Package size: ${size.split("\t")[0]}`);
  } catch (e) {
    // Silent fail on size check
  }
}

function extractRelativeImports(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const specs = new Set();
  const patterns = [
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(content)) !== null) {
      specs.add(match[1]);
    }
  }
  return Array.from(specs);
}

function resolveImportOnDisk(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.json`,
    path.join(base, "index.js"),
    path.join(base, "index.mjs"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {}
  }
  return null;
}

function collectJsFiles(rootDir, seedDirs) {
  const files = [];
  const stack = seedDirs.map((rel) => path.join(rootDir, rel));
  const customServer = path.join(rootDir, "custom-server.js");
  if (fs.existsSync(customServer)) files.push(customServer);
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!fs.existsSync(cur)) continue;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (shouldExclude(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && /\.(js|mjs|cjs)$/.test(entry.name)) {
        files.push(full);
      }
    }
  }
  return files;
}

function syncTransitiveRelativeImports(appDir, cliAppDir, seedDirs = ["open-sse", "src/lib", "src/shared", "src/mitm"]) {
  const queue = collectJsFiles(cliAppDir, seedDirs);
  const visited = new Set(queue);
  const resolvedAppDir = path.resolve(appDir);

  while (queue.length > 0) {
    const destFile = queue.pop();
    const relFromBundle = path.relative(cliAppDir, destFile);
    const srcFile = path.join(resolvedAppDir, relFromBundle);
    if (!fs.existsSync(srcFile)) continue;

    for (const spec of extractRelativeImports(srcFile)) {
      const resolvedSrc = resolveImportOnDisk(srcFile, spec);
      if (!resolvedSrc) continue;
      const relTarget = path.relative(resolvedAppDir, resolvedSrc);
      if (relTarget.startsWith("..") || path.isAbsolute(relTarget)) continue;
      const targetDest = path.join(cliAppDir, relTarget);
      if (!fs.existsSync(targetDest)) {
        fs.mkdirSync(path.dirname(targetDest), { recursive: true });
        fs.copyFileSync(resolvedSrc, targetDest);
      }
      if (!visited.has(targetDest) && /\.(js|mjs|cjs)$/.test(targetDest)) {
        visited.add(targetDest);
        queue.push(targetDest);
      }
    }
  }
}

function assertRelativeImportsResolve(cliAppDir, { appDir = null, seedDirs = ["open-sse", "src/lib", "src/shared", "src/mitm"] } = {}) {
  const files = collectJsFiles(cliAppDir, seedDirs);
  const missing = [];
  for (const destFile of files) {
    const relFromBundle = path.relative(cliAppDir, destFile);
    const srcFile = appDir ? path.join(appDir, relFromBundle) : null;
    for (const spec of extractRelativeImports(destFile)) {
      if (resolveImportOnDisk(destFile, spec)) continue;
      if (srcFile && fs.existsSync(srcFile) && !resolveImportOnDisk(srcFile, spec)) continue;
      missing.push(`${relFromBundle} -> ${spec}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Unresolved relative imports in CLI bundle:\n${missing.join("\n")}`);
  }
}

module.exports = {
  assertDeepSeekPowFiles,
  assertRelativeImportsResolve,
  assertRequiredApiArtifacts,
  copyDeepSeekPowFiles,
  copyStandaloneBuild,
  ensureModuleInBundle,
  mergeServerArtifacts,
  syncTransitiveRelativeImports,
};

if (require.main === module) {
  buildCliPackage();
}
