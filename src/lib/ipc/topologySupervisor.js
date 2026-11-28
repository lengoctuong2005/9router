import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveIpcAddress } from "./processBus.js";
import { ensureWorkerHost, getWorkerSupervisorStatus, stopWorkerHost } from "../workers/workerHost.js";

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
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
  });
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

  const state = {
    controlChild: null,
    dataChild: null,
    stopped: false,
  };

  const baseEnv = {
    ...process.env,
    ...(opts.env || {}),
    ...(dataDir ? { DATA_DIR: dataDir } : {}),
    NINEROUTER_TOPOLOGY: "3proc",
    NINEROUTER_ISOLATE_WORKERS: "1",
    NINEROUTER_CONTROL_PROXY_TOKEN: controlProxyToken,
  };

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
      env,
      stdio: opts.stdio || "inherit",
      windowsHide: true,
    });
    state.controlChild = child;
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
      env,
      stdio: opts.stdio || "inherit",
      windowsHide: true,
    });
    state.dataChild = child;
    return child;
  }

  async function start() {
    state.stopped = false;
    await ensureWorkerHost({ dataDir, env: baseEnv });
    spawnControl();
    spawnData();
  }

  async function restartControlPlane() {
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
      dataPid: state.dataChild?.pid || null,
      controlPid: state.controlChild?.pid || null,
      workers: getWorkerSupervisorStatus(),
      controlTarget: controlSocket ? { socketPath: controlSocket } : { host: "127.0.0.1", port: controlPort },
      dataPort,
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
