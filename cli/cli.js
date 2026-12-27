#!/usr/bin/env node

const { spawn, exec, execSync, execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const https = require("https");
const net = require("net");
const os = require("os");

// Poll until the server accepts TCP connections on port, or timeout — avoids blind fixed waits.
function waitServerReady(port, { timeoutMs = 15000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryConnect = () => {
      const socket = net.connect({ host: "127.0.0.1", port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => {
        socket.destroy();
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tryConnect, intervalMs);
      });
    };
    tryConnect();
  });
}

// Native spinner - no external dependency
function createSpinner(text) {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  let interval = null;
  let currentText = text;
  return {
    start() {
      if (process.stdout.isTTY) {
        process.stdout.write(`\r${frames[0]} ${currentText}`);
        interval = setInterval(() => {
          process.stdout.write(`\r${frames[i++ % frames.length]} ${currentText}`);
        }, 80);
      }
      return this;
    },
    stop() {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      if (process.stdout.isTTY) {
        process.stdout.write("\r\x1b[K");
      }
    },
    succeed(msg) {
      this.stop();
      console.log(`✅ ${msg}`);
    },
    fail(msg) {
      this.stop();
      console.log(`❌ ${msg}`);
    }
  };
}

const pkg = require("./package.json");
const {
  getPidFilePath,
  writePidRecord,
  readPidRecord,
  removePidRecordIfOwner,
  stopRecordedInstance,
  isPortInUse,
  waitForPortFree,
  waitForPidsExit,
} = require("./src/cli/utils/launcherProcess");
const { ensureSqliteRuntime, buildEnvWithRuntime } = require("./hooks/sqliteRuntime");
const { ensureTrayRuntime } = require("./hooks/trayRuntime");
const args = process.argv.slice(2);

// Subcommands (`9router xai video …`) run against an already-running gateway
// and bypass the launcher flow (no runtime self-heal, no server spawn).
if (args[0] === "xai" && args[1] === "video") {
  const { run } = require("./src/cli/commands/xaiVideo");
  run(args.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

// `9router connect <url>` configures local CLI tools against a remote server, and
// `9router show` prints what they're currently set to — no local server, no
// runtime deps. Usable via `npx 9router …`.
if (args[0] === "connect" || args[0] === "show") {
  const { run } = require(args[0] === "show" ? "./src/cli/commands/show" : "./src/cli/commands/connect");
  run(args.slice(1))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

if (args[0] === "doctor") {
  const { run } = require("./src/cli/commands/doctor");
  run(args.slice(1))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

if (args[0] === "chaos") {
  const { run } = require("./src/cli/commands/chaos");
  run(args.slice(1))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

if (args[0] === "upgrade") {
  runUpgradeCommand(args.slice(1))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

async function runUpgradeCommand(subArgs = []) {
  const { pathToFileURL } = require("url");
  const opts = {
    snapshot: false,
    verify: false,
    rollback: null,
    confirm: false,
    json: false,
    to: null,
    dataDir: null,
    port: 20128,
    version: null,
  };

  for (let i = 0; i < subArgs.length; i++) {
    const a = subArgs[i];
    if (a === "--snapshot") opts.snapshot = true;
    else if (a === "--verify") opts.verify = true;
    else if (a === "--confirm") opts.confirm = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--rollback") {
      if (i + 1 >= subArgs.length) throw new Error("Option --rollback requires a snapshot directory");
      opts.rollback = subArgs[++i];
    } else if (a.startsWith("--rollback=")) {
      opts.rollback = a.slice("--rollback=".length);
    } else if (a === "--to") {
      if (i + 1 >= subArgs.length) throw new Error("Option --to requires a directory");
      opts.to = subArgs[++i];
    } else if (a === "--data-dir") {
      if (i + 1 >= subArgs.length) throw new Error("Option --data-dir requires a value");
      opts.dataDir = subArgs[++i];
    } else if (a === "--port" || a === "-p") {
      if (i + 1 >= subArgs.length) throw new Error(`Option ${a} requires a value`);
      opts.port = parseInt(subArgs[++i], 10) || 20128;
    } else if (a === "--version") {
      if (i + 1 >= subArgs.length) throw new Error("Option --version requires a value");
      opts.version = subArgs[++i];
    } else if (a === "-h" || a === "--help") {
      console.log("Usage: 9router upgrade [--snapshot] [--verify] [--rollback <snapshotDir>] [--confirm] [--to <restoreDir>] [--data-dir <dir>] [--port <port>] [--json]");
      return 0;
    } else {
      throw new Error(`Unknown upgrade option: ${a}`);
    }
  }

  if (!opts.snapshot && !opts.verify && !opts.rollback) {
    opts.verify = true;
  }

  const scriptsDir = fs.existsSync(path.join(__dirname, "..", "scripts", "release-snapshot.mjs"))
    ? path.join(__dirname, "..", "scripts")
    : path.join(__dirname, "app", "scripts");
  const snapshotMod = await import(pathToFileURL(path.join(scriptsDir, "release-snapshot.mjs")).href);
  const canaryMod = await import(pathToFileURL(path.join(scriptsDir, "canary-health-guard.mjs")).href);
  const { runDoctor } = require("./src/cli/commands/doctor");

  const dataDir = opts.dataDir || getAppDataDir();
  const report = { ok: true };

  if (opts.snapshot) {
    const snap = await snapshotMod.createReleaseSnapshot({
      dataDir,
      version: opts.version || undefined,
      cliDir: __dirname,
    });
    report.snapshot = {
      version: snap.manifest.version,
      bundleDir: snap.manifest.bundleDir,
      entries: snap.manifest.entries.length,
      manifestDigest: snap.manifestDigest,
    };
  }

  if (opts.verify) {
    const doctor = await runDoctor({ dataDir, port: opts.port, probeNetwork: false });
    const snapshotVerify = report.snapshot
      ? await snapshotMod.verifyReleaseSnapshot(report.snapshot.bundleDir)
      : null;
    const canary = await canaryMod.runCanaryWatch({
      healthUrl: `http://127.0.0.1:${opts.port}/api/health?telemetry=1`,
      thresholds: { sampleCount: 2, sampleIntervalMs: 300 },
      dryRun: true,
    });
    report.verify = {
      doctorOk: doctor.ok,
      doctorSummary: doctor.summary,
      snapshotVerify,
      canaryOk: canary.ok,
      canaryReasons: canary.reasons,
    };
    const canaryReachable = Array.isArray(canary.samples) && canary.samples.some((s) => s && s.ok);
    if (!doctor.ok || (snapshotVerify && !snapshotVerify.ok) || (canaryReachable && !canary.ok)) {
      report.ok = false;
    }
  }

  if (opts.rollback) {
    const verification = await snapshotMod.verifyReleaseSnapshot(opts.rollback);
    const restoreTarget = opts.to || path.join(os.tmpdir(), `9router-rollback-${Date.now()}`);
    if (!opts.confirm) {
      report.rollback = {
        dryRun: true,
        snapshotDir: path.resolve(opts.rollback),
        restoreTarget,
        verification,
      };
    } else {
      const restored = await snapshotMod.restoreReleaseSnapshot(opts.rollback, restoreTarget);
      report.rollback = {
        dryRun: false,
        snapshotDir: path.resolve(opts.rollback),
        restoreTarget: restored.restoreRoot,
        restoredCount: restored.restoredCount,
        verification,
      };
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (report.snapshot) {
      console.log(`Snapshot created: ${report.snapshot.bundleDir} (${report.snapshot.entries} entries)`);
    }
    if (report.verify) {
      console.log(`Doctor: ${report.verify.doctorOk ? "PASS" : "FAIL"} (${report.verify.doctorSummary.pass} pass, ${report.verify.doctorSummary.warn} warn, ${report.verify.doctorSummary.fail} fail)`);
      console.log(`Canary: ${report.verify.canaryOk ? "HEALTHY" : `DEGRADED (${report.verify.canaryReasons.join(", ")})`}`);
    }
    if (report.rollback) {
      if (report.rollback.dryRun) {
        console.log(`Rollback dry-run verified (${report.rollback.snapshotDir} -> ${report.rollback.restoreTarget}). Pass --confirm to apply.`);
      } else {
        console.log(`Rollback restored ${report.rollback.restoredCount} entries to ${report.rollback.restoreTarget}`);
      }
    }
  }

  return report.ok ? 0 : 1;
}

if (args[0] === "sleep-compute") {
  const { run } = require("./src/cli/commands/sleepCompute");
  run(args.slice(1))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

// Self-heal SQLite runtime deps (sql.js + better-sqlite3) into ~/.9router/runtime
// so the server can resolve them via NODE_PATH. Best-effort — sql.js is required,
// better-sqlite3 is optional. Logs to stderr only on failure.
try { ensureSqliteRuntime({ silent: true }); } catch {}

// Self-heal tray runtime (systray for macOS/Linux only). Windows skipped.
try { ensureTrayRuntime({ silent: true }); } catch {}

// Configuration constants
const APP_NAME = pkg.name; // Use from package.json
const INSTALL_CMD_LATEST = `npm i -g ${APP_NAME}@latest --prefer-online`;

const DEFAULT_PORT = 20128;
const DEFAULT_HOST = "0.0.0.0";

// First non-internal IPv4 — the address remote peers actually reach when bound to 0.0.0.0.
function getLanIp() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === "IPv4" && !i.internal) return i.address;
    }
  }
  return null;
}

// Local URL stays "localhost"; warn separately when bound to all interfaces (network-exposed).
function getDisplayHost() {
  return host === DEFAULT_HOST ? "localhost" : host;
}
const MAX_PORT_ATTEMPTS = 10;
// Upper bounds for waiting on killed processes / a released port. Both waits
// return as soon as the condition holds, so the common case costs nothing.
const PROCESS_EXIT_WAIT_MS = 1000;
const PORT_RELEASE_WAIT_MS = 3000;
// Identifiers for killAllAppProcesses - only kill 9router specifically
const PROCESS_IDENTIFIERS = [
  '9router'  // Only package name - avoid killing other apps
];

// Parse arguments
let port = DEFAULT_PORT;
let host = DEFAULT_HOST;
let noBrowser = false;
let skipUpdate = false;
let showLog = false;
let trayMode = false;
let threeProc = process.env.NINEROUTER_TOPOLOGY === "3proc";

function isValidHost(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 253) return false;
  if (/[\s"'`$&|;<>()\\]/.test(value)) return false;
  const ipv4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  if (ipv4.test(value)) return true;
  const unbracketed = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  if (net.isIPv6(unbracketed)) return true;
  const rfc1123 = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  return rfc1123.test(value);
}

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port" || args[i] === "-p") {
    port = parseInt(args[i + 1], 10) || DEFAULT_PORT;
    i++;
  } else if (args[i] === "--host" || args[i] === "-H") {
    const nextHost = args[i + 1];
    if (!nextHost || !isValidHost(nextHost)) {
      console.error(`❌ Invalid host: ${nextHost || "(missing)"}`);
      process.exit(1);
    }
    host = nextHost;
    i++;
  } else if (args[i] === "--no-browser" || args[i] === "-n") {
    noBrowser = true;
  } else if (args[i] === "--log" || args[i] === "-l") {
    showLog = true;
  } else if (args[i] === "--skip-update") {
    skipUpdate = true;
  } else if (args[i] === "--3proc") {
    threeProc = true;
    process.env.NINEROUTER_TOPOLOGY = "3proc";
  } else if (args[i] === "--tray" || args[i] === "-t") {
    trayMode = true;
    process.env.TRAY_MODE = "1";
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log(`
Usage: ${APP_NAME} [options]

Options:
  -p, --port <port>   Port to run the server (default: ${DEFAULT_PORT})
  -H, --host <host>   Host to bind (default: ${DEFAULT_HOST})
  -n, --no-browser    Don't open browser automatically
  -l, --log           Show server logs (default: hidden)
  -t, --tray          Run in system tray mode (background)
  --3proc             Run isolated 3-process topology (9r-data, 9r-control, 9r-workers)
  --skip-update       Skip auto-update check
  -h, --help          Show this help message
  -v, --version       Show version

Commands:
  doctor [--fix] [--json]
                      Run preflight diagnostics and optional safe repairs
  sleep-compute [--trace-file <path>] [--draft-dir <path>] [--no-regression] [--json]
                      Mine failure-to-pass trajectories and run offline regression checks
  connect <server-url> Configure Claude Code for a remote 9router server
                      (npx 9router connect http://host:20128 — no install needed)
  show [tool…]        Show each CLI tool's current 9router config and models
                      (e.g. 9router show claude)
  xai video --prompt "..." --output video.mp4
                      Generate a Grok Imagine video via the running gateway
                      (see: ${APP_NAME} xai video --help)
`);
    process.exit(0);
  } else if (args[i] === "--version" || args[i] === "-v") {
    console.log(pkg.version);
    process.exit(0);
  }
}

// Auto-relaunch after update: detached process has no TTY → fallback to tray
if (skipUpdate && !trayMode && !process.stdin.isTTY) {
  trayMode = true;
  process.env.TRAY_MODE = "1";
}

// Always use Node.js runtime with absolute path
const RUNTIME = process.execPath;

// Compare semver versions: returns 1 if a > b, -1 if a < b, 0 if equal
function compareVersions(a, b) {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (partsA[i] > partsB[i]) return 1;
    if (partsA[i] < partsB[i]) return -1;
  }
  return 0;
}

// Get app data dir (matches app/src/lib/dataDir.js convention)
function getAppDataDir() {
  if (process.env.DATA_DIR && process.env.DATA_DIR.trim() !== "") {
    return path.resolve(process.env.DATA_DIR);
  }
  return process.platform === "win32"
    ? path.join(process.env.APPDATA || "", "9router")
    : path.join(os.homedir(), ".9router");
}

// Kill PID from file (best-effort, removes file after)
function killByPidFile(pidFile) {
  try {
    if (!fs.existsSync(pidFile)) return;
    const pid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    if (!pid) return;
    try {
      if (process.platform === "win32") {
        execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 3000 });
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch { }
    try { fs.unlinkSync(pidFile); } catch { }
  } catch { }
}

// Kill tunnel processes (cloudflared/tailscale) by their PID files
function killTunnelByPidFile() {
  const tunnelDir = path.join(getAppDataDir(), "tunnel");
  killByPidFile(path.join(tunnelDir, "cloudflared.pid"));
  killByPidFile(path.join(tunnelDir, "tailscale.pid"));
}

// Kill cloudflared whose --url targets this app's port (covers stale PID file case).
// Runs the process scan asynchronously so it never blocks launcher startup.
function killCloudflaredByAppPort(appPort) {
  if (!appPort) return;
  const portMatchers = [`localhost:${appPort}`, `127.0.0.1:${appPort}`];
  const isWin = process.platform === "win32";
  const scanCmd = isWin
    ? `powershell -NonInteractive -WindowStyle Hidden -Command "Get-WmiObject Win32_Process -Filter 'Name=\\"cloudflared.exe\\"' | Select-Object ProcessId,CommandLine | ConvertTo-Csv -NoTypeInformation"`
    : "ps -eo pid,command 2>/dev/null";
  exec(scanCmd, { encoding: "utf8", windowsHide: true, timeout: 5000 }, (err, output) => {
    if (err || !output) return;
    const pids = [];
    const lines = isWin ? output.split("\n").slice(1) : output.split("\n");
    lines.forEach(line => {
      if (!portMatchers.some(m => line.includes(m))) return;
      if (isWin) {
        const match = line.match(/^"(\d+)"/);
        if (match) pids.push(Number(match[1]));
      } else if (line.includes("cloudflared")) {
        const pid = Number(line.trim().split(/\s+/)[0]);
        if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
      }
    });
    pids.forEach(pid => {
      try {
        if (isWin) execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 3000 });
        else process.kill(pid, "SIGKILL");
      } catch { }
    });
  });
}

// Kill all 9router processes (full machine-wide scan — slow on Windows, so the
// launcher only uses it as a fallback; see stopPreviousInstance).
function killAllAppProcesses() {
  return new Promise((resolve) => {
    try {
      const platform = process.platform;
      let pids = [];

      if (platform === "win32") {
        // Windows: use WMI to get full CommandLine (tasklist /V doesn't include it)
        try {
          const psCmd = `powershell -NonInteractive -WindowStyle Hidden -Command "Get-WmiObject Win32_Process -Filter 'Name=\\"node.exe\\"' | Select-Object ProcessId,CommandLine | ConvertTo-Csv -NoTypeInformation"`;
          const output = execSync(psCmd, {
            encoding: "utf8",
            windowsHide: true,
            timeout: 5000
          });
          const lines = output.split("\n").slice(1).filter(l => l.trim());
          lines.forEach(line => {
            // Whitelist: real node process running 9router/cli.js, or next-server.
            // Avoids killing editors/grep/strace/cursor that just have "9router" in cmdline.
            const cmd = line.toLowerCase();
            const isAppProcess =
              (cmd.includes("node") && cmd.includes("9router") && (cmd.includes("cli.js") || cmd.includes("\\9router") || cmd.includes("/9router")))
              || cmd.includes("next-server");
            if (isAppProcess) {
              const match = line.match(/^"(\d+)"/);
              if (match && match[1] && match[1] !== process.pid.toString()) {
                pids.push(match[1]);
              }
            }
          });
        } catch (e) {
          // No processes found or error - continue
        }
      } else {
        // macOS/Linux: use ps to find all matching processes
        try {
          const output = execSync('ps aux 2>/dev/null', {
            encoding: 'utf8',
            timeout: 5000
          });
          const lines = output.split('\n');

          lines.forEach(line => {
            // Whitelist: real node process running 9router/cli.js, or next-server.
            // Avoids killing grep/strace/editors/cursor that incidentally match "9router".
            const cmd = line.toLowerCase();
            const isAppProcess =
              (cmd.includes("node") && cmd.includes("9router") && (cmd.includes("cli.js") || cmd.includes("/9router")))
              || cmd.includes("next-server");
            if (isAppProcess) {
              const parts = line.trim().split(/\s+/);
              const pid = parts[1];
              if (pid && !isNaN(pid) && pid !== process.pid.toString()) {
                pids.push(pid);
              }
            }
          });
        } catch (e) {
          // No processes found or error - continue
        }
      }

      // Kill all found processes
      if (pids.length > 0) {
        pids.forEach(pid => {
          try {
            if (platform === "win32") {
              execSync(`taskkill /F /PID ${pid} 2>nul`, { stdio: 'ignore', shell: true, windowsHide: true, timeout: 3000 });
            } else {
              execSync(`kill -9 ${pid} 2>/dev/null`, { stdio: 'ignore', timeout: 3000 });
            }
          } catch (err) {
            // Process already dead or can't kill - continue
          }
        });

        // Wait for processes to terminate — returns as soon as they are gone.
        waitForPidsExit(pids.map(Number), { timeoutMs: PROCESS_EXIT_WAIT_MS }).then(() => resolve());
      } else {
        resolve();
      }
    } catch (err) {
      // Silent fail - continue anyway
      resolve();
    }
  });
}

// Sleep helper using SharedArrayBuffer wait (sync, no busy-loop)
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

// Wait until process dies or timeout reached
function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return true; }
    sleepSync(100);
  }
  return false;
}

// Kill MIT server by PID file (runs privileged, needs special handling)
// Sends SIGTERM first so MIT can clean up host entries before dying.
function killProxyByPidFile() {
  try {
    const pidFile = path.join(getAppDataDir(), "mitm", ".mitm.pid");
    if (!fs.existsSync(pidFile)) return;
    const pid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    if (!pid) return;

    if (process.platform === "win32") {
      // Graceful first (lets server cleanup hosts), then force
      try { execSync(`taskkill /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 2000 }); } catch { }
      if (!waitForExit(pid, 1500)) {
        try { execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 3000 }); } catch { }
      }
      // Last-resort: PowerShell Stop-Process (sometimes succeeds where taskkill fails on admin processes)
      if (!waitForExit(pid, 500)) {
        try { execSync(`powershell -NonInteractive -WindowStyle Hidden -Command "Stop-Process -Id ${pid} -Force"`, { stdio: "ignore", windowsHide: true, timeout: 3000 }); } catch { }
      }
    } else {
      // SIGTERM via cached sudo token first
      try { execSync(`sudo -n kill -TERM ${pid} 2>/dev/null`, { stdio: "ignore", timeout: 2000 }); }
      catch { try { process.kill(pid, "SIGTERM"); } catch { } }
      if (!waitForExit(pid, 1500)) {
        try { execSync(`sudo -n kill -9 ${pid} 2>/dev/null`, { stdio: "ignore", timeout: 2000 }); }
        catch { try { process.kill(pid, "SIGKILL"); } catch { } }
      }
    }
    try { fs.unlinkSync(pidFile); } catch { }
  } catch { }
}

// Kill any process on specific port
function killProcessOnPort(port) {
  return new Promise((resolve) => {
    try {
      const platform = process.platform;
      let pid;

      if (platform === "win32") {
        try {
          const output = execFileSync("netstat", ["-ano"], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 5000,
          });
          const portSuffix = `:${port}`;
          for (const rawLine of output.split(/\r?\n/)) {
            const parts = rawLine.trim().split(/\s+/);
            if (parts.length < 5) continue;
            const localAddr = parts[1] || "";
            const state = parts[3] || "";
            const candidatePid = parts[4] || "";
            if (localAddr.endsWith(portSuffix) && state === "LISTENING" && /^\d+$/.test(candidatePid)) {
              pid = candidatePid;
              execFileSync("taskkill", ["/F", "/PID", pid], {
                stdio: "ignore",
                windowsHide: true,
                timeout: 3000,
              });
              break;
            }
          }
        } catch (e) {
          // Port is free or error
        }
      } else {
        // macOS/Linux
        try {
          const pidOutput = execSync(`lsof -ti:${port}`, {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'ignore']
          }).trim();
          if (pidOutput) {
            pid = pidOutput.split('\n')[0];
            execSync(`kill -9 ${pid} 2>/dev/null`, { stdio: 'ignore', timeout: 3000 });
          }
        } catch (e) {
          // Port is free or error
        }
      }

      // Wait for the port only when something was killed; return once it is free.
      if (pid) waitForPortFree(port, { timeoutMs: PORT_RELEASE_WAIT_MS }).then(() => resolve());
      else resolve();
    } catch (err) {
      // Silent fail - continue anyway
      resolve();
    }
  });
}


// Detect if running in restricted environment (Codespaces, Docker)
function isRestrictedEnvironment() {
  // Check for Codespaces
  if (process.env.CODESPACES === "true" || process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN) {
    return "GitHub Codespaces";
  }

  // Check for Docker
  if (fs.existsSync("/.dockerenv") || (fs.existsSync("/proc/1/cgroup") && fs.readFileSync("/proc/1/cgroup", "utf8").includes("docker"))) {
    return "Docker";
  }

  return null;
}

// Check if new version available, return latest version or null
function checkForUpdate() {
  return new Promise((resolve) => {
    if (skipUpdate) {
      resolve(null);
      return;
    }

    // Silent: runs in parallel with server startup, whose spinner owns the line.
    let resolved = false;

    const safetyTimeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve(null);
      }
    }, 8000);

    const done = (version) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(safetyTimeout);
      resolve(version);
    };

    const req = https.get(`https://registry.npmjs.org/${pkg.name}/latest`, { timeout: 3000 }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          const latest = JSON.parse(data);
          if (latest.version && compareVersions(latest.version, pkg.version) > 0) {
            done(latest.version);
          } else {
            done(null);
          }
        } catch (e) {
          done(null);
        }
      });
    });

    req.on("error", () => done(null));
    req.on("timeout", () => { req.destroy(); done(null); });
  });
}

// Open browser
function openBrowser(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    console.log(`Open browser manually: ${url}`);
    return;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    console.log(`Open browser manually: ${url}`);
    return;
  }
  const safeUrl = parsed.toString();
  const platform = process.platform;
  const [bin, cmdArgs] =
    platform === "darwin"
      ? ["open", [safeUrl]]
      : platform === "win32"
        ? ["cmd.exe", ["/c", "start", "", safeUrl]]
        : ["xdg-open", [safeUrl]];

  const child = spawn(bin, cmdArgs, {
    stdio: "ignore",
    detached: true,
    shell: false,
    windowsHide: true,
  });
  child.on("error", () => {
    console.log(`Open browser manually: ${safeUrl}`);
  });
  child.unref();
}

// Find standalone server (bundled in bin/app for published package).
// Prefer custom-server.js (injects real socket IP) when present.
const standaloneDir = path.join(__dirname, "app");
const customServerPath = path.join(standaloneDir, "custom-server.js");
const serverPath = fs.existsSync(customServerPath)
  ? customServerPath
  : path.join(standaloneDir, "server.js");

if (!fs.existsSync(serverPath)) {
  console.error("Error: Standalone build not found.");
  console.error("Please run 'npm run build:cli' first.");
  process.exit(1);
}

const launcherPidFile = getPidFilePath(getAppDataDir());

// Stop the previous launcher by its PID record (fast path). The machine-wide
// process scan (~0.5s per PowerShell call on Windows) runs only when the port is
// still occupied afterwards, e.g. by a launcher from a version without a record.
async function stopPreviousInstance(appPort) {
  // MITM + tunnel run on separate ports/processes — killing them doesn't free the
  // app port, so keep them off the critical path.
  // Server-side MITM manager has stale-lock recovery and starts deferred (~3s).
  setImmediate(() => {
    try { killProxyByPidFile(); } catch {}
    try { killTunnelByPidFile(); } catch {}
    try { killCloudflaredByAppPort(appPort); } catch {}
  });

  const killed = stopRecordedInstance(readPidRecord(launcherPidFile));
  try { fs.unlinkSync(launcherPidFile); } catch { }
  if (killed.length > 0) await waitForPidsExit(killed, { timeoutMs: PROCESS_EXIT_WAIT_MS });

  if (!(await isPortInUse(appPort))) return;
  await killAllAppProcesses();
  await killProcessOnPort(appPort);
}

// Show progress immediately; run update check in parallel (not on the critical path).
function enforceExternalBindPreflight() {
  const bindCheckerPath = fs.existsSync(customServerPath)
    ? customServerPath
    : path.join(__dirname, "..", "custom-server.js");
  if (!fs.existsSync(bindCheckerPath)) return;
  try {
    const { assertExternalBindAllowed } = require(bindCheckerPath);
    if (typeof assertExternalBindAllowed === "function") {
      const bindCheck = assertExternalBindAllowed(host, getAppDataDir());
      if (!bindCheck.ok) {
        console.error(`\x1b[31m❌ ${bindCheck.message}\x1b[0m`);
        process.exit(1);
      }
    }
  } catch (err) {
    const normalized = String(host || "127.0.0.1").trim().toLowerCase();
    if (normalized && normalized !== "127.0.0.1" && normalized !== "localhost" && normalized !== "::1") {
      console.error(`\x1b[31m❌ Refusing non-loopback bind (${host}): failed security preflight (${err?.message || err})\x1b[0m`);
      process.exit(1);
    }
  }
}

enforceExternalBindPreflight();
const startupSpinner = createSpinner(`Starting ${APP_NAME} v${pkg.version}...`).start();
const updatePromise = checkForUpdate();
stopPreviousInstance(port).then(() => {
  startupSpinner.stop();
  startServer(updatePromise);
});

// Show interface selection menu
async function showInterfaceMenu(latestVersion) {
  const { selectMenu } = require("./src/cli/utils/input");
  const { clearScreen } = require("./src/cli/utils/display");
  const { getEndpoint } = require("./src/cli/utils/endpoint");

  clearScreen();

  const displayHost = getDisplayHost();

  // Detect tunnel/local mode for server URL display
  let serverUrl;
  try {
    const { endpoint, tunnelEnabled } = await getEndpoint(port);
    serverUrl = tunnelEnabled ? endpoint.replace(/\/v1$/, "") : `http://${displayHost}:${port}`;
  } catch (e) {
    serverUrl = `http://${displayHost}:${port}`;
  }

  const subtitle = `🚀 Server: \x1b[32m${serverUrl}\x1b[0m`;

  const menuItems = [];

  if (latestVersion) {
    menuItems.push({ label: `Update to v${latestVersion} (current: v${pkg.version})`, icon: "⬆" });
  }

  menuItems.push(
    { label: "Web UI (Open in Browser)", icon: "🌐" },
    { label: "Terminal UI (Interactive CLI)", icon: "💻" },
    { label: "Hide to Tray (Background)", icon: "🔔" },
    { label: "Exit", icon: "🚪" }
  );

  const selected = await selectMenu(`Choose Interface (v${pkg.version})`, menuItems, 0, subtitle);

  const offset = latestVersion ? 1 : 0;

  if (latestVersion && selected === 0) return "update";
  if (selected === offset) return "web";
  if (selected === offset + 1) return "terminal";
  if (selected === offset + 2) return "hide";
  return "exit";
}

const MAX_RESTARTS = 2;
const RESTART_RESET_MS = 30000; // Reset counter if alive > 30s

function startServer(updatePromise) {
  enforceExternalBindPreflight();

  const latestVersionPromise = Promise.resolve(updatePromise);
  const displayHost = getDisplayHost();
  const url = `http://${displayHost}:${port}/dashboard`;
  // Surface real network exposure when bound to all interfaces (default 0.0.0.0).
  if (host === DEFAULT_HOST) {
    const lanIp = getLanIp();
    if (lanIp) console.log(`\x1b[33m⚠ Network-exposed: reachable at http://${lanIp}:${port} (bound 0.0.0.0). Use --host 127.0.0.1 for local-only.\x1b[0m`);
  }

  let restartCount = 0;
  let serverStartTime = Date.now();

  const CRASH_LOG_LINES = 50;
  let crashLog = [];

  function spawnServer() {
    serverStartTime = Date.now();
    crashLog = [];
    const hasHeapFlag = /(?:^|\s)--max-old-space-size(?:=|\s|$)/.test(String(process.env.NODE_OPTIONS || ""));
    const runtimeArgs = hasHeapFlag ? [serverPath] : ["--max-old-space-size=6144", serverPath];
    const child = spawn(RUNTIME, runtimeArgs, {
      cwd: standaloneDir,
      stdio: showLog ? "inherit" : ["ignore", "ignore", "pipe"],
      detached: true,
      windowsHide: true,
      env: {
        ...buildEnvWithRuntime(process.env),
        PORT: port.toString(),
        HOSTNAME: host
      }
    });
    if (!showLog && child.stderr) {
      child.stderr.on("data", (data) => {
        const lines = data.toString().split("\n").filter(Boolean);
        crashLog.push(...lines);
        if (crashLog.length > CRASH_LOG_LINES) crashLog = crashLog.slice(-CRASH_LOG_LINES);
      });
    }
    // Lets the next launch stop exactly this instance without a process scan.
    try {
      writePidRecord(launcherPidFile, { cliPid: process.pid, serverPid: child.pid || null, port, exe: path.basename(RUNTIME) });
    } catch { /* non-fatal: next launch falls back to the port check */ }
    return child;
  }

  let server = null;
  let threeProcSupervisor = null;
  let threeProcStartupPromise = null;
  let isShuttingDown = false;
  let isCleaningUp = false;

  if (threeProc) {
    const { pathToFileURL } = require("url");
    const bundledSupervisor = path.join(standaloneDir, "src", "lib", "ipc", "topologySupervisor.js");
    const repoSupervisor = path.join(__dirname, "..", "src", "lib", "ipc", "topologySupervisor.js");
    const supervisorPath = fs.existsSync(bundledSupervisor) ? bundledSupervisor : repoSupervisor;
    threeProcStartupPromise = import(pathToFileURL(supervisorPath).href)
      .then(({ createThreeProcessSupervisor }) =>
        createThreeProcessSupervisor({
          dataDir: getAppDataDir(),
          dataPort: port,
          host,
          cwd: standaloneDir,
          controlEntry: serverPath,
          dataEntry: serverPath,
          stdio: showLog ? "inherit" : "ignore",
          env: buildEnvWithRuntime(process.env),
        })
      )
      .then((supervisor) => {
        if (isShuttingDown || isCleaningUp) {
          return supervisor.stopAll().catch(() => {}).then(() => null);
        }
        threeProcSupervisor = supervisor;
        const st = supervisor.getStatus();
        try {
          writePidRecord(launcherPidFile, {
            cliPid: process.pid,
            serverPid: st.dataPid || null,
            port,
            exe: path.basename(RUNTIME),
          });
        } catch {}
        return supervisor;
      })
      .catch((err) => {
        if (isShuttingDown || isCleaningUp) return null;
        console.error("Failed to start 3-process supervisor:", err?.message || err);
        process.exit(1);
      });
  } else {
    server = spawnServer();
  }
  const bootSpinner = createSpinner("Starting server...");

  function cleanup() {
    if (isCleaningUp) return Promise.resolve();
    isCleaningUp = true;
    bootSpinner.stop();
    removePidRecordIfOwner(launcherPidFile, process.pid);
    let supervisorStop = Promise.resolve();
    try {
      try {
        const { killTray } = require("./src/cli/tray/tray");
        killTray();
      } catch (e) { }
      killProxyByPidFile();
      killTunnelByPidFile();
      if (threeProcSupervisor) {
        supervisorStop = threeProcSupervisor.stopAll().catch(() => {});
      } else if (threeProcStartupPromise) {
        supervisorStop = threeProcStartupPromise
          .then((sup) => (threeProcSupervisor || sup)?.stopAll?.())
          .catch(() => {});
      }
      if (server && server.pid) {
        if (process.platform !== "win32") {
          try { process.kill(-server.pid, "SIGKILL"); } catch {}
        }
        try { process.kill(server.pid, "SIGKILL"); } catch {}
      }
    } catch (e) { }
    return supervisorStop;
  }

  function shutdownAndExit(code = 0) {
    const timer = setTimeout(() => process.exit(code), 1600);
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve(cleanup()).finally(() => {
      clearTimeout(timer);
      process.exit(code);
    });
  }

  // Suppress all errors during shutdown (systray lib throws JSON parse errors)
  process.on("uncaughtException", (err) => {
    if (isShuttingDown) return;
    console.error("Error:", err.message);
  });

  // Handle all exit scenarios
  process.on("SIGINT", () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log("\nExiting...");
    shutdownAndExit(0);
  });
  process.on("SIGTERM", () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    shutdownAndExit(0);
  });
  process.on("SIGHUP", () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    shutdownAndExit(0);
  });

  // Initialize tray icon (runs alongside TUI)
  const initTrayIcon = (callbacks = {}) => {
    try {
      const { initTray } = require("./src/cli/tray/tray");
      initTray({
        port,
        onQuit: () => {
          isShuttingDown = true;
          console.log("\n👋 Shutting down from tray...");
          cleanup();
          setTimeout(() => process.exit(0), 100);
        },
        onOpenDashboard: () => openBrowser(url),
        ...callbacks
      });
    } catch (err) {
      // Tray not available - continue without it
      if (typeof callbacks.onError === "function") callbacks.onError(err);
    }
  };

  function attachServerEvents() {
    server.on("error", (err) => {
      console.error("Failed to start server:", err.message);
      if (!isShuttingDown) tryRestart();
      else { cleanup(); process.exit(1); }
    });

    server.on("close", (code) => {
      if (isShuttingDown || code === 0) {
        process.exit(code || 0);
        return;
      }
      tryRestart(code);
    });
  }

  let mitmDisabledFallbackUsed = false;

  function disableMitmInDb() {
    const dataDir = getAppDataDir();
    const sqlitePath = path.join(dataDir, "db", "data.sqlite");
    if (fs.existsSync(sqlitePath)) {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(sqlitePath);
      try {
        const row = db.prepare("SELECT data FROM settings WHERE id = 1").get();
        if (row && typeof row.data === "string") {
          const parsed = JSON.parse(row.data);
          if (parsed && typeof parsed === "object") {
            parsed.mitmEnabled = false;
            db.prepare("UPDATE settings SET data = ? WHERE id = 1").run(JSON.stringify(parsed));
          }
        }
      } finally {
        db.close();
      }
      return;
    }
    const legacyDbPath = path.join(dataDir, "db.json");
    if (fs.existsSync(legacyDbPath)) {
      const db = JSON.parse(fs.readFileSync(legacyDbPath, "utf-8"));
      if (db.settings) db.settings.mitmEnabled = false;
      fs.writeFileSync(legacyDbPath, JSON.stringify(db, null, 2));
    }
  }

  function tryRestart(code) {
    const aliveMs = Date.now() - serverStartTime;
    if (aliveMs >= RESTART_RESET_MS) {
      restartCount = 0;
      mitmDisabledFallbackUsed = false;
    }

    if (restartCount >= MAX_RESTARTS) {
      if (mitmDisabledFallbackUsed) {
        console.error(`\n❌ Server keeps crashing after disabling MITM. Giving up.`);
        shutdownAndExit(1);
        return;
      }
      mitmDisabledFallbackUsed = true;
      console.error(`\n⚠️  Server crashed ${MAX_RESTARTS} times. Disabling MITM and restarting...`);
      try {
        disableMitmInDb();
      } catch {}
      restartCount = 0;
      server = spawnServer();
      attachServerEvents();
      return;
    }

    restartCount++;
    const delay = Math.min(1000 * restartCount, 10000);
    console.error(`\n⚠️  Server exited (code=${code ?? "unknown"}). Restarting in ${delay / 1000}s... (${restartCount}/${MAX_RESTARTS})`);
    if (crashLog.length) {
      console.error("\n--- Server crash log ---");
      crashLog.forEach(l => console.error(l));
      console.error("--- End crash log ---\n");
    }

    setTimeout(() => {
      server = spawnServer();
      attachServerEvents();
    }, delay);
  }

  if (server) attachServerEvents();

  // Tray-only mode: no TUI, just tray icon
  if (trayMode) {
    // Ignore SIGHUP so macOS terminal close doesn't kill the background tray process
    process.removeAllListeners("SIGHUP");
    process.on("SIGHUP", () => {});

    console.log(`\n🚀 ${pkg.name} v${pkg.version}`);
    console.log(`Server: http://${displayHost}:${port}`);

    bootSpinner.start();
    waitServerReady(port).then(() => {
      bootSpinner.stop();
      // Only claim the tray is running once the tray process actually became
      // ready. Reporting it up front hid every failure (missing
      // libappindicator, EACCES, wrong architecture) behind a success message.
      initTrayIcon({
        onReady: () => {
          console.log("\n💡 Router is now running in system tray. Close this terminal if you want.");
          console.log("   Right-click tray icon to open dashboard or quit.\n");
        },
        onError: (err) => {
          console.log("\n⚠️  No tray icon — the server keeps running.");
          if (err?.message) console.log(`   ${err.message.split("\n").join("\n   ")}`);
          console.log(`   Dashboard: http://${displayHost}:${port}\n`);
        }
      });
    });

    return;
  }

  // Wait for server to be ready, then show interface menu loop + tray
  bootSpinner.start();
  waitServerReady(port).then(async () => {
    bootSpinner.stop();
    // Resolve parallel update check (already running); don't block server start on it.
    const latestVersion = await latestVersionPromise;
    // Start tray icon alongside TUI
    initTrayIcon();

    try {
      while (true) {
        const choice = await showInterfaceMenu(latestVersion);

        if (choice === "update") {
          isShuttingDown = true;
          const { clearScreen } = require("./src/cli/utils/display");
          clearScreen();
          console.log(`\n⬆  Update v${pkg.version} → v${latestVersion}\n`);
          console.log(`Run this after exit:\n`);
          console.log(`   \x1b[33m${INSTALL_CMD_LATEST}\x1b[0m\n`);
          cleanup();
          await killAllAppProcesses(port);
          await killProcessOnPort(port);
          setTimeout(() => process.exit(0), 200);
          return;
        } else if (choice === "web") {
          openBrowser(url);
          // Wait for user to come back
          const { pause } = require("./src/cli/utils/input");
          await pause("\nPress Enter to go back to menu...");
        } else if (choice === "terminal") {
          // Start Terminal UI - it will return when user selects Back
          const { startTerminalUI } = require("./src/cli/terminalUI");
          await startTerminalUI(port);
          // Loop continues, show menu again
        } else if (choice === "hide") {
          const { clearScreen } = require("./src/cli/utils/display");
          clearScreen();

          // Enable auto startup on OS boot
          try {
            const { enableAutoStart } = require("./src/cli/tray/autostart");
            enableAutoStart(__filename);
          } catch (e) { }

          if (process.platform === "darwin") {
            // macOS: keep current process alive — spawning a detached child puts
            // it outside the login session so NSStatusItem silently fails.
            process.removeAllListeners("SIGHUP");
            process.on("SIGHUP", () => {});

            console.log(`\n⏳ Switching to tray mode... (icon already visible in menu bar)`);
            console.log(`🔔 9Router is running in tray (PID: ${process.pid})`);
            console.log(`   Server: http://${displayHost}:${port}`);
            console.log(`\n💡 You can close this terminal. Right-click tray icon to quit.\n`);

            // Tray already init'd at startup — just keep event loop alive.
            return;
          }

          // Windows/Linux: spawn detached bgProcess (systray works fine in child)
          console.log(`\n⏳ Starting background process... (tray icon will appear in ~3s)`);

          const bgArgs = [__filename, "--tray", "--skip-update", "-H", host, "-p", port.toString()];
          if (threeProc) bgArgs.push("--3proc");
          const bgProcess = spawn(process.execPath, bgArgs, {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env }
          });
          bgProcess.unref();

          console.log(`🔔 9Router is now running in background (PID: ${bgProcess.pid})`);
          console.log(`   Server: http://${displayHost}:${port}`);
          console.log(`\n💡 You can close this terminal. Right-click tray icon to quit.\n`);

          shutdownAndExit(0);
        } else if (choice === "exit") {
          isShuttingDown = true;
          console.log("\nExiting...");
          shutdownAndExit(0);
        }
      }
    } catch (err) {
      console.error("Error:", err.message);
      cleanup();
      process.exit(1);
    }
  });
}
