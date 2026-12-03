// Inline stdio<->SSE bridge for MCP. Spawns one child per plugin on demand,
// broadcasts JSON-RPC frames over SSE, accepts client messages via HTTP POST.

const { spawn } = require("child_process");
const crypto = require("crypto");
const { LOCAL_STDIO_PLUGINS } = require("../../shared/constants/coworkPlugins");

const G_KEY = "__9routerMcpBridges";
const MAX_TEXT_CHARS = 50000;
const COLLAPSE_THRESHOLD = 30;
const COLLAPSE_KEEP_HEAD = 10;
const COLLAPSE_KEEP_TAIL = 5;

const SAFE_MCP_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "NODE_ENV",
  "NODE_OPTIONS",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "NVM_DIR",
  "NVM_BIN",
  "PYTHONPATH",
  "VIRTUAL_ENV",
];

const BLOCKED_ENV_KEY_PATTERN = /SECRET|TOKEN|PASSWORD|API_KEY/i;

function buildSafeMcpEnv(baseEnv = process.env, extraAllowed = [], pluginEnv = {}) {
  const source = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  const out = {};

  for (const key of SAFE_MCP_ENV_KEYS) {
    if (BLOCKED_ENV_KEY_PATTERN.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }

  if (Array.isArray(extraAllowed)) {
    for (const key of extraAllowed) {
      if (typeof key !== "string" || !key) continue;
      if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
        out[key] = source[key];
      }
    }
  }

  if (pluginEnv && typeof pluginEnv === "object" && !Array.isArray(pluginEnv)) {
    for (const [key, value] of Object.entries(pluginEnv)) {
      if (value !== undefined && value !== null) {
        out[key] = String(value);
      }
    }
  }

  return out;
}

// Drop noise nodes, collapse repeated siblings, hard-truncate. Preserve [ref=eXX].
function smartFilterText(text) {
  if (typeof text !== "string" || text.length < 2000) return text;
  let out = text;
  out = out.replace(/^\s*-\s*generic:?\s*$/gm, "");
  out = out.replace(/^\s*-\s*text:\s*""\s*$/gm, "");
  out = collapseRepeated(out);
  if (out.length > MAX_TEXT_CHARS) {
    const head = out.slice(0, MAX_TEXT_CHARS - 300);
    out = `${head}\n\n... [truncated ${text.length - head.length} chars by 9router bridge. Page is large; ask user to scroll/navigate to a specific section, or click an element with the refs shown above]`;
  }
  return out;
}

// Group consecutive lines sharing the same leading indent + role prefix; collapse if >= COLLAPSE_THRESHOLD.
function collapseRepeated(text) {
  const lines = text.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const m = line.match(/^(\s*)-\s*([a-zA-Z]+)\b/);
    if (!m) { out.push(line); i++; continue; }
    const indent = m[1];
    const role = m[2];
    let j = i;
    while (j < lines.length) {
      const ln = lines[j];
      const mm = ln.match(/^(\s*)-\s*([a-zA-Z]+)\b/);
      if (mm && mm[1] === indent && mm[2] === role) { j++; continue; }
      if (ln.startsWith(`${indent} `) || ln.startsWith(`${indent}\t`)) { j++; continue; }
      break;
    }
    const groupLen = j - i;
    if (groupLen >= COLLAPSE_THRESHOLD) {
      const headEnd = findNthSiblingEnd(lines, i, indent, role, COLLAPSE_KEEP_HEAD);
      const tailStart = findLastNSiblingStart(lines, j, indent, role, COLLAPSE_KEEP_TAIL);
      for (let k = i; k < headEnd; k++) out.push(lines[k]);
      out.push(`${indent}... [${groupLen - COLLAPSE_KEEP_HEAD - COLLAPSE_KEEP_TAIL} similar "${role}" items omitted by 9router bridge]`);
      for (let k = tailStart; k < j; k++) out.push(lines[k]);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  return out.join("\n");
}

function findNthSiblingEnd(lines, start, indent, role, n) {
  let count = 0;
  for (let k = start; k < lines.length; k++) {
    const mm = lines[k].match(/^(\s*)-\s*([a-zA-Z]+)\b/);
    if (mm && mm[1] === indent && mm[2] === role) {
      count++;
      if (count > n) return k;
    }
  }
  return lines.length;
}

function findLastNSiblingStart(lines, end, indent, role, n) {
  const positions = [];
  for (let k = 0; k < end; k++) {
    const mm = lines[k].match(/^(\s*)-\s*([a-zA-Z]+)\b/);
    if (mm && mm[1] === indent && mm[2] === role) positions.push(k);
  }
  return positions.length > n ? positions[positions.length - n] : end;
}

// Apply filter to JSON-RPC tool/result content text blocks only.
function filterFrame(line) {
  try {
    const msg = JSON.parse(line);
    const content = msg?.result?.content;
    if (!Array.isArray(content)) return line;
    let mutated = false;
    for (const item of content) {
      if (item?.type === "text" && typeof item.text === "string") {
        const filtered = smartFilterText(item.text);
        if (filtered !== item.text) { item.text = filtered; mutated = true; }
      }
    }
    return mutated ? JSON.stringify(msg) : line;
  } catch { return line; }
}
const getStore = () => {
  if (!globalThis[G_KEY]) globalThis[G_KEY] = new Map();
  return globalThis[G_KEY];
};

// Only preset stdio plugins may spawn. No user-defined commands (RCE prevention).
function findPlugin(name) {
  return LOCAL_STDIO_PLUGINS.find((p) => p.name === name) || null;
}

function getOrSpawn(name) {
  const store = getStore();
  let entry = store.get(name);
  if (entry?.proc && !entry.proc.killed && entry.proc.exitCode === null) return entry;

  const plugin = findPlugin(name);
  if (!plugin) throw new Error(`Unknown local plugin: ${name}`);

  const env = buildSafeMcpEnv(process.env, plugin.allowedEnv, plugin.env);
  const proc = spawn(plugin.command, plugin.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  entry = { proc, sessions: new Map(), buffer: "" };
  store.set(name, entry);

  // Parse newline-delimited JSON-RPC from child stdout, broadcast to all sessions.
  proc.stdout.on("data", (chunk) => {
    entry.buffer += chunk.toString("utf8");
    let idx;
    while ((idx = entry.buffer.indexOf("\n")) >= 0) {
      const raw = entry.buffer.slice(0, idx).trim();
      entry.buffer = entry.buffer.slice(idx + 1);
      if (!raw) continue;
      const line = filterFrame(raw);
      for (const send of entry.sessions.values()) {
        try { send(`event: message\ndata: ${line}\n\n`); } catch { /* ignore broken pipe */ }
      }
    }
  });

  proc.stderr.on("data", (d) => console.log(`[mcp:${name}]`, d.toString().trim()));
  proc.on("exit", (code) => {
    console.log(`[mcp:${name}] exited`, code);
    store.delete(name);
  });

  return entry;
}

function registerSession(name, sendFn) {
  const entry = getOrSpawn(name);
  const sid = crypto.randomUUID();
  entry.sessions.set(sid, sendFn);
  return sid;
}

function killBridgeProc(proc, signal = "SIGTERM") {
  if (!proc) return;
  if (process.platform !== "win32" && Number.isInteger(proc.pid) && proc.pid > 1) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {}
  }
  try {
    proc.kill(signal);
  } catch {}
}

function unregisterSession(name, sid) {
  const entry = getStore().get(name);
  if (!entry) return;
  entry.sessions.delete(sid);
  if (entry.sessions.size === 0) {
    killBridgeProc(entry.proc);
    getStore().delete(name);
  }
}

function isWorkerDelegationEnabled() {
  return process.env.NINEROUTER_ISOLATE_WORKERS === "1" && process.env.NINEROUTER_ROLE !== "workers";
}

function getBridgeStatus() {
  const store = getStore();
  const bridges = [];
  for (const [name, entry] of store.entries()) {
    bridges.push({
      name,
      running: !!(entry?.proc && !entry.proc.killed && entry.proc.exitCode === null),
      sessions: entry?.sessions?.size || 0,
    });
  }
  return { count: bridges.length, bridges };
}

async function getRemoteBridgeStatus() {
  if (isWorkerDelegationEnabled()) {
    try {
      const { callWorkerHost } = await import("../workers/workerHost.js");
      return await callWorkerHost("mcp.status", {});
    } catch (err) {
      if (process.env.NINEROUTER_REQUIRE_WORKERS === "1") throw err;
    }
  }
  return getBridgeStatus();
}

// Kill all spawned MCP children — called on app shutdown to prevent orphans.
function killAllBridges(reason) {
  if (isWorkerDelegationEnabled()) {
    return import("../workers/workerHost.js")
      .then(({ callWorkerHost }) => callWorkerHost("mcp.killAll", { reason }))
      .catch((err) => {
        if (process.env.NINEROUTER_REQUIRE_WORKERS === "1") throw err;
        const store = getStore();
        for (const [name, entry] of store) {
          killBridgeProc(entry.proc);
          store.delete(name);
        }
      });
  }
  const store = getStore();
  for (const [name, entry] of store) {
    killBridgeProc(entry.proc);
    store.delete(name);
  }
  return Promise.resolve();
}

function sendToChild(name, jsonRpc) {
  const entry = getStore().get(name);
  if (!entry?.proc?.stdin?.writable) throw new Error(`Bridge not running: ${name}`);
  entry.proc.stdin.write(`${JSON.stringify(jsonRpc)}\n`);
}

function isRunning(name) {
  const entry = getStore().get(name);
  return !!(entry?.proc && !entry.proc.killed && entry.proc.exitCode === null);
}

function decodeMcpCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  if (typeof cursor === "number" && Number.isFinite(cursor) && cursor >= 0) {
    return Math.floor(cursor);
  }
  const str = String(cursor).trim();
  if (/^\d+$/.test(str)) {
    return Number.parseInt(str, 10);
  }
  try {
    const decoded = Buffer.from(str, "base64url").toString("utf8");
    const parsed = Number.parseInt(decoded, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function paginateMcpList(items, { cursor, pageSize = 25 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const size = Number.isFinite(Number(pageSize)) && Number(pageSize) > 0
    ? Math.floor(Number(pageSize))
    : 25;
  const offset = decodeMcpCursor(cursor);
  const sliced = list.slice(offset, offset + size);
  const nextOffset = offset + sliced.length;
  const nextCursor = nextOffset < list.length
    ? Buffer.from(String(nextOffset), "utf8").toString("base64url")
    : null;
  return {
    items: sliced,
    nextCursor,
    total: list.length,
    pageSize: size,
  };
}

function truncateText(text, maxChars) {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 3) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 3)}...`;
}

function compactMcpInputSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object") return undefined;
  const compact = {};
  if (schema.type !== undefined) compact.type = schema.type;
  if (Array.isArray(schema.required)) compact.required = [...schema.required];
  if (Array.isArray(schema.enum)) compact.enum = [...schema.enum];
  if (depth < 2 && schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    const compactedItems = compactMcpInputSchema(schema.items, depth + 1);
    if (compactedItems) compact.items = compactedItems;
  }
  if (depth < 2 && schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    const props = {};
    for (const [key, prop] of Object.entries(schema.properties)) {
      if (prop && typeof prop === "object") {
        props[key] = compactMcpInputSchema(prop, depth + 1) || {};
      } else {
        props[key] = {};
      }
    }
    compact.properties = props;
  }
  return compact;
}

function minifyMcpToolList(tools, { maxDescChars = 160 } = {}) {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => {
    const out = {
      name: typeof tool?.name === "string" ? tool.name : "",
      description: truncateText(tool?.description, maxDescChars),
    };
    const inputSchema = compactMcpInputSchema(tool?.inputSchema);
    if (inputSchema !== undefined) {
      out.inputSchema = inputSchema;
    }
    return out;
  });
}

module.exports = {
  getOrSpawn,
  registerSession,
  unregisterSession,
  sendToChild,
  isRunning,
  findPlugin,
  killAllBridges,
  buildSafeMcpEnv,
  getBridgeStatus,
  getRemoteBridgeStatus,
  paginateMcpList,
  minifyMcpToolList,
};
