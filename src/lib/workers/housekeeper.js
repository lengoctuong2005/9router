import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const SNAPSHOT_MAX_KEEP = 5;
const CAS_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const LOG_ROTATE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MIN_FREE_RAM_PCT = 15;
const SAFE_TEMP_CHILD_RE = /(?:9router|vitest|cargo|rustc|headroom)/i;

function readMemInfoLinux(meminfoText = null) {
  let raw = meminfoText;
  if (raw === null && process.platform === "linux") {
    try {
      raw = fs.readFileSync("/proc/meminfo", "utf8");
    } catch {
      raw = null;
    }
  }
  if (typeof raw !== "string" || !raw) return null;
  const totalMatch = raw.match(/^MemTotal:\s+(\d+)\s+kB$/m);
  const availMatch = raw.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
  if (!totalMatch) return null;
  const totalBytes = Number(totalMatch[1]) * 1024;
  const availableBytes = availMatch ? Number(availMatch[1]) * 1024 : os.freemem();
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  return { totalBytes, availableBytes: Math.max(0, availableBytes) };
}

function readLoadAvg(loadavgText = null) {
  if (typeof loadavgText === "string" && loadavgText.trim()) {
    const val = Number.parseFloat(loadavgText.trim().split(/\s+/)[0]);
    if (Number.isFinite(val)) return val;
  }
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync("/proc/loadavg", "utf8").trim();
      const val = Number.parseFloat(raw.split(/\s+/)[0]);
      if (Number.isFinite(val)) return val;
    } catch {}
  }
  return os.loadavg()[0] || 0;
}

export function getHostResourceMetrics(overrides = {}) {
  const mem = readMemInfoLinux(overrides.meminfoText ?? null) || {
    totalBytes: os.totalmem(),
    availableBytes: os.freemem(),
  };
  const totalBytes = Number.isFinite(overrides.totalBytes) ? overrides.totalBytes : mem.totalBytes;
  const availableBytes = Number.isFinite(overrides.availableBytes) ? overrides.availableBytes : mem.availableBytes;
  const freeRamPct = totalBytes > 0 ? Math.round((availableBytes / totalBytes) * 1000) / 10 : 100;
  const cpuCount = Math.max(1, Number.isFinite(overrides.cpuCount) ? overrides.cpuCount : os.cpus().length || 1);
  const load1m = Number.isFinite(overrides.load1m) ? overrides.load1m : readLoadAvg(overrides.loadavgText ?? null);
  return { totalBytes, availableBytes, freeRamPct, cpuCount, load1m };
}

export function computeResourceBudget(options = {}) {
  const metrics = options.metrics || getHostResourceMetrics(options);
  const minFreeRamPct = Number.isFinite(options.minFreeRamPct) ? options.minFreeRamPct : DEFAULT_MIN_FREE_RAM_PCT;
  const minFreeRamBytes = Number.isFinite(options.minFreeRamBytes) ? options.minFreeRamBytes : 512 * 1024 * 1024;
  const loadRatio = metrics.load1m / metrics.cpuCount;
  const lowRam = metrics.freeRamPct < minFreeRamPct || metrics.availableBytes < minFreeRamBytes;

  let maxWorkers = Math.max(1, Math.min(4, Math.floor(metrics.cpuCount / 2) || 1));
  if (metrics.freeRamPct < 25 || loadRatio > 0.85) {
    maxWorkers = Math.min(maxWorkers, 2);
  }
  if (lowRam || loadRatio > 1.25) {
    maxWorkers = 1;
  }

  const cargoBuildJobs = Math.max(1, Math.min(maxWorkers, Math.floor(metrics.availableBytes / (1024 * 1024 * 1024)) || 1));
  const maxOldSpaceMb = Math.max(1024, Math.min(4096, Math.floor((metrics.availableBytes / (1024 * 1024)) * 0.5)));

  return {
    allowed: !lowRam,
    reason: lowRam ? `low_available_ram_${metrics.freeRamPct}pct` : "ok",
    metrics,
    cargoBuildJobs,
    vitestMaxWorkers: maxWorkers,
    nodeOptions: `--max-old-space-size=${maxOldSpaceMb}`,
    env: {
      CARGO_BUILD_JOBS: String(cargoBuildJobs),
      VITEST_MAX_WORKERS: String(maxWorkers),
      NODE_OPTIONS: `--max-old-space-size=${maxOldSpaceMb}`,
    },
  };
}

export function killProcessGroup(pid, signal = "SIGTERM") {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {}
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function pruneReleaseSnapshots(snapshotRoot, options = {}) {
  const keepCount = Number.isFinite(options.keepCount) ? Math.max(1, options.keepCount) : SNAPSHOT_MAX_KEEP;
  if (!snapshotRoot) return { removed: [], kept: 0 };
  const resolved = path.resolve(snapshotRoot);
  const tmpRoot = path.resolve(options.tmpRoot || os.tmpdir());
  if (resolved === tmpRoot || resolved.startsWith(tmpRoot + path.sep)) {
    return { removed: [], kept: 0, skippedReason: "tmp_root_ignored" };
  }
  if (!fs.existsSync(resolved)) return { removed: [], kept: 0 };
  const entries = [];
  for (const d of fs.readdirSync(resolved, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const fullPath = path.join(resolved, d.name);
    try {
      const st = fs.lstatSync(fullPath);
      if (st.isSymbolicLink()) continue;
      entries.push({ fullPath, mtimeMs: st.mtimeMs });
    } catch {}
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const removed = [];
  for (const item of entries.slice(keepCount)) {
    try {
      fs.rmSync(item.fullPath, { recursive: true, force: true });
      removed.push(item.fullPath);
    } catch {}
  }
  return { removed, kept: Math.min(entries.length, keepCount) };
}

function collectReferencedCasShas(shadowRoot) {
  const referenced = new Set();
  for (const d of fs.readdirSync(shadowRoot, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name === "objects" || d.name === "journals") continue;
    const dateDir = path.join(shadowRoot, d.name);
    for (const entry of fs.readdirSync(dateDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(dateDir, entry.name, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        for (const f of manifest.files || []) {
          if (f?.sha256) referenced.add(String(f.sha256).toLowerCase());
          if (f?.afterSha256) referenced.add(String(f.afterSha256).toLowerCase());
        }
        for (const f of manifest.createdFiles || []) {
          if (f?.afterSha256) referenced.add(String(f.afterSha256).toLowerCase());
        }
      } catch {}
    }
  }
  return referenced;
}

export function pruneUnreferencedCasBlobs(shadowRoot, options = {}) {
  if (!shadowRoot || !fs.existsSync(shadowRoot)) return { removed: [] };
  const objectsDir = path.join(shadowRoot, "objects");
  if (!fs.existsSync(objectsDir)) return { removed: [] };
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : CAS_MAX_AGE_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const referenced = collectReferencedCasShas(shadowRoot);
  const removed = [];
  for (const entry of fs.readdirSync(objectsDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const m = entry.name.match(/^([0-9a-f]{64})\.blob$/);
    if (!m) continue;
    if (referenced.has(m[1])) continue;
    const blobPath = path.join(objectsDir, entry.name);
    try {
      const st = fs.lstatSync(blobPath);
      if (now - st.mtimeMs < maxAgeMs) continue;
      fs.unlinkSync(blobPath);
      removed.push(blobPath);
    } catch {}
  }
  return { removed };
}

export function rotateOversizedLogs(dataDir, options = {}) {
  if (!dataDir || !fs.existsSync(dataDir)) return { rotated: [] };
  const maxBytes = Number.isFinite(options.maxBytes) ? Math.max(1024, options.maxBytes) : LOG_ROTATE_BYTES;
  const dirs = [dataDir, path.join(dataDir, "logs")];
  const rotated = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!/\.(?:log|jsonl|txt)$/i.test(entry.name)) continue;
      const filePath = path.join(dir, entry.name);
      try {
        const st = fs.lstatSync(filePath);
        if (st.size <= maxBytes) continue;
        const backupPath = `${filePath}.1`;
        if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
        fs.copyFileSync(filePath, backupPath);
        fs.chmodSync(backupPath, 0o600);
        fs.truncateSync(filePath, 0);
        rotated.push(filePath);
      } catch {}
    }
  }
  return { rotated };
}

export function pruneRepoWorktrees(repoRoot) {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, ".git"))) return { pruned: false };
  try {
    execFileSync("git", ["-c", "gc.auto=0", "worktree", "prune"], {
      cwd: repoRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { pruned: true };
  } catch {
    return { pruned: false };
  }
}

function readProcCmdLine(pid) {
  if (process.platform !== "linux") return "";
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    return "";
  }
}

export function reapStaleAgentProcessGroups(agents = [], options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const graceMs = Number.isFinite(options.graceMs) ? Math.max(0, options.graceMs) : 5 * 60 * 1000;
  const killFn = typeof options.killFn === "function" ? options.killFn : killProcessGroup;
  const reaped = [];
  for (const agent of agents) {
    if (!agent || !Number.isInteger(agent.pid) || agent.pid <= 1 || agent.pid === process.pid) continue;
    const status = String(agent.status || "").toLowerCase();
    if (status !== "done" && status !== "completed" && status !== "orphaned") continue;
    const finishedAt = Number(agent.orphaned_at || agent.last_heartbeat || 0);
    if (!finishedAt || now - finishedAt < graceMs) continue;
    const cmdLine = String(agent.cmdLine || readProcCmdLine(agent.pid) || "").trim();
    if (!cmdLine || !SAFE_TEMP_CHILD_RE.test(cmdLine)) continue;
    if (killFn(agent.pid, "SIGKILL")) {
      reaped.push(agent.pid);
    }
  }
  return { reaped };
}

export function runHousekeepingPass(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(homeDir, ".9router");
  const snapshotRoot = options.snapshotRoot || path.join(homeDir, ".local", "share", "9router", "release-snapshots");
  const shadowRoot = options.shadowRoot || path.join(dataDir, "shadow-backup");
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  const snapshots = pruneReleaseSnapshots(snapshotRoot, options);
  const cas = pruneUnreferencedCasBlobs(shadowRoot, { ...options, now });
  const logs = rotateOversizedLogs(dataDir, options);
  const worktrees = options.repoRoot ? pruneRepoWorktrees(options.repoRoot) : { pruned: false };
  const reaped = Array.isArray(options.staleAgents) ? reapStaleAgentProcessGroups(options.staleAgents, { ...options, now }) : { reaped: [] };

  return {
    snapshots,
    cas,
    logs,
    worktrees,
    reaped,
    resources: getHostResourceMetrics(options),
  };
}
