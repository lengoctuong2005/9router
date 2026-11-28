import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  VALID_TAINT_FLAGS,
  approveDestructiveChallenge,
  clearSessionTaint,
  createCanaryToken,
  detectCanaryLeak,
  enforceUntrustedBoundary,
  getActiveCanaries,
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
      if (!hasAllowedKeys(body, ["action", "sessionId", "targetAction"], ["target", "ttlMs"])) return null;
      if (!isNonEmptyString(body.sessionId, 256)) return null;
      if (!isNonEmptyString(body.targetAction, 120)) return null;
      if (body.target !== undefined && (typeof body.target !== "string" || body.target.length > 240)) return null;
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
        ttlMs: body.ttlMs,
      };
    }
    case "2fa.approve": {
      if (!hasAllowedKeys(body, ["action", "challengeId", "code"], ["approver"])) return null;
      if (!isNonEmptyString(body.challengeId, 128)) return null;
      if (!isNonEmptyString(body.code, 32)) return null;
      if (body.approver !== undefined && (typeof body.approver !== "string" || body.approver.length > 120)) return null;
      return {
        action: body.action,
        challengeId: body.challengeId.trim(),
        code: body.code.trim(),
        approver: body.approver,
      };
    }
    case "2fa.verify": {
      if (!hasAllowedKeys(body, ["action", "challengeId", "approvalToken"], ["sessionId"])) return null;
      if (!isNonEmptyString(body.challengeId, 128)) return null;
      if (!isNonEmptyString(body.approvalToken, 256)) return null;
      if (body.sessionId !== undefined && !isNonEmptyString(body.sessionId, 256)) return null;
      return {
        action: body.action,
        challengeId: body.challengeId.trim(),
        approvalToken: body.approvalToken.trim(),
        sessionId: body.sessionId ? body.sessionId.trim() : undefined,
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
        ttlMs: parsed.ttlMs,
      });
      return jsonResponse({ ok: true, challenge }, 200);
    }
    if (parsed.action === "2fa.approve") {
      const result = approveDestructiveChallenge({
        challengeId: parsed.challengeId,
        code: parsed.code,
        approver: parsed.approver,
      });
      return jsonResponse(result, result.approved ? 200 : 400);
    }
    if (parsed.action === "2fa.verify") {
      const result = verifyDestructiveChallenge({
        challengeId: parsed.challengeId,
        approvalToken: parsed.approvalToken,
        sessionId: parsed.sessionId,
      });
      return jsonResponse(result, result.valid ? 200 : 400);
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
    return jsonResponse({ error: "Failed to process security taint action" }, 500);
  }
}
