import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveIpcAddress } from "./processBus.js";
import { ensureWorkerHost, getWorkerSupervisorStatus, stopWorkerHost } from "../workers/workerHost.js";
import { killProcessGroup } from "../workers/housekeeper.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");

const DATA_PLANE_PREFIXES = ["/v1", "/api/v1", "/api/health", "/api/init"];

function matchesPrefix(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function resolveTopologyMode(env = process.env) {
  return env?.NINEROUTER_TOPOLOGY === "3proc" ? "3proc" : "monolith";
}

export function isControlPlanePath(urlPath) {
  const pathname = String(urlPath || "").split("?")[0];
  if (!pathname.startsWith("/")) return false;
  for (const prefix of DATA_PLANE_PREFIXES) {
    if (matchesPrefix(pathname, prefix)) return false;
  }
  return true;
}

function normalizeProxyTarget(target) {
  if (!target) return null;
  if (typeof target === "string") {
    if (target.startsWith("http://") || target.startsWith("https://")) {
      const parsed = new URL(target);
      return { host: parsed.hostname, port: Number(parsed.port) || 80 };
    }
    return { socketPath: target };
  }
  if (target.socketPath) return { socketPath: target.socketPath };
  if (target.port) return { host: target.host || "127.0.0.1", port: Number(target.port) };
  return null;
}

export function proxyToControlPlane(req, res, target) {
  const resolved = normalizeProxyTarget(target);
  if (!resolved) {
    if (!res.headersSent) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "control_plane_restarting" }));
    }
    return;
  }

  const headers = { ...req.headers };
  delete headers["x-9r-peer-token"];
  const proxyToken = target?.controlProxyToken || process.env.NINEROUTER_CONTROL_PROXY_TOKEN;
  if (proxyToken) {
    headers["x-9r-control-proxy-token"] = proxyToken;
  }

  const reqOptions = {
    ...resolved,
    method: req.method,
    path: req.url,
    headers,
  };

  let responded = false;
  const sendUnavailable = () => {
    if (responded) return;
    responded = true;
    if (!res.headersSent) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "control_plane_restarting" }));
    } else if (!res.destroyed) {
      res.destroy();
    }
  };

  const proxyReq = http.request(reqOptions, (proxyRes) => {
    responded = true;
    if (res.headersSent) return;
    res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on("error", sendUnavailable);
  req.on("aborted", () => proxyReq.destroy());
  res.on("close", () => {
    if (!res.writableEnded) proxyReq.destroy();
  });

  req.pipe(proxyReq);
}

function killChild(child, timeoutMs = 1500) {
  if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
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
      if (child.exitCode === null && child.signalCode === null) {
        killProcessGroup(child.pid, "SIGKILL");
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
  });
}

function isChildAlive(child) {
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

export async function createThreeProcessSupervisor(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR;
  const controlEntry = opts.controlEntry || path.join(REPO_ROOT, "custom-server.js");
  const dataEntry = opts.dataEntry || path.join(REPO_ROOT, "custom-server.js");
  const dataPort = Number(opts.dataPort ?? process.env.PORT ?? 20128);
  const controlPort = Number(opts.controlPort ?? process.env.NINEROUTER_CONTROL_PORT ?? dataPort + 1);
  const useControlSocket = Boolean(opts.controlSocket || process.env.NINEROUTER_CONTROL_SOCKET);
  const controlSocket = useControlSocket
    ? opts.controlSocket || process.env.NINEROUTER_CONTROL_SOCKET || resolveIpcAddress("control", { dataDir })
    : null;
  const controlUrl = controlSocket ? null : `http://127.0.0.1:${controlPort}`;
  const controlProxyToken =
    opts.controlProxyToken ||
    process.env.NINEROUTER_CONTROL_PROXY_TOKEN ||
    crypto.randomBytes(24).toString("hex");
  const maxRestarts = Number(opts.maxRestarts ?? 5);
  const restartBaseDelayMs = Number(opts.restartBaseDelayMs ?? 500);

  const state = {
    controlChild: null,
    dataChild: null,
    stopped: false,
    controlRestarts: 0,
    dataRestarts: 0,
    controlRestartTimer: null,
    dataRestartTimer: null,
  };

  const baseEnv = {
    ...process.env,
    ...(opts.env || {}),
    ...(dataDir ? { DATA_DIR: dataDir } : {}),
    NINEROUTER_TOPOLOGY: "3proc",
    NINEROUTER_ISOLATE_WORKERS: "1",
    NINEROUTER_CONTROL_PROXY_TOKEN: controlProxyToken,
  };

  function attachChildLifecycle(child, role, respawnFn) {
    const childKey = role === "control" ? "controlChild" : "dataChild";
    const restartsKey = role === "control" ? "controlRestarts" : "dataRestarts";
    const timerKey = role === "control" ? "controlRestartTimer" : "dataRestartTimer";

    child.on("error", (err) => {
      console.error(`[3proc:${role}] process error:`, err?.message || err);
    });

    child.once("exit", (code, signal) => {
      if (state[childKey] === child) {
        state[childKey] = null;
      }
      if (state.stopped) return;
      console.error(
        `[3proc:${role}] exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`
      );
      if (state[restartsKey] >= maxRestarts) {
        console.error(`[3proc:${role}] max restarts (${maxRestarts}) reached`);
        return;
      }
      state[restartsKey] += 1;
      const delay = Math.min(restartBaseDelayMs * 2 ** (state[restartsKey] - 1), 15000);
      if (state[timerKey]) clearTimeout(state[timerKey]);
      state[timerKey] = setTimeout(() => {
        state[timerKey] = null;
        if (!state.stopped) respawnFn();
      }, delay);
      state[timerKey].unref?.();
    });
  }

  function spawnControl() {
    const env = {
      ...baseEnv,
      NINEROUTER_ROLE: "control",
      HOSTNAME: "127.0.0.1",
      PORT: String(controlPort),
      NINEROUTER_PUBLIC_PORT: String(dataPort),
      ...(controlSocket ? { NINEROUTER_CONTROL_SOCKET: controlSocket } : {}),
    };
    const child = spawn(process.execPath, [controlEntry], {
      cwd: opts.cwd || path.dirname(controlEntry),
      env,
      stdio: opts.stdio || "inherit",
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    state.controlChild = child;
    attachChildLifecycle(child, "control", spawnControl);
    return child;
  }

  function spawnData() {
    const env = {
      ...baseEnv,
      NINEROUTER_ROLE: "data",
      PORT: String(dataPort),
      ...(opts.host ? { HOSTNAME: String(opts.host) } : {}),
      ...(controlSocket
        ? { NINEROUTER_CONTROL_SOCKET: controlSocket }
        : { NINEROUTER_CONTROL_URL: controlUrl }),
    };
    const child = spawn(process.execPath, [dataEntry], {
      cwd: opts.cwd || path.dirname(dataEntry),
      env,
      stdio: opts.stdio || "inherit",
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    state.dataChild = child;
    attachChildLifecycle(child, "data", spawnData);
    return child;
  }

  async function start() {
    state.stopped = false;
    state.controlRestarts = 0;
    state.dataRestarts = 0;
    await ensureWorkerHost({ dataDir, env: baseEnv });
    spawnControl();
    spawnData();
  }

  async function restartControlPlane() {
    if (state.controlRestartTimer) {
      clearTimeout(state.controlRestartTimer);
      state.controlRestartTimer = null;
    }
    state.controlRestarts = 0;
    await killChild(state.controlChild);
    if (state.stopped) return null;
    return spawnControl();
  }

  async function killAndRespawnWorkers() {
    await stopWorkerHost();
    if (state.stopped) return null;
    return ensureWorkerHost({ dataDir, env: baseEnv, forceRespawn: true });
  }

  async function stopAll() {
    state.stopped = true;
    if (state.controlRestartTimer) {
      clearTimeout(state.controlRestartTimer);
      state.controlRestartTimer = null;
    }
    if (state.dataRestartTimer) {
      clearTimeout(state.dataRestartTimer);
      state.dataRestartTimer = null;
    }
    await Promise.all([
      killChild(state.dataChild),
      killChild(state.controlChild),
      stopWorkerHost(),
    ]);
    state.dataChild = null;
    state.controlChild = null;
  }

  function getStatus() {
    return {
      mode: "3proc",
      dataPid: isChildAlive(state.dataChild) ? state.dataChild.pid : null,
      controlPid: isChildAlive(state.controlChild) ? state.controlChild.pid : null,
      workers: getWorkerSupervisorStatus(),
      controlTarget: controlSocket ? { socketPath: controlSocket } : { host: "127.0.0.1", port: controlPort },
      dataPort,
      restarts: {
        control: state.controlRestarts,
        data: state.dataRestarts,
      },
    };
  }

  if (opts.autoStart !== false) {
    await start();
  }

  return {
    start,
    restartControlPlane,
    killAndRespawnWorkers,
    stopAll,
    getStatus,
  };
}
