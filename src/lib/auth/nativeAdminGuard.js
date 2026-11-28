import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { getSettings } from "@/lib/localDb";
import {
  PASSWORD_POLICY_VERSION,
  WEAK_SECRETS,
  getDashboardAuthSession,
  isJwtSecretStrong,
  isWeakSecretValue,
} from "@/lib/auth/dashboardSession";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";
import { isOidcConfigured } from "@/lib/auth/oidc";
import { isSamlConfigured } from "@/lib/auth/saml.js";

export const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

const BCRYPT_HASH_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const STRONG_HASH_MEMO_LIMIT = 16;
const FALLBACK_ADMIN_ORIGIN_KEYS = ["BASE_URL", "NEXT_PUBLIC_BASE_URL"];
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);

const strongHashMemo = new Map();

export function jsonResponse(body, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

function isExactHttpsOrigin(trimmed, parsed) {
  const normalized = trimmed.toLowerCase();
  const canonical = parsed.origin.toLowerCase();
  return normalized === canonical || (parsed.port === "" && normalized === `${canonical}:443`);
}

function parseHttpsOriginValue(raw) {
  try {
    const trimmed = raw.trim().replace(/\/+$/, "");
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    if (!isExactHttpsOrigin(trimmed, parsed)) return null;
    return {
      origin: parsed.origin.toLowerCase(),
      host: parsed.host.toLowerCase(),
      hasDefaultPort: parsed.port === "",
    };
  } catch {
    return null;
  }
}

function readConfiguredHttpsAdminOrigin(dedicatedOriginKeys) {
  for (const key of dedicatedOriginKeys) {
    const raw = process.env[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      return { configured: true, originConfig: parseHttpsOriginValue(raw) };
    }
  }
  for (const key of FALLBACK_ADMIN_ORIGIN_KEYS) {
    const raw = process.env[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      const parsed = parseHttpsOriginValue(raw);
      if (parsed) return { configured: true, originConfig: parsed };
    }
  }
  return { configured: false, originConfig: null };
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

function getExpectedServerPort() {
  const rawPort =
    process.env.NINEROUTER_ROLE === "control" && process.env.NINEROUTER_PUBLIC_PORT
      ? process.env.NINEROUTER_PUBLIC_PORT
      : process.env.PORT;
  return typeof rawPort === "string" && /^\d+$/.test(rawPort.trim()) ? rawPort.trim() : "20128";
}

function parseCandidateHost(candidate) {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || /[\s,@/?#\\]/.test(trimmed)) return null;
  try {
    const rawOrigin = `https://${trimmed}`;
    const parsed = new URL(rawOrigin);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    if (!isExactHttpsOrigin(rawOrigin, parsed)) return null;
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

function resolveAllowedLoopbackHttpOrigin(request) {
  if (!hasTrustedPeerHeaders(request)) return null;
  if (request.headers?.get?.("x-9r-proto")?.trim().toLowerCase() !== "http") return null;
  if (request.headers?.get?.("x-9r-via-proxy")) return null;
  if (!isLoopbackIp(request.headers?.get?.("x-9r-real-ip"))) return null;

  const hostHeader = request.headers?.get?.("host");
  const effectiveHost = parseCandidateHost(hostHeader);
  if (!effectiveHost) return null;

  const port = getExpectedServerPort();
  const allowedHosts = new Set([
    `localhost:${port}`,
    `127.0.0.1:${port}`,
    `[::1]:${port}`,
  ]);
  if (!allowedHosts.has(effectiveHost)) return null;

  return {
    origin: `http://${effectiveHost}`,
    host: effectiveHost,
  };
}

function extractAuthCookieToken(request) {
  const fromCookieStore = request?.cookies?.get?.("auth_token")?.value;
  if (typeof fromCookieStore === "string" && fromCookieStore.trim()) {
    return fromCookieStore.trim();
  }
  const cookieHeader = request?.headers?.get?.("cookie");
  if (typeof cookieHeader !== "string" || !cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const name = part.slice(0, eqIndex).trim();
    if (name !== "auth_token") continue;
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!rawValue) return null;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}

async function isStrongPasswordHash(hash) {
  if (typeof hash !== "string" || !BCRYPT_HASH_PATTERN.test(hash)) return false;
  if (strongHashMemo.has(hash)) return strongHashMemo.get(hash);
  for (const candidate of WEAK_SECRETS) {
    if (!candidate) continue;
    if (await bcrypt.compare(candidate, hash)) {
      if (strongHashMemo.size >= STRONG_HASH_MEMO_LIMIT) strongHashMemo.clear();
      strongHashMemo.set(hash, false);
      return false;
    }
  }
  if (strongHashMemo.size >= STRONG_HASH_MEMO_LIMIT) strongHashMemo.clear();
  strongHashMemo.set(hash, true);
  return true;
}

function hasStrongInitialPasswordEnv() {
  return !isWeakSecretValue(process.env.INITIAL_PASSWORD, 12);
}

async function hasStrongLoginConfiguration(settings) {
  if (!settings || settings.requireLogin === false) return false;
  if (!isJwtSecretStrong()) return false;

  const authMode = settings.authMode || "password";
  const ssoType = settings.ssoType || (authMode === "saml" ? "saml" : "oidc");

  if (authMode === "oidc" || (authMode === "sso" && ssoType === "oidc")) {
    return isOidcConfigured(settings);
  }
  if (authMode === "saml" || (authMode === "sso" && ssoType === "saml")) {
    return isSamlConfigured(settings);
  }

  if (settings.password) {
    if (settings.passwordPolicyVersion !== PASSWORD_POLICY_VERSION) return false;
    return await isStrongPasswordHash(settings.password);
  }
  return hasStrongInitialPasswordEnv();
}

function matchesHttpsAdminOrigin(request, adminConfig, requireWriteOrigin) {
  if (!hasTrustedPeerHeaders(request)) return false;
  if (request.headers?.get?.("x-9r-proto")?.trim().toLowerCase() !== "https") return false;

  const forwardedHost = request.headers?.get?.("x-9r-forwarded-host");
  const hostHeader = request.headers?.get?.("host");
  const effectiveHost = parseCandidateHost(
    forwardedHost && forwardedHost.trim() ? forwardedHost : hostHeader
  );
  if (!effectiveHost || effectiveHost !== adminConfig.host) return false;

  const secFetchSite = request.headers?.get?.("sec-fetch-site");
  if (secFetchSite) {
    const normalizedSite = secFetchSite.trim().toLowerCase();
    if (normalizedSite !== "same-origin" && normalizedSite !== "none") return false;
  }

  const originHeader = request.headers?.get?.("origin");
  const trimmedOrigin = typeof originHeader === "string" ? originHeader.trim() : "";
  if (requireWriteOrigin && !trimmedOrigin) return false;
  if (trimmedOrigin) {
    try {
      const parsedOrigin = new URL(trimmedOrigin);
      if (parsedOrigin.protocol !== "https:") return false;
      if (parsedOrigin.username || parsedOrigin.password || parsedOrigin.search || parsedOrigin.hash) {
        return false;
      }
      if (parsedOrigin.pathname !== "/" && parsedOrigin.pathname !== "") return false;
      if (parsedOrigin.origin.toLowerCase() !== adminConfig.origin) return false;
      if (!isExactHttpsOrigin(trimmedOrigin.replace(/\/+$/, ""), parsedOrigin)) return false;
    } catch {
      return false;
    }
  }

  const refererHeader = request.headers?.get?.("referer");
  const trimmedReferer = typeof refererHeader === "string" ? refererHeader.trim() : "";
  if (trimmedReferer) {
    try {
      const parsedReferer = new URL(trimmedReferer);
      if (parsedReferer.protocol !== "https:") return false;
      if (parsedReferer.origin.toLowerCase() !== adminConfig.origin) return false;
    } catch {
      return false;
    }
  }

  return true;
}

function matchesLoopbackHttpOrigin(request, localConfig, requireWriteOrigin) {
  const secFetchSite = request.headers?.get?.("sec-fetch-site");
  if (secFetchSite) {
    const normalizedSite = secFetchSite.trim().toLowerCase();
    if (normalizedSite !== "same-origin" && normalizedSite !== "none") return false;
  }

  const originHeader = request.headers?.get?.("origin");
  const trimmedOrigin = typeof originHeader === "string" ? originHeader.trim() : "";
  if (requireWriteOrigin && !trimmedOrigin) return false;
  if (trimmedOrigin) {
    try {
      const parsedOrigin = new URL(trimmedOrigin);
      if (parsedOrigin.protocol !== "http:") return false;
      if (parsedOrigin.username || parsedOrigin.password || parsedOrigin.search || parsedOrigin.hash) {
        return false;
      }
      if (parsedOrigin.pathname !== "/" && parsedOrigin.pathname !== "") return false;
      if (parsedOrigin.origin.toLowerCase() !== localConfig.origin) return false;
      if (trimmedOrigin.replace(/\/+$/, "").toLowerCase() !== localConfig.origin) return false;
    } catch {
      return false;
    }
  }

  const refererHeader = request.headers?.get?.("referer");
  const trimmedReferer = typeof refererHeader === "string" ? refererHeader.trim() : "";
  if (trimmedReferer) {
    try {
      const parsedReferer = new URL(trimmedReferer);
      if (parsedReferer.protocol !== "http:") return false;
      if (parsedReferer.origin.toLowerCase() !== localConfig.origin) return false;
    } catch {
      return false;
    }
  }

  return true;
}

async function verifyDashboardSessionCookie(token) {
  if (!token || typeof token !== "string") return null;
  if (!isJwtSecretStrong()) return null;
  const session = await getDashboardAuthSession(token);
  if (session && session.authenticated === true) return session;
  return null;
}

export async function authorizeAdminRequest(
  request,
  { requireWriteOrigin = false, dedicatedOriginKeys = ["ADMIN_ORIGIN"] } = {}
) {
  const { configured, originConfig } = readConfiguredHttpsAdminOrigin(dedicatedOriginKeys);
  let isDirectLoopback = false;
  if (configured) {
    if (!originConfig) {
      return { ok: false, response: jsonResponse({ error: "HTTPS admin origin is not configured" }, 403) };
    }
    if (!matchesHttpsAdminOrigin(request, originConfig, requireWriteOrigin)) {
      return { ok: false, response: jsonResponse({ error: "HTTPS admin origin required" }, 403) };
    }
  } else {
    const localConfig = resolveAllowedLoopbackHttpOrigin(request);
    if (!localConfig || !matchesLoopbackHttpOrigin(request, localConfig, requireWriteOrigin)) {
      return {
        ok: false,
        response: jsonResponse({ error: "Localhost HTTP or configured HTTPS admin origin required" }, 403),
      };
    }
    isDirectLoopback = true;
  }

  let settings;
  try {
    settings = await getSettings();
  } catch {
    return { ok: false, response: jsonResponse({ error: "Unable to verify authentication settings" }, 503) };
  }

  const allowUnauthenticatedLocal = isDirectLoopback && settings?.requireLogin === false;
  if (!allowUnauthenticatedLocal) {
    const authCookie = extractAuthCookieToken(request);
    if (!authCookie) {
      return { ok: false, response: jsonResponse({ error: "Dashboard authentication required" }, 401) };
    }

    const session = await verifyDashboardSessionCookie(authCookie);
    if (!session) {
      return { ok: false, response: jsonResponse({ error: "Invalid dashboard session" }, 401) };
    }

    if (!(await hasStrongLoginConfiguration(settings))) {
      return { ok: false, response: jsonResponse({ error: "Strong dashboard login configuration required" }, 403) };
    }
  }

  return { ok: true, settings };
}
