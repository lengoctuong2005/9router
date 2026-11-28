import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, fetch as undiciFetch } from "undici";
import { isWeakSecretValue } from "@/lib/auth/dashboardSession";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { redactSecrets } from "@/lib/knowledge/knowledgeBroker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTEXTFORGE_ORIGIN = "http://127.0.0.1:14444";
const TOOLS_PATH_WITH_QUERY = "/tools?include_inactive=true&limit=0";
const UPSTREAM_TIMEOUT_MS = 20000;
const CATALOG_CACHE_TTL_MS = 30000;
const CATALOG_CACHE_LIMIT = 16;
const MAX_CUSTOM_PRESETS = 20;

const TOOL_ID_PATTERN = /^(?!\.\.?$)[A-Za-z0-9._:-]{1,128}$/;
const PRESET_NAME_PATTERN = /^[A-Za-z0-9 _-]{1,32}$/;
const PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PRESET_SERVER_PATTERN = /^[A-Za-z0-9._-]+$/;
const RESERVED_PRESET_IDS = new Set(["all", "code", "hardware", "research", "web", "minimal"]);

const directAgent = new Agent();
const toolsCatalogCache = new Map();
const customPresetsCache = new Map();
const localRegistryCache = new Map();

function statFileSafe(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

const TOKEN_ENV_KEYS = [
  "CONTEXTFORGE_TOKEN",
  "CONTEXTFORGE_API_TOKEN",
  "CONTEXTFORGE_BEARER_TOKEN",
  "MCP_CONTEXTFORGE_TOKEN",
  "MCPGATEWAY_TOKEN",
  "MCPGATEWAY_BEARER_TOKEN",
  "NATIVE_MCP_TOKEN",
  "NATIVE_MCP_BEARER_TOKEN",
];

const DEDICATED_ADMIN_ORIGIN_KEYS = ["NATIVE_MCP_ADMIN_ORIGIN", "ADMIN_ORIGIN"];

function getBaseHome() {
  return process.env.NATIVE_CONTROL_HOME?.trim() || os.homedir();
}

function getRevFilePath() {
  return process.env.MCP_TOOLS_REV_FILE?.trim() || path.join(getBaseHome(), ".9router", "mcp-tools.rev");
}

function getPresetsFilePath() {
  return process.env.MCP_PRESETS_PATH?.trim() || path.join(getBaseHome(), ".9router", "mcp-presets.json");
}

function getMcpServersFilePath() {
  return path.join(getBaseHome(), ".9router", "mcp-servers.json");
}

function getMcpProfilesFilePath() {
  return path.join(getBaseHome(), ".gemini", "config", "mcp.profiles.json");
}

function getControlStateFilePath() {
  return (
    process.env.NATIVE_CONTROL_STATE_PATH?.trim() ||
    path.join(getBaseHome(), ".9router", "control-state.json")
  );
}

function readCurrentRev() {
  try {
    return fs.readFileSync(getRevFilePath(), "utf8").trim();
  } catch {
    return "";
  }
}

function atomicWriteFile0600(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

function notifyToolsRevision() {
  try {
    atomicWriteFile0600(getRevFilePath(), `${Date.now()}\n`);
  } catch {}
}

function appendToolsRevisionEvent(server) {
  try {
    const revPath = getRevFilePath();
    let existing = "";
    try {
      existing = fs.readFileSync(revPath, "utf8");
      if (existing && !existing.endsWith("\n")) {
        existing += "\n";
      }
    } catch {}
    const entry = JSON.stringify({
      rev: Date.now(),
      event: "notifications/tools/list_changed",
      server,
    });
    atomicWriteFile0600(revPath, `${existing}${entry}\n`);
  } catch {}
}

function readLocalRegistry() {
  const serversPath = getMcpServersFilePath();
  const profilesPath = getMcpProfilesFilePath();
  const serversStat = statFileSafe(serversPath);
  const profilesStat = statFileSafe(profilesPath);
  const cacheKey = `${serversPath}|${profilesPath}`;
  const cached = localRegistryCache.get(cacheKey);
  if (
    cached &&
    cached.serversMtimeMs === (serversStat?.mtimeMs ?? null) &&
    cached.serversSize === (serversStat?.size ?? null) &&
    cached.profilesMtimeMs === (profilesStat?.mtimeMs ?? null) &&
    cached.profilesSize === (profilesStat?.size ?? null)
  ) {
    return cached.value;
  }

  const servers = [];
  if (serversStat) {
    try {
      const raw = fs.readFileSync(serversPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers)) {
        for (const [name, entry] of Object.entries(parsed.servers)) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const command = typeof entry.command === "string" ? redactSecrets(entry.command) : "";
          const args = Array.isArray(entry.args)
            ? entry.args.map((item) => redactSecrets(String(item)))
            : [];
          const envKeys =
            entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
              ? Object.keys(entry.env)
              : [];
          const enabled = entry.disabled !== true && entry.enabled !== false;
          servers.push({
            name,
            command,
            args,
            enabled,
            envKeys,
          });
        }
      }
    } catch {}
  }

  let profiles = {};
  if (profilesStat) {
    try {
      const raw = fs.readFileSync(profilesPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.profiles && typeof parsed.profiles === "object" && !Array.isArray(parsed.profiles)) {
        profiles = parsed.profiles;
      }
    } catch {}
  }

  const value = { servers, profiles };
  localRegistryCache.set(cacheKey, {
    serversMtimeMs: serversStat?.mtimeMs ?? null,
    serversSize: serversStat?.size ?? null,
    profilesMtimeMs: profilesStat?.mtimeMs ?? null,
    profilesSize: profilesStat?.size ?? null,
    value,
  });
  return value;
}

function updateControlStateActiveMcpServers(serverName, enabled) {
  try {
    const statePath = getControlStateFilePath();
    if (!fs.existsSync(statePath)) return;
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    if (!Array.isArray(parsed.activeMcpServers)) return;
    const current = parsed.activeMcpServers.filter((item) => typeof item === "string");
    const next = enabled
      ? current.includes(serverName)
        ? current
        : [...current, serverName]
      : current.filter((item) => item !== serverName);
    parsed.activeMcpServers = next;
    atomicWriteFile0600(statePath, `${JSON.stringify(parsed, null, 2)}\n`);
  } catch {}
}

function readCustomPresets() {
  const presetsPath = getPresetsFilePath();
  const stat = statFileSafe(presetsPath);
  if (!stat) {
    customPresetsCache.delete(presetsPath);
    return [];
  }
  const cached = customPresetsCache.get(presetsPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value.map((p) => ({ ...p, servers: [...p.servers] }));
  }

  try {
    const raw = fs.readFileSync(presetsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      customPresetsCache.set(presetsPath, { mtimeMs: stat.mtimeMs, size: stat.size, value: [] });
      return [];
    }
    const normalized = [];
    const seenIds = new Set();
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (typeof item.id !== "string" || !PRESET_ID_PATTERN.test(item.id)) continue;
      if (RESERVED_PRESET_IDS.has(item.id) || seenIds.has(item.id)) continue;
      if (typeof item.label !== "string") continue;
      const label = item.label.trim();
      if (!PRESET_NAME_PATTERN.test(label)) continue;
      if (!Array.isArray(item.servers) || item.servers.length === 0 || item.servers.length > 100) continue;
      const servers = [];
      const seenServers = new Set();
      let validServers = true;
      for (const s of item.servers) {
        if (typeof s !== "string" || !PRESET_SERVER_PATTERN.test(s)) {
          validServers = false;
          break;
        }
        if (!seenServers.has(s)) {
          seenServers.add(s);
          servers.push(s);
        }
      }
      if (!validServers || servers.length === 0) continue;
      seenIds.add(item.id);
      normalized.push({ id: item.id, label, servers });
      if (normalized.length >= MAX_CUSTOM_PRESETS) break;
    }
    customPresetsCache.set(presetsPath, { mtimeMs: stat.mtimeMs, size: stat.size, value: normalized });
    return normalized.map((p) => ({ ...p, servers: [...p.servers] }));
  } catch {
    return [];
  }
}

function writeCustomPresets(presets) {
  const presetsPath = getPresetsFilePath();
  atomicWriteFile0600(presetsPath, `${JSON.stringify(presets, null, 2)}\n`);
  customPresetsCache.delete(presetsPath);
}

function readServerContextForgeToken() {
  for (const key of TOKEN_ENV_KEYS) {
    const raw = process.env[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      const token = raw.trim();
      if (isWeakSecretValue(token, 12)) return null;
      if (/[\s\x00-\x1f\x7f]/.test(token)) return null;
      return token;
    }
  }
  return null;
}

async function authorizeMcpRequest(request, { requireWriteOrigin }) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth;

  const upstreamToken = readServerContextForgeToken();
  if (!upstreamToken) {
    return { ok: false, response: jsonResponse({ error: "Native MCP upstream token is not configured" }, 503) };
  }

  return { ok: true, settings: auth.settings, upstreamToken };
}

function shouldBypassCatalogCache(request) {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return true;
  try {
    const url = new URL(request.url);
    return url.searchParams.get("fresh") === "1";
  } catch {
    return false;
  }
}

function buildCatalogCacheKey(upstreamToken) {
  const tokenHash = crypto.createHash("sha256").update(upstreamToken).digest("hex");
  const upstreamUrl = `${CONTEXTFORGE_ORIGIN}${TOOLS_PATH_WITH_QUERY}`;
  const rev = readCurrentRev();
  return `${tokenHash}|${upstreamUrl}|${rev}`;
}

function normalizeToolRecord(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  if (typeof item.id !== "string" || !TOOL_ID_PATTERN.test(item.id.trim())) return null;
  if (typeof item.enabled !== "boolean") return null;
  const rawName = typeof item.name === "string" && item.name.trim()
    ? item.name.trim()
    : typeof item.displayName === "string" && item.displayName.trim()
      ? item.displayName.trim()
      : null;
  if (!rawName) return null;
  const rawServer = [item.gatewaySlug, item.gatewayName, item.federationSource]
    .find((v) => typeof v === "string" && v.trim().length > 0);
  const server = rawServer ? rawServer.trim().toLowerCase() : "other";
  const rawDesc = [item.description, item.originalDescription]
    .find((v) => typeof v === "string" && v.trim().length > 0);
  const description = rawDesc ? rawDesc.trim().slice(0, 180) : "";
  return {
    id: item.id.trim(),
    name: rawName,
    enabled: item.enabled,
    server,
    description,
  };
}

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
  }
  return true;
}

function parseExactPostPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;

  if (Object.prototype.hasOwnProperty.call(body, "action")) {
    if (body.action === "preset.save") {
      if (!hasExactKeys(body, ["action", "name", "servers"])) return null;
      if (typeof body.name !== "string") return null;
      const label = body.name.trim();
      if (!PRESET_NAME_PATTERN.test(label)) return null;
      const id = label
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
      if (!PRESET_ID_PATTERN.test(id) || RESERVED_PRESET_IDS.has(id)) return null;
      if (!Array.isArray(body.servers) || body.servers.length === 0 || body.servers.length > 100) {
        return null;
      }
      const seen = new Set();
      const servers = [];
      for (const item of body.servers) {
        if (typeof item !== "string" || !PRESET_SERVER_PATTERN.test(item)) return null;
        if (!seen.has(item)) {
          seen.add(item);
          servers.push(item);
        }
      }
      return { mode: "preset.save", id, label, servers };
    }

    if (body.action === "preset.delete") {
      if (!hasExactKeys(body, ["action", "id"])) return null;
      if (typeof body.id !== "string" || !PRESET_ID_PATTERN.test(body.id)) return null;
      return { mode: "preset.delete", id: body.id };
    }

    if (body.action === "registry.toggleServer") {
      if (!hasExactKeys(body, ["action", "serverName", "enabled"])) return null;
      if (typeof body.serverName !== "string") return null;
      const serverName = body.serverName.trim();
      if (
        !serverName ||
        serverName !== body.serverName ||
        serverName === "." ||
        serverName === ".." ||
        serverName.length > 128 ||
        !PRESET_SERVER_PATTERN.test(serverName)
      ) {
        return null;
      }
      if (typeof body.enabled !== "boolean") return null;
      return { mode: "registry.toggleServer", serverName, enabled: body.enabled };
    }

    return null;
  }

  const keys = Object.keys(body);
  if (keys.length !== 2) return null;
  if (!Object.prototype.hasOwnProperty.call(body, "enabled")) return null;
  if (typeof body.enabled !== "boolean") return null;

  if (Object.prototype.hasOwnProperty.call(body, "id")) {
    if (typeof body.id !== "string") return null;
    const id = body.id.trim();
    if (!id || id !== body.id || !TOOL_ID_PATTERN.test(id)) return null;
    return { mode: "single", id, enabled: body.enabled };
  }

  if (Object.prototype.hasOwnProperty.call(body, "ids")) {
    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 250) return null;
    const seen = new Set();
    const ids = [];
    for (const item of body.ids) {
      if (typeof item !== "string") return null;
      const id = item.trim();
      if (!id || id !== item || !TOOL_ID_PATTERN.test(id) || seen.has(id)) return null;
      seen.add(id);
      ids.push(id);
    }
    return { mode: "batch", ids, enabled: body.enabled };
  }

  return null;
}

function isTimeoutError(error) {
  return (
    error?.name === "TimeoutError" ||
    error?.name === "AbortError" ||
    error?.cause?.name === "TimeoutError" ||
    error?.cause?.name === "AbortError"
  );
}

async function readUpstreamJson(res) {
  try {
    return { ok: true, data: await res.json() };
  } catch (error) {
    if (isTimeoutError(error)) {
      return { ok: false, response: jsonResponse({ error: "Upstream ContextForge request timed out" }, 504) };
    }
    return { ok: false, response: jsonResponse({ error: "Invalid upstream response" }, 502) };
  }
}

async function callContextForge(pathnameWithQuery, { method, upstreamToken, expectedPathname }) {
  const url = new URL(pathnameWithQuery, CONTEXTFORGE_ORIGIN);
  if (
    url.origin !== CONTEXTFORGE_ORIGIN ||
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.port !== "14444" ||
    (expectedPathname && url.pathname !== expectedPathname)
  ) {
    return { ok: false, response: jsonResponse({ error: "Invalid upstream target" }, 502) };
  }

  let res;
  try {
    res = await undiciFetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${upstreamToken}`,
        Accept: "application/json",
      },
      dispatcher: directAgent,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      return { ok: false, response: jsonResponse({ error: "Upstream ContextForge request timed out" }, 504) };
    }
    return { ok: false, response: jsonResponse({ error: "Upstream ContextForge is unreachable" }, 502) };
  }

  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400) ||
    res.headers?.get?.("location")
  ) {
    return { ok: false, response: jsonResponse({ error: "Upstream redirect rejected" }, 502) };
  }

  return { ok: true, res };
}

export async function GET(request) {
  const auth = await authorizeMcpRequest(request, { requireWriteOrigin: false });
  if (!auth.ok) return auth.response;

  const bypassCache = shouldBypassCatalogCache(request);
  const cacheKey = bypassCache ? null : buildCatalogCacheKey(auth.upstreamToken);
  if (cacheKey) {
    const cached = toolsCatalogCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return jsonResponse({
        tools: cached.tools,
        customPresets: readCustomPresets(),
        localRegistry: readLocalRegistry(),
      }, 200);
    }
    if (cached) {
      toolsCatalogCache.delete(cacheKey);
    }
  }

  const upstream = await callContextForge(TOOLS_PATH_WITH_QUERY, {
    method: "GET",
    upstreamToken: auth.upstreamToken,
    expectedPathname: "/tools",
  });
  if (!upstream.ok) return upstream.response;

  if (!upstream.res.ok) {
    return jsonResponse({ error: "Upstream ContextForge request failed" }, 502);
  }

  const parsedBody = await readUpstreamJson(upstream.res);
  if (!parsedBody.ok) return parsedBody.response;
  const payload = parsedBody.data;

  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray(payload.tools)
      ? payload.tools
      : null;

  if (!rawList) {
    return jsonResponse({ error: "Invalid upstream tools list" }, 502);
  }

  const tools = [];
  for (const item of rawList) {
    const normalized = normalizeToolRecord(item);
    if (!normalized) {
      return jsonResponse({ error: "Invalid tool record from upstream" }, 502);
    }
    tools.push(normalized);
  }

  if (cacheKey) {
    if (toolsCatalogCache.size >= CATALOG_CACHE_LIMIT) {
      toolsCatalogCache.clear();
    }
    toolsCatalogCache.set(cacheKey, {
      tools,
      expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
    });
  }

  return jsonResponse({
    tools,
    customPresets: readCustomPresets(),
    localRegistry: readLocalRegistry(),
  }, 200);
}

async function toggleUpstreamTool(id, enabled, upstreamToken) {
  const activateParam = enabled ? "true" : "false";
  const expectedPathname = `/tools/${encodeURIComponent(id)}/state`;
  const upstreamPath = `${expectedPathname}?activate=${activateParam}`;

  const upstream = await callContextForge(upstreamPath, {
    method: "POST",
    upstreamToken,
    expectedPathname,
  });
  if (!upstream.ok) return { ok: false, response: upstream.response };

  if (upstream.res.status === 404) {
    return { ok: false, response: jsonResponse({ error: "Tool not found" }, 404) };
  }
  if (!upstream.res.ok) {
    return { ok: false, response: jsonResponse({ error: "Upstream ContextForge request failed" }, 502) };
  }

  const parsedBody = await readUpstreamJson(upstream.res);
  if (!parsedBody.ok) return { ok: false, response: parsedBody.response };
  const payload = parsedBody.data;

  const rawTool = payload && typeof payload === "object" && payload.tool && typeof payload.tool === "object"
    ? payload.tool
    : payload;

  const normalized = normalizeToolRecord(rawTool);
  if (!normalized || normalized.id !== id || normalized.enabled !== enabled) {
    return { ok: false, response: jsonResponse({ error: "Upstream state confirmation failed" }, 502) };
  }

  return { ok: true, tool: normalized };
}

export async function POST(request) {
  const auth = await authorizeMcpRequest(request, { requireWriteOrigin: true });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const parsed = parseExactPostPayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (parsed.mode === "preset.save") {
    const presets = readCustomPresets();
    const existingIndex = presets.findIndex((p) => p.id === parsed.id);
    if (existingIndex === -1 && presets.length >= MAX_CUSTOM_PRESETS) {
      return jsonResponse({ error: "Maximum custom presets limit reached" }, 400);
    }
    const nextPreset = { id: parsed.id, label: parsed.label, servers: parsed.servers };
    if (existingIndex === -1) {
      presets.push(nextPreset);
    } else {
      presets[existingIndex] = nextPreset;
    }
    try {
      writeCustomPresets(presets);
    } catch {
      return jsonResponse({ error: "Failed to save custom presets" }, 500);
    }
    return jsonResponse({ customPresets: presets }, 200);
  }

  if (parsed.mode === "preset.delete") {
    const presets = readCustomPresets();
    const nextPresets = presets.filter((p) => p.id !== parsed.id);
    if (nextPresets.length === presets.length) {
      return jsonResponse({ error: "Custom preset not found" }, 404);
    }
    try {
      writeCustomPresets(nextPresets);
    } catch {
      return jsonResponse({ error: "Failed to save custom presets" }, 500);
    }
    return jsonResponse({ customPresets: nextPresets }, 200);
  }

  if (parsed.mode === "registry.toggleServer") {
    const serversPath = getMcpServersFilePath();
    let rawServers;
    let serversDoc;
    try {
      rawServers = fs.readFileSync(serversPath, "utf8");
      serversDoc = JSON.parse(rawServers);
    } catch {
      return jsonResponse({ error: "MCP server not found" }, 404);
    }
    if (
      !serversDoc ||
      typeof serversDoc !== "object" ||
      Array.isArray(serversDoc) ||
      !serversDoc.servers ||
      typeof serversDoc.servers !== "object" ||
      Array.isArray(serversDoc.servers) ||
      !Object.prototype.hasOwnProperty.call(serversDoc.servers, parsed.serverName)
    ) {
      return jsonResponse({ error: "MCP server not found" }, 404);
    }

    const entry = serversDoc.servers[parsed.serverName];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return jsonResponse({ error: "Invalid MCP server entry" }, 500);
    }

    entry.disabled = !parsed.enabled;

    try {
      atomicWriteFile0600(`${serversPath}.bak`, rawServers);
      atomicWriteFile0600(serversPath, `${JSON.stringify(serversDoc, null, 2)}\n`);
    } catch {
      return jsonResponse({ error: "Failed to update MCP server registry" }, 500);
    }

    updateControlStateActiveMcpServers(parsed.serverName, parsed.enabled);
    localRegistryCache.clear();
    toolsCatalogCache.clear();
    appendToolsRevisionEvent(parsed.serverName);

    return jsonResponse({
      serverName: parsed.serverName,
      enabled: parsed.enabled,
      localRegistry: readLocalRegistry(),
    }, 200);
  }

  if (parsed.mode === "single") {
    const result = await toggleUpstreamTool(parsed.id, parsed.enabled, auth.upstreamToken);
    if (!result.ok) return result.response;
    toolsCatalogCache.clear();
    if (result.tool.enabled === parsed.enabled) {
      notifyToolsRevision();
    }
    return jsonResponse({
      id: result.tool.id,
      name: result.tool.name,
      enabled: result.tool.enabled,
      tool: result.tool,
    }, 200);
  }

  const concurrency = Math.min(8, parsed.ids.length);
  let cursor = 0;
  const updated = [];
  const failed = [];

  async function worker() {
    while (cursor < parsed.ids.length) {
      const id = parsed.ids[cursor++];
      const result = await toggleUpstreamTool(id, parsed.enabled, auth.upstreamToken);
      if (result.ok) {
        updated.push(result.tool);
      } else {
        failed.push(id);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (updated.length === 0 && failed.length > 0) {
    return jsonResponse({ error: "Upstream ContextForge batch request failed", updated, failed }, 502);
  }

  if (updated.length > 0) {
    toolsCatalogCache.clear();
    notifyToolsRevision();
  }

  return jsonResponse({
    enabled: parsed.enabled,
    updated,
    failed,
  }, 200);
}
