import { getDashboardAuthSession, isJwtSecretStrong } from "@/lib/auth/dashboardSession";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  VALID_TAINT_FLAGS,
  approveDestructiveChallenge,
  clearSessionTaint,
  createCanaryToken,
  detectCanaryLeak,
  enforceUntrustedBoundary,
  getActiveCanaries,
  getPinnedOobPublicKey,
  getSessionTaint,
  recordSessionTaint,
  requestDestructiveApproval,
  scanPromptHierarchyRisk,
  verifyDestructiveChallenge,
} from "@/lib/security/taintGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = ["SECURITY_TAINT_ADMIN_ORIGIN", "ADMIN_ORIGIN"];

function hasAllowedKeys(obj, requiredKeys, optionalKeys = []) {
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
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
    if (part.slice(0, eqIndex).trim() !== "auth_token") continue;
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

async function resolveAuthenticatedPrincipal(request, auth) {
  if (!isJwtSecretStrong()) return null;
  let session = auth?.session && auth.session.authenticated === true ? auth.session : null;
  if (!session) {
    const token = extractAuthCookieToken(request);
    if (token) {
      const verified = await getDashboardAuthSession(token);
      if (verified && verified.authenticated === true) {
        session = verified;
      }
    }
  }
  if (!session) return null;
  const principal = String(
    session.sub || session.userId || session.email || session.username || session.jti || ""
  ).trim();
  const actorSessionId = String(session.sessionId || session.jti || session.sub || "").trim();
  return {
    principal: principal || "dashboard-admin",
    actorSessionId,
  };
}

function isNonEmptyString(value, maxLen = 256) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

function parseTaintPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "taint.record": {
      if (!hasAllowedKeys(body, ["action", "sessionId", "flag"], ["source", "detail"])) return null;
      if (!isNonEmptyString(body.sessionId, 256)) return null;
      if (typeof body.flag !== "string" || !VALID_TAINT_FLAGS.has(body.flag)) return null;
      if (body.source !== undefined && (typeof body.source !== "string" || body.source.length > 120)) return null;
      if (body.detail !== undefined && (typeof body.detail !== "string" || body.detail.length > 512)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        flag: body.flag,
        source: body.source,
        detail: body.detail,
      };
    }
    case "taint.clear": {
      if (!hasAllowedKeys(body, ["action", "sessionId"])) return null;
      if (!isNonEmptyString(body.sessionId, 256)) return null;
      return { action: body.action, sessionId: body.sessionId.trim() };
    }
    case "canary.create": {
      if (!hasAllowedKeys(body, ["action", "sessionId"], ["label"])) return null;
      if (!isNonEmptyString(body.sessionId, 256)) return null;
      if (body.label !== undefined && (typeof body.label !== "string" || body.label.length > 120)) return null;
      return { action: body.action, sessionId: body.sessionId.trim(), label: body.label };
    }
    case "canary.scan": {
      if (!hasAllowedKeys(body, ["action", "sessionId", "text"])) return null;
      if (!isNonEmptyString(body.sessionId, 256)) return null;
      if (typeof body.text !== "string" || body.text.length > 65536) return null;
      return { action: body.action, sessionId: body.sessionId.trim(), text: body.text };
    }
    case "2fa.request": {
      if (!hasAllowedKeys(body, ["action", "sessionId", "targetAction"], ["target", "command", "commandHash", "cwd", "ttlMs"])) return null;
      if (!isNonEmptyString(body.sessionId, 256)) return null;
      if (!isNonEmptyString(body.targetAction, 120)) return null;
      if (body.target !== undefined && (typeof body.target !== "string" || body.target.length > 240)) return null;
      if (body.command !== undefined && (typeof body.command !== "string" || !body.command.trim() || body.command.length > 16384)) return null;
      if (body.commandHash !== undefined && (typeof body.commandHash !== "string" || !/^[a-f0-9]{64}$/i.test(body.commandHash.trim()))) return null;
      if (body.cwd !== undefined && (typeof body.cwd !== "string" || body.cwd.length > 512)) return null;
      const hasCmd = body.command !== undefined || body.commandHash !== undefined;
      const hasTarget = typeof body.target === "string" && body.target.trim().length > 0;
      if (hasCmd && !hasTarget && !isNonEmptyString(body.cwd, 512)) return null;
      if (
        body.ttlMs !== undefined &&
        (typeof body.ttlMs !== "number" || !Number.isFinite(body.ttlMs) || body.ttlMs <= 0)
      ) {
        return null;
      }
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        targetAction: body.targetAction.trim(),
        target: body.target,
        command: body.command,
        commandHash: body.commandHash ? body.commandHash.trim().toLowerCase() : undefined,
        cwd: body.cwd ? body.cwd.trim() : undefined,
        ttlMs: body.ttlMs,
      };
    }
    case "2fa.approve": {
      if (!hasAllowedKeys(body, ["action", "challengeId", "code"], ["approver", "oobSignature", "oobToken"])) {
        return null;
      }
      if (!isNonEmptyString(body.challengeId, 128)) return null;
      if (!isNonEmptyString(body.code, 32)) return null;
      if (body.approver !== undefined && (typeof body.approver !== "string" || body.approver.length > 120)) return null;
      if (
        body.oobSignature !== undefined &&
        (typeof body.oobSignature !== "string" || body.oobSignature.length > 1024)
      ) {
        return null;
      }
      if (body.oobToken !== undefined && (typeof body.oobToken !== "string" || body.oobToken.length > 256)) return null;
      return {
        action: body.action,
        challengeId: body.challengeId.trim(),
        code: body.code.trim(),
        approver: body.approver,
        oobSignature: body.oobSignature ? body.oobSignature.trim() : "",
      };
    }
    case "2fa.verify": {
      if (
        !hasAllowedKeys(
          body,
          ["action", "challengeId", "approvalToken"],
          ["sessionId", "targetAction", "target", "command", "commandHash", "cwd"]
        )
      ) {
        return null;
      }
      if (!isNonEmptyString(body.challengeId, 128)) return null;
      if (!isNonEmptyString(body.approvalToken, 256)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 256)) return null;
      if (body.targetAction !== undefined && !isNonEmptyString(body.targetAction, 120)) return null;
      if (body.target !== undefined && (typeof body.target !== "string" || body.target.length > 240)) return null;
      if (body.command !== undefined && (typeof body.command !== "string" || body.command.length > 16384)) return null;
      if (body.commandHash !== undefined && (typeof body.commandHash !== "string" || !/^[a-f0-9]{64}$/i.test(body.commandHash.trim()))) return null;
      if (body.cwd !== undefined && (typeof body.cwd !== "string" || body.cwd.length > 512)) return null;
      return {
        action: body.action,
        challengeId: body.challengeId.trim(),
        approvalToken: body.approvalToken.trim(),
        sessionId: body.sessionId ? body.sessionId.trim() : undefined,
        targetAction: body.targetAction ? body.targetAction.trim() : undefined,
        target: body.target,
        command: body.command ? body.command.trim() : undefined,
        commandHash: body.commandHash ? body.commandHash.trim().toLowerCase() : undefined,
        cwd: body.cwd ? body.cwd.trim() : undefined,
      };
    }
    case "guard.scan": {
      if (!hasAllowedKeys(body, ["action", "text"], ["source", "sessionId", "wrap"])) return null;
      if (typeof body.text !== "string" || body.text.length > 65536) return null;
      if (body.source !== undefined && (typeof body.source !== "string" || body.source.length > 120)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 256)) return null;
      if (body.wrap !== undefined && typeof body.wrap !== "boolean") return null;
      return {
        action: body.action,
        text: body.text,
        source: body.source,
        sessionId: body.sessionId ? body.sessionId.trim() : undefined,
        wrap: body.wrap === true,
      };
    }
    default:
      return null;
  }
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    let sessionId = "";
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      sessionId = (url.searchParams.get("sessionId") || "").trim();
    } catch {}

    if (!sessionId || sessionId.length > 256) {
      return jsonResponse({ error: "Valid sessionId query parameter is required" }, 400);
    }

    return jsonResponse(
      {
        sessionId,
        taint: getSessionTaint(sessionId),
        canaries: getActiveCanaries(sessionId),
      },
      200
    );
  } catch {
    return jsonResponse({ error: "Failed to read session taint state" }, 500);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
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

  const parsed = parseTaintPayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    if (parsed.action === "taint.record") {
      const taint = recordSessionTaint(parsed.sessionId, parsed.flag, {
        source: parsed.source,
        detail: parsed.detail,
      });
      return jsonResponse({ ok: true, taint }, 200);
    }
    if (parsed.action === "taint.clear") {
      const result = clearSessionTaint(parsed.sessionId);
      return jsonResponse({ ok: true, ...result }, 200);
    }
    if (parsed.action === "canary.create") {
      const canary = createCanaryToken(parsed.sessionId, { label: parsed.label });
      return jsonResponse({ ok: true, canary }, 200);
    }
    if (parsed.action === "canary.scan") {
      const result = detectCanaryLeak(parsed.sessionId, parsed.text);
      return jsonResponse({ ok: true, ...result, taint: getSessionTaint(parsed.sessionId) }, 200);
    }
    if (parsed.action === "2fa.request") {
      const challenge = requestDestructiveApproval({
        sessionId: parsed.sessionId,
        action: parsed.targetAction,
        target: parsed.target,
        command: parsed.command,
        commandHash: parsed.commandHash,
        cwd: parsed.cwd,
        ttlMs: parsed.ttlMs,
        strongMode: true,
      });
      const { code: _code, oobToken: _oobToken, ...publicChallenge } = challenge;
      return jsonResponse(
        {
          ok: true,
          challenge: {
            ...publicChallenge,
            oobChannel: "pinned_public_key",
            verifierConfigured: Boolean(getPinnedOobPublicKey()),
          },
        },
        200
      );
    }
    if (parsed.action === "2fa.approve") {
      const authHeader = String(request.headers?.get?.("authorization") || "").trim();
      if (/^Bearer\s+/i.test(authHeader)) {
        return jsonResponse({ approved: false, reason: "self_approval_forbidden" }, 403);
      }
      const verifiedPrincipal = await resolveAuthenticatedPrincipal(request, auth);
      if (!verifiedPrincipal) {
        return jsonResponse({ approved: false, reason: "authenticated_principal_required" }, 403);
      }
      const result = approveDestructiveChallenge({
        challengeId: parsed.challengeId,
        code: parsed.code,
        approver: parsed.approver,
        authenticatedPrincipal: verifiedPrincipal.principal,
        actorSessionId: verifiedPrincipal.actorSessionId,
        actorAuthType: "dashboard_cookie",
        oobSignature: parsed.oobSignature,
        strongMode: true,
      });
      const status = result.approved
        ? 200
        : result.reason === "oob_verifier_unavailable" || result.reason === "oob_store_unavailable"
          ? 503
          : result.reason === "self_approval_forbidden" ||
              result.reason === "authenticated_principal_required" ||
              result.reason === "oob_signature_required" ||
              result.reason === "invalid_oob_signature" ||
              result.reason === "oob_factor_required"
            ? 403
            : 400;
      return jsonResponse(result, status);
    }
    if (parsed.action === "2fa.verify") {
      const result = verifyDestructiveChallenge({
        challengeId: parsed.challengeId,
        approvalToken: parsed.approvalToken,
        sessionId: parsed.sessionId,
        action: parsed.targetAction,
        target: parsed.target,
        command: parsed.command,
        commandHash: parsed.commandHash,
        cwd: parsed.cwd,
        strongMode: true,
      });
      const status = result.valid ? 200 : result.reason === "oob_store_unavailable" ? 503 : 400;
      return jsonResponse(result, status);
    }
    if (parsed.action === "guard.scan") {
      if (parsed.wrap) {
        const result = enforceUntrustedBoundary(parsed.text, {
          source: parsed.source,
          sessionId: parsed.sessionId,
        });
        return jsonResponse({ ok: true, ...result }, 200);
      }
      const result = scanPromptHierarchyRisk(parsed.text, { source: parsed.source });
      return jsonResponse({ ok: true, ...result }, 200);
    }
    return jsonResponse({ error: "Unsupported action" }, 400);
  } catch (err) {
    if (err?.statusCode === 400) {
      return jsonResponse({ error: err.message || "Invalid request" }, 400);
    }
    if (err?.statusCode === 503) {
      return jsonResponse({ error: err.message || "Security store unavailable" }, 503);
    }
    return jsonResponse({ error: "Failed to process security taint action" }, 500);
  }
}
