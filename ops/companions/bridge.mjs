import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";

const ENV_FILE = path.join(import.meta.dirname, "bridge.env");
if (fs.existsSync(ENV_FILE)) {
  for (const raw of fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

const HOST = "127.0.0.1";
const PORT = Number(process.env.MCP_BRIDGE_PORT || 14445);
const NO_LISTEN = process.env.MCP_BRIDGE_NO_LISTEN === "1";
const TOKEN = process.env.MCP_BRIDGE_TOKEN || "";
if (!TOKEN && !NO_LISTEN) {
  process.stderr.write("MCP_BRIDGE_TOKEN is required\n");
  process.exit(1);
}

const HOME_DIR = os.homedir();
const TOKEN_HASH = crypto.createHash("sha256").update(TOKEN).digest();
const REGISTRY_FILE = process.env.MCP_SERVERS_FILE || path.join(HOME_DIR, ".9router", "mcp-servers.json");
const TUNING_FILE = process.env.NINEROUTER_TUNING_FILE || path.join(HOME_DIR, ".9router", "runtime-tuning.json");
const PROBE_CACHE_FILE = process.env.MCP_BRIDGE_PROBE_CACHE || path.join(HOME_DIR, ".9router", "cache", "bridge-probes.json");
const PROBE_CACHE_TTL_MS = 86_400_000;
const PROBE_METHODS = new Set(["initialize", "tools/list", "resources/list", "prompts/list"]);
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_BODY = 4 * 1024 * 1024;
const DEFAULT_IDLE_MS = 180_000;
const MAX_CHILDREN = 8;
const INIT_CIRCUIT_MS = 30_000;
const PATH_PREFIX = `${path.dirname(process.execPath)}:${path.join(HOME_DIR, ".local", "bin")}:`;

let idleMs = DEFAULT_IDLE_MS;
let lastTuningMtime = -1;
let catalog = new Map();
let lastMtime = -1;
let lastRefreshCheck = 0;
const REFRESH_THROTTLE_MS = 2000;
const children = new Map();
const initFailures = new Map();
let probeCache = {};
let probeFlushTimer = null;

function loadProbeCache() {
  const data = readJsonSafe(PROBE_CACHE_FILE);
  if (data && typeof data === "object" && !Array.isArray(data)) {
    probeCache = data;
  }
}

function flushProbeCacheNow() {
  if (probeFlushTimer) {
    clearTimeout(probeFlushTimer);
    probeFlushTimer = null;
  }
  try {
    fs.mkdirSync(path.dirname(PROBE_CACHE_FILE), { recursive: true });
    const tmp = `${PROBE_CACHE_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(probeCache), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, PROBE_CACHE_FILE);
  } catch {}
}

function scheduleProbeCacheFlush() {
  if (probeFlushTimer) return;
  probeFlushTimer = setTimeout(() => {
    probeFlushTimer = null;
    flushProbeCacheNow();
  }, 300);
  probeFlushTimer.unref();
}

function computeSpecHash(spec) {
  const sortedEnv = Object.entries(spec.env || {}).sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash("sha256").update(JSON.stringify([spec.command, spec.args, sortedEnv])).digest("hex");
}

function isChildAliveAndReady(name) {
  const s = children.get(name);
  return Boolean(s && !s.dead && !s.closing && !s.proc?.killed && s.ready);
}

function statMtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return -1;
  }
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function validSpec(name, entry) {
  if (!NAME_RE.test(name)) return false;
  if (!entry || typeof entry !== "object") return false;
  if ((entry.transport || "stdio") !== "stdio") return false;
  if (typeof entry.command !== "string" || !entry.command) return false;
  return true;
}

function refreshCatalog() {
  const now = Date.now();
  if (lastRefreshCheck !== 0 && now - lastRefreshCheck < REFRESH_THROTTLE_MS) return;
  lastRefreshCheck = now;
  const tuningMtime = statMtime(TUNING_FILE);
  if (tuningMtime !== lastTuningMtime) {
    lastTuningMtime = tuningMtime;
    const tuning = readJsonSafe(TUNING_FILE);
    const sec = Number(tuning?.mcpBridgeIdleTimeoutSec);
    if (Number.isFinite(sec) && sec >= 30 && sec <= 1800) {
      idleMs = Math.round(sec * 1000);
    } else {
      idleMs = DEFAULT_IDLE_MS;
    }
  }
  const mtime = statMtime(REGISTRY_FILE);
  if (mtime === lastMtime) return;
  lastMtime = mtime;
  const next = new Map();
  const data = readJsonSafe(REGISTRY_FILE);
  const servers = data?.servers;
  if (servers && typeof servers === "object") {
    for (const [name, entry] of Object.entries(servers)) {
      if (validSpec(name, entry)) {
        next.set(name, {
          command: entry.command,
          args: Array.isArray(entry.args) ? entry.args.map(String) : [],
          env: entry.env && typeof entry.env === "object" ? entry.env : {},
        });
      }
    }
  }
  catalog = next;
}

function checkAuth(req) {
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;
  const presented = auth.slice(7);
  const presentedHash = crypto.createHash("sha256").update(presented).digest();
  return crypto.timingSafeEqual(presentedHash, TOKEN_HASH);
}

function sendSignalToChild(proc, sig) {
  if (proc.pid) {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch {}
  }
  try {
    proc.kill(sig);
  } catch {}
}

function killChild(state) {
  if (state.closing) return;
  state.closing = true;
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  const proc = state.proc;
  if (!proc || proc.killed) return;
  sendSignalToChild(proc, "SIGTERM");
  const killer = setTimeout(() => {
    try {
      if (proc.exitCode === null && proc.signalCode === null) sendSignalToChild(proc, "SIGKILL");
    } catch {}
  }, 3000);
  killer.unref();
  proc.once("exit", () => clearTimeout(killer));
}

function killAndWait(state, timeoutMs = 2500) {
  const proc = state?.proc;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  if (!state.closing) {
    state.closing = true;
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(escalate);
      clearTimeout(deadline);
      proc.off("exit", done);
      resolve();
    };
    proc.once("exit", done);
    sendSignalToChild(proc, "SIGTERM");
    const escalate = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) sendSignalToChild(proc, "SIGKILL");
    }, Math.min(1500, timeoutMs));
    escalate.unref();
    const deadline = setTimeout(done, timeoutMs);
    deadline.unref();
  });
}

function getChildRssKb(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function getBridgeChildrenStats() {
  const activeChildren = [];
  let totalRssKb = 0;
  for (const [name, state] of children.entries()) {
    if (state.dead || !state.proc?.pid) continue;
    const rssKb = getChildRssKb(state.proc.pid);
    totalRssKb += rssKb;
    activeChildren.push({
      name,
      pid: state.proc.pid,
      rssMb: Math.round((rssKb / 1024) * 10) / 10,
      inFlight: state.inFlight,
    });
  }
  activeChildren.sort((a, b) => a.name.localeCompare(b.name));
  return {
    activeCount: activeChildren.length,
    totalChildRssMb: Math.round((totalRssKb / 1024) * 10) / 10,
    activeChildren,
  };
}

async function reapIdleChildren() {
  const attempts = [];
  for (const [name, state] of [...children.entries()]) {
    const proc = state.proc;
    if (state.inFlight !== 0 || !state.ready || state.timedOut || state.closing || !state.idleTimer || !proc.pid || proc.killed) continue;
    const rssKb = getChildRssKb(proc.pid);
    children.delete(name);
    attempts.push(new Promise((resolve) => {
      const onExit = () => {
        clearTimeout(deadline);
        resolve({ name, rssKb });
      };
      const deadline = setTimeout(() => {
        proc.off("exit", onExit);
        resolve(null);
      }, 4000);
      proc.once("exit", onExit);
      killChild(state);
    }));
  }
  const reaped = (await Promise.all(attempts)).filter(Boolean);
  return {
    ok: reaped.length === attempts.length,
    reapedCount: reaped.length,
    reapedServers: reaped.map(({ name }) => name),
    freedRssMb: Math.round(reaped.reduce((sum, child) => sum + child.rssKb, 0) / 102.4) / 10,
    ...getBridgeChildrenStats(),
  };
}

function scheduleIdle(name, state) {
  state.lastUsedAt = Date.now();
  if (state.idleTimer) clearTimeout(state.idleTimer);
  if (state.inFlight > 0 || state.dead || state.closing) return;
  state.idleTimer = setTimeout(() => {
    if (state.inFlight === 0 && children.get(name) === state) {
      children.delete(name);
      killChild(state);
    }
  }, idleMs);
  state.idleTimer.unref();
}

function evictIdleChildrenIfOverCap() {
  if (children.size < MAX_CHILDREN) return;
  const idleCandidates = [];
  for (const [k, s] of children.entries()) {
    if (s.inFlight === 0 && !s.dead) {
      idleCandidates.push({ key: k, state: s, lastUsedAt: s.lastUsedAt || 0 });
    }
  }
  idleCandidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  let toEvict = children.size - MAX_CHILDREN + 1;
  for (const item of idleCandidates) {
    if (toEvict <= 0) break;
    children.delete(item.key);
    killChild(item.state);
    toEvict--;
  }
}

function createParser(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length > 0) {
      let start = 0;
      while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
      if (start > 0) buf = buf.subarray(start);
      if (buf.length === 0) break;

      const headSlice = buf.subarray(0, Math.min(buf.length, 64)).toString("ascii");
      if (/^content-length:\s*\d+/i.test(headSlice)) {
        let sepIdx = buf.indexOf("\r\n\r\n");
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buf.indexOf("\n\n");
          sepLen = 2;
        }
        if (sepIdx === -1) break;
        const header = buf.subarray(0, sepIdx).toString("ascii");
        const m = header.match(/content-length:\s*(\d+)/i);
        if (!m) {
          buf = buf.subarray(sepIdx + sepLen);
          continue;
        }
        const len = Number(m[1]);
        const total = sepIdx + sepLen + len;
        if (buf.length < total) break;
        const body = buf.subarray(sepIdx + sepLen, total).toString("utf8");
        buf = buf.subarray(total);
        try {
          onMessage(JSON.parse(body));
        } catch {}
      } else {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) break;
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (line.startsWith("{") || line.startsWith("[")) {
          try {
            onMessage(JSON.parse(line));
          } catch {}
        }
      }
    }
  };
}

function sendRaw(state, obj) {
  return new Promise((resolve, reject) => {
    if (!state.proc?.stdin?.writable) {
      reject(new Error("Child stdin not writable"));
      return;
    }
    state.proc.stdin.write(JSON.stringify(obj) + "\n", (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function rpcCall(name, state, method, params, timeoutMs) {
  const id = state.nextId++;
  state.inFlight++;
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.timedOut = true;
      state.pending.delete(id);
      state.inFlight--;
      scheduleIdle(name, state);
      reject(new Error(`Timeout after ${timeoutMs}ms on ${method}`));
    }, timeoutMs);
    timer.unref();

    state.pending.set(id, {
      resolve: (msg) => {
        clearTimeout(timer);
        state.timedOut = false;
        state.inFlight--;
        scheduleIdle(name, state);
        resolve(msg);
      },
      reject: (err) => {
        clearTimeout(timer);
        state.inFlight--;
        scheduleIdle(name, state);
        reject(err);
      },
    });

    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    sendRaw(state, payload).catch((err) => {
      const p = state.pending.get(id);
      if (p) {
        state.pending.delete(id);
        p.reject(err);
      }
    });
  });
}

const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "SSH_AUTH_SOCK",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "UV_CACHE_DIR",
  "NPM_CONFIG_CACHE",
  "PIP_CACHE_DIR",
  "PYTHONUNBUFFERED",
];

export function buildSafeChildEnv(specEnv) {
  const base = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  return {
    ...base,
    PATH: PATH_PREFIX + (process.env.PATH || ""),
    ...(specEnv && typeof specEnv === "object" ? specEnv : {}),
  };
}

function ensureChild(name, spec) {
  let state = children.get(name);
  if (state && !state.dead && !state.closing && !state.proc.killed) {
    state.lastUsedAt = Date.now();
    return state.initPromise;
  }
  const failState = initFailures.get(name);
  if (failState) {
    if (Date.now() - failState.lastFailAt >= INIT_CIRCUIT_MS) {
      initFailures.delete(name);
    } else if (failState.count >= 3) {
      return Promise.reject(new Error(`MCP server init circuit open: ${name}`));
    }
  }
  let activeCount = 0;
  for (const s of children.values()) {
    if (!s.dead && !s.closing) activeCount++;
  }
  if (activeCount >= MAX_CHILDREN || children.size >= MAX_CHILDREN) {
    evictIdleChildrenIfOverCap();
    if (children.size >= MAX_CHILDREN) {
      return Promise.reject(new Error(`MCP bridge child capacity reached (MAX_CHILDREN=${MAX_CHILDREN})`));
    }
  }

  const env = buildSafeChildEnv(spec.env);
  const proc = spawn(spec.command, spec.args, {
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  state = {
    proc,
    nextId: 1,
    pending: new Map(),
    inFlight: 0,
    lastUsedAt: Date.now(),
    idleTimer: null,
    initResult: null,
    initPromise: null,
    dead: false,
  };
  children.set(name, state);

  proc.stderr.resume();

  const onMsg = (msg) => {
    if (Array.isArray(msg)) {
      for (const item of msg) onMsg(item);
      return;
    }
    if (msg && typeof msg === "object" && msg.id !== undefined && msg.id !== null) {
      const waiter = state.pending.get(msg.id);
      if (waiter) {
        state.pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  };
  proc.stdout.on("data", createParser(onMsg));

  const cleanup = (reason) => {
    if (state.dead) return;
    state.dead = true;
    if (children.get(name) === state) children.delete(name);
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    for (const [id, waiter] of state.pending.entries()) {
      state.pending.delete(id);
      waiter.reject(new Error(reason));
    }
  };

  proc.on("error", (err) => cleanup(err.message));
  proc.on("exit", (code, sig) => cleanup(`Child exited (${code ?? sig})`));

  state.initPromise = (async () => {
    try {
      const resp = await rpcCall(
        name,
        state,
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "mcp-stdio-bridge", version: "1.0.0" },
        },
        25_000
      );
      if (resp.error) throw new Error(resp.error.message || "Initialize failed");
      state.initResult = resp.result ?? {};
      await sendRaw(state, { jsonrpc: "2.0", method: "notifications/initialized" });
      state.ready = true;
      initFailures.delete(name);
      scheduleIdle(name, state);
      return state;
    } catch (err) {
      const now = Date.now();
      const prev = initFailures.get(name);
      if (prev && now - prev.lastFailAt < INIT_CIRCUIT_MS) {
        initFailures.set(name, { count: prev.count + 1, lastFailAt: now });
      } else {
        initFailures.set(name, { count: 1, lastFailAt: now });
      }
      killChild(state);
      cleanup(err.message);
      throw err;
    }
  })();

  return state.initPromise;
}

async function handleRpcMessage(name, spec, msg, forceRefresh = false) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  if (msg.id === undefined || msg.id === null || msg.method?.startsWith("notifications/")) {
    return null;
  }
  if (msg.method === "ping") {
    return { jsonrpc: "2.0", id: msg.id, result: {} };
  }
  const isProbe = PROBE_METHODS.has(msg.method);
  const specHash = isProbe ? computeSpecHash(spec) : null;
  if (isProbe && !forceRefresh && !isChildAliveAndReady(name)) {
    const entry = probeCache[name];
    const cached = entry && entry.specHash === specHash ? entry.methods?.[msg.method] : null;
    if (cached && typeof cached.cachedAt === "number" && Date.now() - cached.cachedAt < PROBE_CACHE_TTL_MS) {
      return { jsonrpc: "2.0", id: msg.id, result: cached.result };
    }
  }
  try {
    const state = await ensureChild(name, spec);
    if (msg.method === "initialize") {
      if (isProbe) {
        if (!probeCache[name] || probeCache[name].specHash !== specHash) {
          probeCache[name] = { specHash, methods: {} };
        }
        probeCache[name].methods[msg.method] = { result: state.initResult, cachedAt: Date.now() };
        scheduleProbeCacheFlush();
      }
      return { jsonrpc: "2.0", id: msg.id, result: state.initResult };
    }
    const timeoutMs = msg.method === "tools/call" ? 120_000 : 25_000;
    const resp = await rpcCall(name, state, msg.method, msg.params, timeoutMs);
    if (isProbe && !resp.error) {
      if (!probeCache[name] || probeCache[name].specHash !== specHash) {
        probeCache[name] = { specHash, methods: {} };
      }
      probeCache[name].methods[msg.method] = { result: resp.result, cachedAt: Date.now() };
      scheduleProbeCacheFlush();
    }
    return { ...resp, id: msg.id };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("Payload Too Large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    refreshCatalog();
    const url = new URL(req.url || "/", `http://${HOST}`);
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        servers: [...catalog.keys()].sort(),
        probeCacheCount: Object.keys(probeCache).length,
        ...getBridgeChildrenStats(),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/reap") {
      if (req.socket.remoteAddress !== HOST || !checkAuth(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      sendJson(res, 200, await reapIdleChildren());
      return;
    }

    const m = url.pathname.match(/^\/mcp\/([^/]+)$/);
    if (!m) {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }

    if (!checkAuth(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    let name;
    try {
      name = decodeURIComponent(m[1]);
    } catch {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }

    if (!NAME_RE.test(name) || !catalog.has(name)) {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }

    if (req.method === "GET") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "Invalid JSON" });
      return;
    }

    const spec = catalog.get(name);
    const forceRefresh = url.searchParams.get("refresh") === "1";
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        sendJson(res, 400, { error: "Invalid Request" });
        return;
      }
      const results = (await Promise.all(payload.map((item) => handleRpcMessage(name, spec, item, forceRefresh)))).filter(
        (r) => r !== null
      );
      if (results.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, results);
      return;
    }

    if (!payload || typeof payload !== "object") {
      sendJson(res, 400, { error: "Invalid Request" });
      return;
    }

    const result = await handleRpcMessage(name, spec, payload, forceRefresh);
    if (result === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(res, 200, result);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal Server Error" });
    }
  }
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (probeFlushTimer) flushProbeCacheNow();
  const hardExit = setTimeout(() => process.exit(0), 4000);
  hardExit.unref();
  const states = [...children.values()];
  children.clear();
  const closeServer = new Promise((resolve) => server.close(() => resolve()));
  await Promise.all([
    closeServer,
    Promise.all(states.map((s) => killAndWait(s, 2500))),
  ]);
  process.exit(0);
}

if (!NO_LISTEN) {
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  loadProbeCache();
  refreshCatalog();
  server.listen(PORT, HOST);
}
