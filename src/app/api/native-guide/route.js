import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";
import { getDataDir } from "@/lib/dataDir.js";
import { getSettings, validateApiKey } from "@/lib/db/index.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import {
  getGuideStatus,
  listKnowledgeItems,
  loadCompactionCheckpoints,
  readAssetContent,
  redactSecrets,
  routePromptContext,
  saveCompactionCheckpoint,
} from "@/lib/knowledge/knowledgeBroker";
import {
  SMART_MODES,
  getKeyProfiles,
  getSessionProfiles,
  setKeyProfile,
  setSessionMode,
} from "@/lib/control/controlRegistry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_GUIDE_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const CLI_TOKEN_SALT = "9r-cli-auth";
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);
const READ_ONLY_HOOK_ACTIONS = new Set([
  "status",
  "route",
  "btw",
  "search",
  "read_asset",
  "handoff.build",
]);
let cachedCliToken = null;
const ROUTE_ALLOWED_KEYS = new Set(["action", "prompt", "cwd", "sessionKey", "keyId", "maxTokens", "harness"]);
const READ_ASSET_ALLOWED_KEYS = new Set(["action", "type", "id", "offset", "maxChars"]);
const SEARCH_ALLOWED_KEYS = new Set(["action", "tab", "q", "query", "category", "status", "limit", "offset"]);
const CHECKPOINT_ALLOWED_KEYS = new Set(["action", "sessionKey", "cwd", "summary", "nextSteps", "blockers", "modeId", "harness"]);
const HANDOFF_BUILD_ALLOWED_KEYS = new Set(["action", "sessionKey", "goal", "cwd", "files"]);
const KEY_PROFILE_ALLOWED_KEYS = new Set(["defaultMode", "allowedMcpPresets", "memoryNamespace", "role"]);

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
  }
  return true;
}

function hasOnlyAllowedKeys(obj, allowedKeys) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
}

function isLoopbackIp(rawIp) {
  if (typeof rawIp !== "string" || !rawIp.trim()) return false;
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    if (end === -1) return false;
    ip = ip.slice(1, end);
  }
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return LOOPBACK_IPS.has(ip);
}

function getAllowedLoopbackPorts() {
  const ports = new Set();
  for (const rawPort of [process.env.PORT, process.env.NINEROUTER_PUBLIC_PORT]) {
    if (typeof rawPort === "string" && /^\d+$/.test(rawPort.trim())) {
      ports.add(rawPort.trim());
    }
  }
  if (ports.size === 0) ports.add("20128");
  return ports;
}

function getAllowedLoopbackOrigins() {
  const origins = new Set();
  for (const port of getAllowedLoopbackPorts()) {
    origins.add(`http://127.0.0.1:${port}`);
    origins.add(`http://localhost:${port}`);
    origins.add(`http://[::1]:${port}`);
  }
  return origins;
}

function isDirectLoopbackRequest(request, { requireOrigin = true } = {}) {
  if (!hasTrustedPeerHeaders(request)) return false;
  if (request.headers?.get?.("x-9r-via-proxy")) return false;
  const clientIp = request.headers?.get?.("x-9r-real-ip") || request.headers?.get?.("x-9r-client-ip");
  if (!isLoopbackIp(clientIp)) return false;

  const host = (request.headers?.get?.("host") || "").trim().toLowerCase();
  let hostMatches = false;
  for (const port of getAllowedLoopbackPorts()) {
    if (host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`) {
      hostMatches = true;
      break;
    }
  }
  if (!hostMatches) return false;

  const secFetchSite = request.headers?.get?.("sec-fetch-site");
  if (typeof secFetchSite === "string" && secFetchSite.trim()) {
    const normalizedSite = secFetchSite.trim().toLowerCase();
    if (normalizedSite !== "same-origin" && normalizedSite !== "none") return false;
  }

  const originHeader = request.headers?.get?.("origin");
  if (typeof originHeader === "string" && originHeader.trim()) {
    const normalizedOrigin = originHeader.trim().replace(/\/+$/, "").toLowerCase();
    if (!getAllowedLoopbackOrigins().has(normalizedOrigin)) return false;
  } else if (requireOrigin) {
    return false;
  }

  return true;
}

function ensureCliTokenFile(token) {
  if (!token) return;
  try {
    const dir = getDataDir();
    const tokenPath = path.join(dir, ".cli-token");
    let existing = "";
    try {
      existing = fs.readFileSync(tokenPath, "utf8").trim();
    } catch {}
    if (existing === token) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(dir, `.cli-token.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmpPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {}
    fs.renameSync(tmpPath, tokenPath);
  } catch {}
}

async function getCliToken() {
  if (!cachedCliToken) cachedCliToken = await getConsistentMachineId(CLI_TOKEN_SALT);
  ensureCliTokenFile(cachedCliToken);
  return cachedCliToken;
}

async function hasValidLocalCliToken(request) {
  const token = request.headers?.get?.(CLI_TOKEN_HEADER);
  if (typeof token !== "string" || !token.trim()) return false;
  const expected = await getCliToken();
  if (!expected) return false;
  const a = crypto.createHash("sha256").update(token.trim()).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

async function authorizeLoopbackTokenOrKey(request, adminAuth) {
  if (!isDirectLoopbackRequest(request, { requireOrigin: false })) {
    return { ok: false, response: adminAuth.response };
  }

  if (await hasValidLocalCliToken(request)) {
    return { ok: true, settings: await getSettings().catch(() => ({})) };
  }

  const authHeader = request.headers?.get?.("authorization") || "";
  if (authHeader) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) {
      return { ok: false, response: jsonResponse({ error: "Invalid authorization header" }, 401) };
    }
    const validKey = await validateApiKey(match[1]);
    if (!validKey) {
      return { ok: false, response: jsonResponse({ error: "Invalid API key" }, 401) };
    }
    return { ok: true, settings: await getSettings() };
  }

  return null;
}

async function authorizeGuideReadOrHook(request) {
  const adminAuth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (adminAuth.ok) return { ok: true, settings: adminAuth.settings };

  const tokenAuth = await authorizeLoopbackTokenOrKey(request, adminAuth);
  if (tokenAuth) return tokenAuth;

  if (!isDirectLoopbackRequest(request, { requireOrigin: true })) {
    return { ok: false, response: adminAuth.response };
  }

  let settings;
  try {
    settings = await getSettings();
  } catch {
    return { ok: false, response: jsonResponse({ error: "Unable to verify authentication settings" }, 503) };
  }

  if (settings?.requireLogin !== false) {
    return { ok: false, response: adminAuth.response };
  }

  return { ok: true, settings };
}

async function authorizeGuideWriteHook(request) {
  const adminAuth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (adminAuth.ok) return { ok: true, settings: adminAuth.settings };

  const tokenAuth = await authorizeLoopbackTokenOrKey(request, adminAuth);
  if (tokenAuth) return tokenAuth;

  return { ok: false, response: adminAuth.response };
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function parseGuidePayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "status": {
      if (!hasExactKeys(body, ["action"])) return null;
      return { action: "status" };
    }
    case "route":
    case "btw": {
      if (!hasOnlyAllowedKeys(body, ROUTE_ALLOWED_KEYS)) return null;
      if (typeof body.prompt !== "string" || body.prompt.length > 4000) return null;
      if (body.cwd !== undefined && (typeof body.cwd !== "string" || body.cwd.length > 512 || body.cwd.includes("\0"))) {
        return null;
      }
      if (body.sessionKey !== undefined && (typeof body.sessionKey !== "string" || body.sessionKey.length > 128)) {
        return null;
      }
      if (body.keyId !== undefined && (typeof body.keyId !== "string" || body.keyId.length > 128)) {
        return null;
      }
      if (body.harness !== undefined && body.harness !== "claude" && body.harness !== "gemini") {
        return null;
      }
      const maxTokens = clampInt(body.maxTokens, 100, 900, 450);
      if (maxTokens === null) return null;
      return {
        action: body.action,
        prompt: body.prompt,
        cwd: body.cwd || "",
        sessionKey: body.sessionKey || "",
        keyId: body.keyId || "",
        maxTokens,
        harness: body.harness || "claude",
      };
    }
    case "search":
    case "search_knowledge": {
      if (!hasOnlyAllowedKeys(body, SEARCH_ALLOWED_KEYS)) return null;
      if (body.tab !== undefined && (typeof body.tab !== "string" || body.tab.length > 64)) return null;
      const rawQuery = body.q !== undefined ? body.q : body.query;
      if (rawQuery !== undefined && (typeof rawQuery !== "string" || rawQuery.length > 256)) return null;
      if (body.category !== undefined && (typeof body.category !== "string" || body.category.length > 64)) return null;
      if (body.status !== undefined && (typeof body.status !== "string" || body.status.length > 64)) return null;
      const limit = clampInt(body.limit, 1, 200, 50);
      const offset = clampInt(body.offset, 0, 10000, 0);
      if (limit === null || offset === null) return null;
      return {
        action: "search",
        tab: body.tab || "all",
        q: rawQuery || "",
        category: body.category || "",
        status: body.status || "",
        limit,
        offset,
      };
    }
    case "read_asset": {
      if (!hasOnlyAllowedKeys(body, READ_ASSET_ALLOWED_KEYS)) return null;
      if (typeof body.type !== "string" || !body.type.trim() || body.type.length > 64) return null;
      if (typeof body.id !== "string" || !body.id.trim() || body.id.length > 256 || body.id.includes("\0")) {
        return null;
      }
      const offset = clampInt(body.offset, 0, 1000000, 0);
      const maxChars = clampInt(body.maxChars, 512, 65536, 8192);
      if (offset === null || maxChars === null) return null;
      return {
        action: body.action,
        type: body.type.trim(),
        id: body.id.trim(),
        offset,
        maxChars,
      };
    }
    case "checkpoint.save": {
      if (!hasOnlyAllowedKeys(body, CHECKPOINT_ALLOWED_KEYS)) return null;
      if (body.sessionKey !== undefined && (typeof body.sessionKey !== "string" || body.sessionKey.length > 128)) {
        return null;
      }
      if (body.cwd !== undefined && (typeof body.cwd !== "string" || body.cwd.length > 512 || body.cwd.includes("\0"))) {
        return null;
      }
      if (body.summary !== undefined && (typeof body.summary !== "string" || body.summary.length > 4000)) {
        return null;
      }
      if (body.nextSteps !== undefined && typeof body.nextSteps !== "string" && !Array.isArray(body.nextSteps)) {
        return null;
      }
      if (body.blockers !== undefined && typeof body.blockers !== "string" && !Array.isArray(body.blockers)) {
        return null;
      }
      if (body.modeId !== undefined && body.modeId !== null && (typeof body.modeId !== "string" || body.modeId.length > 64)) {
        return null;
      }
      if (body.harness !== undefined && body.harness !== "claude" && body.harness !== "gemini") {
        return null;
      }
      return {
        action: body.action,
        sessionKey: body.sessionKey || "",
        cwd: body.cwd || "",
        summary: body.summary || "",
        nextSteps: body.nextSteps,
        blockers: body.blockers,
        modeId: body.modeId ?? null,
        harness: body.harness || "claude",
      };
    }
    case "handoff.build": {
      if (!hasOnlyAllowedKeys(body, HANDOFF_BUILD_ALLOWED_KEYS)) return null;
      if (
        typeof body.sessionKey !== "string" ||
        !body.sessionKey.trim() ||
        body.sessionKey.length > 128 ||
        body.sessionKey.includes("\0")
      ) {
        return null;
      }
      if (typeof body.goal !== "string" || !body.goal.trim() || body.goal.length > 2000) {
        return null;
      }
      if (body.cwd !== undefined && (typeof body.cwd !== "string" || body.cwd.length > 512 || body.cwd.includes("\0"))) {
        return null;
      }
      if (body.files !== undefined) {
        if (!Array.isArray(body.files) || body.files.length > 30) return null;
        for (const file of body.files) {
          if (typeof file !== "string" || !file.trim() || file.length > 512 || file.includes("\0")) {
            return null;
          }
        }
      }
      return {
        action: body.action,
        sessionKey: body.sessionKey.trim(),
        goal: body.goal.trim(),
        cwd: body.cwd ? body.cwd.trim() : "",
        files: Array.isArray(body.files) ? body.files.map((file) => file.trim()) : [],
      };
    }
    case "session.setMode": {
      if (!hasExactKeys(body, ["action", "sessionKey", "modeId"])) return null;
      if (typeof body.sessionKey !== "string" || !body.sessionKey.trim() || body.sessionKey.length > 128) {
        return null;
      }
      const validMode =
        body.modeId === null ||
        body.modeId === "auto" ||
        (typeof body.modeId === "string" && SMART_MODES.some((m) => m.id === body.modeId));
      if (!validMode) return null;
      return {
        action: body.action,
        sessionKey: body.sessionKey.trim(),
        modeId: body.modeId === "auto" ? null : body.modeId,
      };
    }
    case "keyProfile.set": {
      if (!hasExactKeys(body, ["action", "keyId", "profile"])) return null;
      if (typeof body.keyId !== "string" || !body.keyId.trim() || body.keyId.length > 128) return null;
      if (
        body.profile !== null &&
        (!body.profile || typeof body.profile !== "object" || Array.isArray(body.profile) || !hasOnlyAllowedKeys(body.profile, KEY_PROFILE_ALLOWED_KEYS))
      ) {
        return null;
      }
      return {
        action: body.action,
        keyId: body.keyId.trim(),
        profile: body.profile,
      };
    }
    default:
      return null;
  }
}

function sanitizeText(value) {
  const str = String(value || "");
  return typeof redactSecrets === "function" ? redactSecrets(str) : str;
}

function buildHandoffDraft({ sessionKey, goal, cwd, files, checkpoint }) {
  const safeGoal = sanitizeText(goal).trim();
  const effCwd = cwd || (checkpoint && typeof checkpoint.cwd === "string" ? checkpoint.cwd : "");
  const safeCwd = effCwd ? sanitizeText(effCwd).trim() : "";
  const safeFiles = files.map((file) => sanitizeText(file).trim()).filter(Boolean);

  const sections = [`Session: ${sanitizeText(sessionKey).trim()}`, `Goal: ${safeGoal}`];
  if (safeCwd) {
    sections.push(`CWD: ${safeCwd}`);
  }
  if (checkpoint && typeof checkpoint === "object") {
    const ckptLines = [];
    if (checkpoint.summary) ckptLines.push(`Summary: ${sanitizeText(checkpoint.summary).trim()}`);
    if (checkpoint.modeId) ckptLines.push(`Mode: ${sanitizeText(checkpoint.modeId).trim()}`);
    if (Array.isArray(checkpoint.nextSteps) && checkpoint.nextSteps.length > 0) {
      ckptLines.push(`Next steps: ${checkpoint.nextSteps.map((s) => sanitizeText(s).trim()).filter(Boolean).join("; ")}`);
    }
    if (Array.isArray(checkpoint.blockers) && checkpoint.blockers.length > 0) {
      ckptLines.push(`Blockers: ${checkpoint.blockers.map((s) => sanitizeText(s).trim()).filter(Boolean).join("; ")}`);
    }
    if (ckptLines.length > 0) {
      sections.push(`Checkpoint:\n${ckptLines.join("\n")}`);
    }
  }
  if (safeFiles.length > 0) {
    sections.push(`Files:\n${safeFiles.map((file) => `- ${file}`).join("\n")}`);
  }

  const draftPrompt = sections.join("\n\n");
  const estTokens = Math.ceil(Buffer.byteLength(draftPrompt, "utf8") / 4);
  return {
    draftPrompt,
    checkpoint: checkpoint || null,
    files: safeFiles,
    estTokens,
  };
}

export async function GET(request) {
  await getCliToken().catch(() => {});
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const [status, sessionProfiles, keyProfiles] = await Promise.all([
      getGuideStatus(),
      getSessionProfiles(),
      getKeyProfiles(),
    ]);
    return jsonResponse({ status, sessionProfiles, keyProfiles }, 200);
  } catch (err) {
    const status = err?.statusCode || err?.status;
    if (status === 400 || status === 403 || status === 404 || status === 422) {
      return jsonResponse({ error: err.message || "Request error" }, status);
    }
    return jsonResponse({ error: "Failed to read native guide status" }, 500);
  }
}

export async function POST(request) {
  await getCliToken().catch(() => {});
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

  const parsed = parseGuidePayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const auth = READ_ONLY_HOOK_ACTIONS.has(parsed.action)
    ? await authorizeGuideReadOrHook(request)
    : parsed.action === "checkpoint.save"
      ? await authorizeGuideWriteHook(request)
      : await authorizeAdminRequest(request, {
          requireWriteOrigin: true,
          dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
        });
  if (!auth.ok) return auth.response;

  try {
    if (parsed.action === "status") {
      return jsonResponse({ status: await getGuideStatus() }, 200);
    }

    if (parsed.action === "route" || parsed.action === "btw") {
      const ephemeral = parsed.action === "btw";
      const result = await routePromptContext({
        prompt: parsed.prompt,
        cwd: parsed.cwd,
        sessionKey: parsed.sessionKey,
        keyId: parsed.keyId,
        maxTokens: parsed.maxTokens,
        harness: parsed.harness,
        ...(ephemeral ? { ephemeral: true } : {}),
      });
      return jsonResponse(ephemeral ? { ephemeral: true, ...result } : result, 200);
    }

    if (parsed.action === "search") {
      const result = await listKnowledgeItems({
        tab: parsed.tab,
        q: parsed.q,
        category: parsed.category,
        status: parsed.status,
        limit: parsed.limit,
        offset: parsed.offset,
      });
      return jsonResponse(result, 200);
    }

    if (parsed.action === "read_asset") {
      const asset = await readAssetContent(parsed.type, parsed.id, {
        offset: parsed.offset,
        maxChars: parsed.maxChars,
      });
      if (!asset) return jsonResponse({ error: "Asset not found" }, 404);
      return jsonResponse(asset, 200);
    }

    if (parsed.action === "checkpoint.save") {
      const result = await saveCompactionCheckpoint({
        sessionKey: parsed.sessionKey,
        cwd: parsed.cwd,
        summary: parsed.summary,
        nextSteps: parsed.nextSteps,
        blockers: parsed.blockers,
        modeId: parsed.modeId,
        harness: parsed.harness,
      });
      return jsonResponse(result, 200);
    }

    if (parsed.action === "handoff.build") {
      const checkpoints = await loadCompactionCheckpoints();
      const checkpoint =
        checkpoints &&
        typeof checkpoints === "object" &&
        Object.prototype.hasOwnProperty.call(checkpoints, parsed.sessionKey)
          ? checkpoints[parsed.sessionKey]
          : null;
      const handoff = buildHandoffDraft({
        sessionKey: parsed.sessionKey,
        goal: parsed.goal,
        cwd: parsed.cwd,
        files: parsed.files,
        checkpoint,
      });
      return jsonResponse(handoff, 200);
    }

    if (parsed.action === "session.setMode") {
      const result = await setSessionMode(parsed.sessionKey, parsed.modeId);
      return jsonResponse({ result, sessionProfiles: await getSessionProfiles() }, 200);
    }

    if (parsed.action === "keyProfile.set") {
      const result = await setKeyProfile(parsed.keyId, parsed.profile);
      return jsonResponse({ result, keyProfiles: await getKeyProfiles() }, 200);
    }

    return jsonResponse({ error: "Invalid request payload" }, 400);
  } catch (err) {
    const status = err?.statusCode || err?.status;
    if (status === 400 || status === 403 || status === 404 || status === 422) {
      return jsonResponse({ error: err.message || "Request error" }, status);
    }
    return jsonResponse({ error: "Failed to process native guide request" }, 500);
  }
}
