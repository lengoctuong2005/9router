import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";
import { getSettings, validateApiKey } from "@/lib/db/index.js";

const DEFAULT_DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_GUIDE_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);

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

function getExpectedServerPort() {
  const rawPort =
    process.env.NINEROUTER_ROLE === "control" && process.env.NINEROUTER_PUBLIC_PORT
      ? process.env.NINEROUTER_PUBLIC_PORT
      : process.env.PORT;
  return typeof rawPort === "string" && /^\d+$/.test(rawPort.trim()) ? rawPort.trim() : "20128";
}

function getAllowedLoopbackOrigins() {
  const port = getExpectedServerPort();
  return new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
}

export function isDirectLoopbackRequest(request) {
  if (!hasTrustedPeerHeaders(request)) return false;
  if (request.headers?.get?.("x-9r-via-proxy")) return false;
  const clientIp = request.headers?.get?.("x-9r-real-ip") || request.headers?.get?.("x-9r-client-ip");
  if (!isLoopbackIp(clientIp)) return false;

  const host = (request.headers?.get?.("host") || "").trim().toLowerCase();
  const port = getExpectedServerPort();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}` && host !== `[::1]:${port}`) {
    return false;
  }

  const secFetchSite = request.headers?.get?.("sec-fetch-site");
  if (typeof secFetchSite === "string" && secFetchSite.trim()) {
    const normalizedSite = secFetchSite.trim().toLowerCase();
    if (normalizedSite !== "same-origin" && normalizedSite !== "none") return false;
  }

  const originHeader = request.headers?.get?.("origin");
  if (typeof originHeader !== "string" || !originHeader.trim()) {
    return false;
  }
  const normalizedOrigin = originHeader.trim().replace(/\/+$/, "").toLowerCase();
  if (!getAllowedLoopbackOrigins().has(normalizedOrigin)) return false;

  return true;
}

export async function authorizeGuideReadOrHook(
  request,
  { dedicatedOriginKeys = DEFAULT_DEDICATED_ADMIN_ORIGIN_KEYS } = {}
) {
  const adminAuth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys,
  });
  if (adminAuth.ok) return { ok: true, settings: adminAuth.settings, isAdmin: true };

  if (!isDirectLoopbackRequest(request)) {
    return { ok: false, response: adminAuth.response };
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
    return { ok: true, settings: await getSettings(), isAdmin: false };
  }

  let settings;
  try {
    settings = await getSettings();
  } catch {
    return { ok: false, response: jsonResponse({ error: "Unable to verify authentication settings" }, 503) };
  }

  return { ok: true, settings, isAdmin: false };
}
