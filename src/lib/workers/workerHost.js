import os from "node:os";
import path from "node:path";
import Module, { createRequire, register } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callIpc, createIpcServer, probeIpc, resolveIpcAddress } from "../ipc/processBus.js";
import { computeResourceBudget, killProcessGroup, runHousekeepingPass } from "./housekeeper.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");

let aliasRegistered = false;

function ensureAliasResolution() {
  if (aliasRegistered) return;
  aliasRegistered = true;

  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    if (typeof request === "string") {
      if (request.startsWith("@/")) {
        return origResolveFilename.call(this, path.join(REPO_ROOT, "src", request.slice(2)), parent, isMain, options);
      }
      if (request.startsWith("open-sse/")) {
        return origResolveFilename.call(this, path.join(REPO_ROOT, request), parent, isMain, options);
      }
    }
    return origResolveFilename.call(this, request, parent, isMain, options);
  };

  const loaderCode = `
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    let repoRoot = "";
    export function initialize(data) {
      repoRoot = data?.repoRoot || "";
    }
    export async function resolve(specifier, context, nextResolve) {
      if (repoRoot) {
        if (specifier.startsWith("@/")) {
          const target = pathToFileURL(path.join(repoRoot, "src", specifier.slice(2))).href;
          return nextResolve(target, context);
        }
        if (specifier.startsWith("open-sse/")) {
          const target = pathToFileURL(path.join(repoRoot, specifier)).href;
          return nextResolve(target, context);
        }
      }
      return nextResolve(specifier, context);
    }
  `;
  try {
    register(`data:text/javascript,${encodeURIComponent(loaderCode)}`, {
      parentURL: import.meta.url,
      data: { repoRoot: REPO_ROOT },
    });
  } catch {}
}

let workerDepsPromise = null;

async function loadWorkerDeps() {
  if (workerDepsPromise) return workerDepsPromise;
  workerDepsPromise = (async () => {
    ensureAliasResolution();
    const require = createRequire(import.meta.url);
    const [browserPool, headroom, pxpipe] = await Promise.all([
      import(pathToFileURL(path.join(REPO_ROOT, "open-sse/services/browserPool.js")).href),
      import(pathToFileURL(path.join(REPO_ROOT, "src/lib/headroom/process.js")).href),
      import(pathToFileURL(path.join(REPO_ROOT, "src/lib/pxpipe/service.js")).href),
    ]);
    const mcpBridge = require(path.join(REPO_ROOT, "src/lib/mcp/stdioSseBridge.js"));
    return { browserPool, headroom, pxpipe, mcpBridge };
  })();
  return workerDepsPromise;
}

function getMcpStatusSnapshot(mcpBridge) {
  if (typeof mcpBridge.getBridgeStatus === "function") {
    return mcpBridge.getBridgeStatus();
  }
  const store = globalThis.__9routerMcpBridges;
  const bridges = [];
  if (store instanceof Map) {
    for (const [name, entry] of store.entries()) {
      bridges.push({
        name,
        running: !!(entry?.proc && !entry.proc.killed && entry.proc.exitCode === null),
        sessions: entry?.sessions?.size || 0,
      });
    }
  }
  return { count: bridges.length, bridges };
}

export async function startWorkerHost(opts = {}) {
  process.env.NINEROUTER_ROLE = "workers";
  if (opts.dataDir) process.env.DATA_DIR = opts.dataDir;

  const deps = await loadWorkerDeps();
  const { browserPool, headroom, pxpipe, mcpBridge } = deps;

  const handlers = {
    ping() {
      const mem = process.memoryUsage();
      return {
        ok: true,
        pid: process.pid,
        uptimeSec: Math.floor(process.uptime()),
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      };
    },
    health() {
      const mem = process.memoryUsage();
      return {
        ok: true,
        pid: process.pid,
        uptimeSec: Math.floor(process.uptime()),
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        browser: browserPool.getBrowserPoolStatus(),
        mcp: getMcpStatusSnapshot(mcpBridge),
        headroom: { pid: headroom.getManagedPid() },
        pxpipe: pxpipe.getPxpipeStatus(),
      };
    },
    "browser.status": () => browserPool.getBrowserPoolStatus(),
    "browser.metrics": () => browserPool.getBrowserPoolMetrics(),
    "browser.shutdown": (params) => browserPool.shutdownPool(params?.reason || "ipc_shutdown"),
    "mcp.status": () => getMcpStatusSnapshot(mcpBridge),
    "mcp.killAll": async (params) => {
      await mcpBridge.killAllBridges(params?.reason);
      return { ok: true };
    },
    "headroom.status": () => ({ pid: headroom.getManagedPid() }),
    "headroom.start": (params) => headroom.startHeadroomProxy(params || {}),
    "headroom.stop": () => headroom.stopHeadroomProxy(),
    "headroom.restart": (params) => headroom.restartHeadroomProxy(params || {}),
    "pxpipe.status": () => pxpipe.getPxpipeStatus(),
    "pxpipe.healthCheck": (params) => pxpipe.runHealthCheck(params || {}),
    "housekeeper.run": (params) => runHousekeepingPass({ dataDir: opts.dataDir || process.env.DATA_DIR, ...(params || {}) }),
    "resource.budget": (params) => computeResourceBudget(params || {}),
  };

  const ipcServer = await createIpcServer("workers", handlers, {
    dataDir: opts.dataDir,
    address: opts.address,
  });

  const totalMemMb = Math.floor(os.totalmem() / (1024 * 1024));
  const defaultMaxMb = Math.min(1024, Math.max(256, Math.floor(totalMemMb * 0.25)));
  let memTimer = null;
  const maxMb = Number(opts.maxMb ?? process.env.NINEROUTER_WORKER_MAX_MB ?? defaultMaxMb);
  if (Number.isFinite(maxMb) && maxMb > 0) {
    const maxBytes = maxMb * 1024 * 1024;
    memTimer = setInterval(async () => {
      if (process.memoryUsage().rss > maxBytes) {
        clearInterval(memTimer);
        await ipcServer.close().catch(() => {});
        process.exit(75);
      }
    }, 5000);
    memTimer.unref?.();
  }

  const housekeeperIntervalMs = Number(opts.housekeeperIntervalMs ?? process.env.NINEROUTER_HOUSEKEEPER_INTERVAL_MS ?? 3_600_000);
  let housekeepTimer = null;
  if (Number.isFinite(housekeeperIntervalMs) && housekeeperIntervalMs > 0) {
    housekeepTimer = setInterval(() => {
      try {
        runHousekeepingPass({ dataDir: opts.dataDir || process.env.DATA_DIR });
      } catch {}
    }, housekeeperIntervalMs);
    housekeepTimer.unref?.();
  }

  return {
    address: ipcServer.address,
    async close() {
      if (memTimer) clearInterval(memTimer);
      if (housekeepTimer) clearInterval(housekeepTimer);
      await ipcServer.close();
    },
  };
}

const supervisorState = {
  child: null,
  starting: null,
  restarts: 0,
  lastExitCode: null,
  lastExitSignal: null,
};

function isChildAlive(child) {
  return !!(child && !child.killed && child.exitCode === null && child.signalCode === null);
}

export function getWorkerSupervisorStatus() {
  return {
    pid: supervisorState.child?.pid || null,
    running: isChildAlive(supervisorState.child),
    restarts: supervisorState.restarts,
    lastExitCode: supervisorState.lastExitCode,
    lastExitSignal: supervisorState.lastExitSignal,
  };
}

export async function ensureWorkerHost(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR;
  const address = opts.address || resolveIpcAddress("workers", { dataDir });

  if (!opts.forceRespawn && (await probeIpc("workers", { dataDir, address, timeoutMs: 250 }))) {
    return {
      address,
      pid: supervisorState.child?.pid || null,
      alreadyRunning: true,
    };
  }

  if (supervisorState.starting) return supervisorState.starting;

  supervisorState.starting = (async () => {
    if (isChildAlive(supervisorState.child)) {
      killProcessGroup(supervisorState.child.pid, "SIGTERM");
    }

    const env = {
      ...process.env,
      ...(opts.env || {}),
      NINEROUTER_ROLE: "workers",
      ...(dataDir ? { DATA_DIR: dataDir } : {}),
    };

    const child = spawn(process.execPath, [__filename], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let stderrBuf = "";
    child.stderr?.on("data", (chunk) => {
      if (stderrBuf.length < 2048) stderrBuf += chunk.toString("utf8");
    });

    if (supervisorState.child) {
      supervisorState.restarts += 1;
    }
    supervisorState.child = child;

    child.once("exit", (code, signal) => {
      supervisorState.lastExitCode = code;
      supervisorState.lastExitSignal = signal;
      if (supervisorState.child === child) {
        supervisorState.child = null;
      }
    });

    const timeoutMs = Number.isFinite(opts.startupTimeoutMs) ? opts.startupTimeoutMs : 5000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (!isChildAlive(child)) {
        const err = new Error(`workerHost exited during startup (code=${child.exitCode}): ${stderrBuf.trim()}`);
        err.code = "WORKER_STARTUP_FAILED";
        throw err;
      }
      if (await probeIpc("workers", { dataDir, address, timeoutMs: 150 })) {
        return { address, pid: child.pid, alreadyRunning: false };
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    killProcessGroup(child.pid, "SIGKILL");
    if (supervisorState.child === child) {
      supervisorState.child = null;
    }
    const err = new Error(`workerHost startup timed out after ${timeoutMs}ms`);
    err.code = "WORKER_STARTUP_TIMEOUT";
    throw err;
  })();

  try {
    return await supervisorState.starting;
  } finally {
    supervisorState.starting = null;
  }
}

export async function callWorkerHost(method, params = {}, opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR;
  const address = opts.address || resolveIpcAddress("workers", { dataDir });

  if (!isChildAlive(supervisorState.child)) {
    const alive = await probeIpc("workers", { dataDir, address, timeoutMs: 200 });
    if (!alive) {
      await ensureWorkerHost(opts);
    }
  }

  try {
    return await callIpc("workers", method, params, { ...opts, dataDir, address });
  } catch (err) {
    const recoverable = err?.code === "IPC_UNAVAILABLE" || err?.code === "ENOENT" || err?.code === "ECONNREFUSED" || err?.code === "IPC_CLOSED";
    if (!recoverable) throw err;
    await ensureWorkerHost({ ...opts, forceRespawn: true });
    return callIpc("workers", method, params, { ...opts, dataDir, address });
  }
}

export async function stopWorkerHost() {
  const child = supervisorState.child;
  if (!isChildAlive(child)) {
    supervisorState.child = null;
    return { stopped: false };
  }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once("exit", finish);
    if (!killProcessGroup(child.pid, "SIGTERM")) {
      finish();
    }
    const timer = setTimeout(() => {
      if (isChildAlive(child)) {
        killProcessGroup(child.pid, "SIGKILL");
      }
      finish();
    }, 1000);
    timer.unref?.();
  });
  supervisorState.child = null;
  return { stopped: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startWorkerHost().then((host) => {
    const shutdown = async () => {
      await host.close().catch(() => {});
      process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }).catch((err) => {
    console.error("[workerHost] failed to start:", err?.message || err);
    process.exit(1);
  });
}
