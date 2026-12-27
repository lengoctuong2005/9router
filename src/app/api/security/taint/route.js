import { getDashboardAuthSession, isJwtSecretStrong } from "@/lib/auth/dashboardSession";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  VALID_TAINT_FLAGS,
  approveDestructiveChallenge,
  attenuateCapabilityToken,
  buildAttestationReceipt as signToolReceipt,
  clearSessionTaint,
  createCanaryToken,
  detectCanaryLeak,
  enforceUntrustedBoundary,
  evaluateInformationFlow,
  getActiveCanaries,
  getPinnedOobPublicKey,
  getSessionTaint,
  joinSecurityLabels,
  mintCapabilityToken,
  recordSessionTaint,
  requestDestructiveApproval,
  revokeCapabilityToken,
  scanPromptHierarchyRisk,
  verifyAttestationReceipt as verifyToolReceipt,
  verifyCapabilityToken,
  verifyDestructiveChallenge,
} from "@/lib/security/taintGuard";
import { verifyTurnFstBarrier } from "open-sse/services/localDedupCache.js";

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
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !value.includes("\0")
  );
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidSecurityLabelInput(value) {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "integrity" && key !== "confidentiality") return false;
  }
  const validField = (v) =>
    v === undefined ||
    (typeof v === "number" && Number.isInteger(v)) ||
    isNonEmptyString(v, 64);
  return validField(value.integrity) && validField(value.confidentiality);
}

function isValidSinkInput(value) {
  if (typeof value === "string") return isNonEmptyString(value, 128);
  if (!isPlainObject(value)) return false;
  const allowed = new Set(["type", "kind", "name", "minIntegrity", "maxConfidentiality"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  for (const k of ["type", "kind", "name"]) {
    if (value[k] !== undefined && !isNonEmptyString(value[k], 128)) return false;
  }
  for (const k of ["minIntegrity", "maxConfidentiality"]) {
    if (
      value[k] !== undefined &&
      !(typeof value[k] === "number" && Number.isInteger(value[k])) &&
      !isNonEmptyString(value[k], 64)
    ) {
      return false;
    }
  }
  return true;
}

function isValidStringArray(value, maxItems = 100, maxItemLen = 512) {
  if (!Array.isArray(value) || value.length > maxItems) return false;
  for (const item of value) {
    if (!isNonEmptyString(item, maxItemLen)) return false;
  }
  return true;
}

function isValidFstEntry(entry) {
  if (typeof entry === "string") return isNonEmptyString(entry, 256);
  if (!isPlainObject(entry)) return false;
  return true;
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
        oobToken: body.oobToken ? body.oobToken.trim() : "",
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
    case "flow.check": {
      if (!hasAllowedKeys(body, ["action"], ["label", "labels", "sink"])) return null;
      if (body.label === undefined && body.labels === undefined) return null;
      if (body.label !== undefined && !isValidSecurityLabelInput(body.label)) return null;
      if (body.labels !== undefined) {
        if (!Array.isArray(body.labels) || body.labels.length === 0 || body.labels.length > 32) return null;
        if (body.labels.some((l) => !isValidSecurityLabelInput(l))) return null;
      }
      if (body.sink !== undefined && !isValidSinkInput(body.sink)) return null;
      return {
        action: body.action,
        label: body.label,
        labels: body.labels,
        sink: body.sink ?? {},
      };
    }
    case "cap.mint": {
      if (!hasAllowedKeys(body, ["action", "agentId"], ["allowedPaths", "allowedTools", "maxCalls", "ttlMs"])) {
        return null;
      }
      if (!isNonEmptyString(body.agentId, 128)) return null;
      if (body.allowedPaths !== undefined && !isValidStringArray(body.allowedPaths, 100, 512)) return null;
      if (body.allowedTools !== undefined && !isValidStringArray(body.allowedTools, 100, 128)) return null;
      if (
        body.maxCalls !== undefined &&
        (!Number.isInteger(body.maxCalls) || body.maxCalls <= 0 || body.maxCalls > 100_000)
      ) {
        return null;
      }
      if (
        body.ttlMs !== undefined &&
        (typeof body.ttlMs !== "number" || !Number.isFinite(body.ttlMs) || body.ttlMs <= 0 || body.ttlMs > 86_400_000)
      ) {
        return null;
      }
      return {
        action: body.action,
        agentId: body.agentId.trim(),
        allowedPaths: body.allowedPaths ?? [],
        allowedTools: body.allowedTools ?? [],
        maxCalls: body.maxCalls,
        ttlMs: body.ttlMs,
      };
    }
    case "cap.attenuate": {
      if (
        !hasAllowedKeys(
          body,
          ["action", "parentToken"],
          ["allowedPaths", "allowedTools", "maxCalls", "ttlMs"]
        )
      ) {
        return null;
      }
      if (!isNonEmptyString(body.parentToken, 16384)) return null;
      if (body.allowedPaths !== undefined && !isValidStringArray(body.allowedPaths, 100, 512)) return null;
      if (body.allowedTools !== undefined && !isValidStringArray(body.allowedTools, 100, 128)) return null;
      if (
        body.maxCalls !== undefined &&
        (!Number.isInteger(body.maxCalls) || body.maxCalls <= 0 || body.maxCalls > 100_000)
      ) {
        return null;
      }
      if (
        body.ttlMs !== undefined &&
        (typeof body.ttlMs !== "number" || !Number.isFinite(body.ttlMs) || body.ttlMs <= 0 || body.ttlMs > 86_400_000)
      ) {
        return null;
      }
      return {
        action: body.action,
        parentToken: body.parentToken.trim(),
        allowedPaths: body.allowedPaths,
        allowedTools: body.allowedTools,
        maxCalls: body.maxCalls,
        ttlMs: body.ttlMs,
      };
    }
    case "cap.verify": {
      if (!hasAllowedKeys(body, ["action", "token"], ["requestedPath", "requestedTool", "consume"])) {
        return null;
      }
      if (!isNonEmptyString(body.token, 16384)) return null;
      if (
        body.requestedPath !== undefined &&
        body.requestedPath !== null &&
        (typeof body.requestedPath !== "string" || body.requestedPath.length > 512 || body.requestedPath.includes("\0"))
      ) {
        return null;
      }
      if (
        body.requestedTool !== undefined &&
        body.requestedTool !== null &&
        (typeof body.requestedTool !== "string" || body.requestedTool.length > 128 || body.requestedTool.includes("\0"))
      ) {
        return null;
      }
      if (body.consume !== undefined && typeof body.consume !== "boolean") return null;
      return {
        action: body.action,
        token: body.token.trim(),
        requestedPath: body.requestedPath ?? undefined,
        requestedTool: body.requestedTool ?? undefined,
        consume: body.consume !== undefined ? body.consume : true,
      };
    }
    case "cap.revoke": {
      if (!hasAllowedKeys(body, ["action", "tokenId"], ["reason"])) return null;
      if (!isNonEmptyString(body.tokenId, 128)) return null;
      if (
        body.reason !== undefined &&
        (typeof body.reason !== "string" || body.reason.length > 240 || body.reason.includes("\0"))
      ) {
        return null;
      }
      return {
        action: body.action,
        tokenId: body.tokenId.trim(),
        reason: body.reason ?? "",
      };
    }
    case "receipt.sign": {
      if (
        !hasAllowedKeys(
          body,
          ["action", "requestHash", "modelId"],
          ["toolLogHash", "testOutcomeHash", "reviewerFamily", "authorFamily"]
        )
      ) {
        return null;
      }
      if (!isNonEmptyString(body.requestHash, 256)) return null;
      if (!isNonEmptyString(body.modelId, 256)) return null;
      for (const k of ["toolLogHash", "testOutcomeHash", "reviewerFamily", "authorFamily"]) {
        if (
          body[k] !== undefined &&
          (typeof body[k] !== "string" || body[k].length > 256 || body[k].includes("\0"))
        ) {
          return null;
        }
      }
      return {
        action: body.action,
        requestHash: body.requestHash.trim(),
        modelId: body.modelId.trim(),
        toolLogHash: body.toolLogHash ?? "",
        testOutcomeHash: body.testOutcomeHash ?? "",
        reviewerFamily: body.reviewerFamily ?? "",
        authorFamily: body.authorFamily ?? "",
      };
    }
    case "receipt.verify": {
      if (!hasAllowedKeys(body, ["action", "receipt"], ["requireDistinctFamily"])) return null;
      if (!isPlainObject(body.receipt)) return null;
      if (body.requireDistinctFamily !== undefined && typeof body.requireDistinctFamily !== "boolean") {
        return null;
      }
      return {
        action: body.action,
        receipt: body.receipt,
        requireDistinctFamily: body.requireDistinctFamily === true,
      };
    }
    case "fst.verify": {
      if (!hasAllowedKeys(body, ["action", "toolIntents", "toolReceipts"])) return null;
      if (!Array.isArray(body.toolIntents) || body.toolIntents.length > 500) return null;
      if (!Array.isArray(body.toolReceipts) || body.toolReceipts.length > 500) return null;
      if (body.toolIntents.some((item) => !isValidFstEntry(item))) return null;
      if (body.toolReceipts.some((item) => !isValidFstEntry(item))) return null;
      return {
        action: body.action,
        toolIntents: body.toolIntents,
        toolReceipts: body.toolReceipts,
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
        oobToken: parsed.oobToken,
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
    if (parsed.action === "flow.check") {
      let effectiveLabel;
      if (parsed.labels) {
        effectiveLabel = joinSecurityLabels(parsed.labels[0], parsed.labels[0]);
        for (let i = 1; i < parsed.labels.length; i += 1) {
          effectiveLabel = joinSecurityLabels(effectiveLabel, parsed.labels[i]);
        }
        if (parsed.label) {
          effectiveLabel = joinSecurityLabels(effectiveLabel, parsed.label);
        }
      } else {
        effectiveLabel = parsed.label;
      }
      const result = evaluateInformationFlow(effectiveLabel, parsed.sink);
      return jsonResponse({ ok: true, ...result }, 200);
    }
    if (parsed.action === "cap.mint") {
      const cap = mintCapabilityToken({
        agentId: parsed.agentId,
        allowedPaths: parsed.allowedPaths,
        allowedTools: parsed.allowedTools,
        ...(parsed.maxCalls !== undefined ? { maxCalls: parsed.maxCalls } : {}),
        ...(parsed.ttlMs !== undefined ? { ttlMs: parsed.ttlMs } : {}),
      });
      return jsonResponse({ ok: true, ...cap }, 200);
    }
    if (parsed.action === "cap.attenuate") {
      const cap = attenuateCapabilityToken(parsed.parentToken, {
        ...(parsed.allowedPaths !== undefined ? { allowedPaths: parsed.allowedPaths } : {}),
        ...(parsed.allowedTools !== undefined ? { allowedTools: parsed.allowedTools } : {}),
        ...(parsed.maxCalls !== undefined ? { maxCalls: parsed.maxCalls } : {}),
        ...(parsed.ttlMs !== undefined ? { ttlMs: parsed.ttlMs } : {}),
      });
      return jsonResponse({ ok: true, ...cap }, 200);
    }
    if (parsed.action === "cap.verify") {
      const result = verifyCapabilityToken({
        token: parsed.token,
        requestedPath: parsed.requestedPath,
        requestedTool: parsed.requestedTool,
        consume: parsed.consume,
      });
      return jsonResponse({ ok: true, ...result }, 200);
    }
    if (parsed.action === "cap.revoke") {
      const result = revokeCapabilityToken({
        tokenId: parsed.tokenId,
        reason: parsed.reason,
      });
      return jsonResponse({ ok: true, ...result }, 200);
    }
    if (parsed.action === "receipt.sign") {
      const receipt = signToolReceipt({
        requestHash: parsed.requestHash,
        modelId: parsed.modelId,
        toolLogHash: parsed.toolLogHash,
        testOutcomeHash: parsed.testOutcomeHash,
        reviewerFamily: parsed.reviewerFamily,
        authorFamily: parsed.authorFamily,
      });
      return jsonResponse({ ok: true, receipt }, 200);
    }
    if (parsed.action === "receipt.verify") {
      const result = verifyToolReceipt(parsed.receipt, undefined, {
        requireDistinctFamily: parsed.requireDistinctFamily,
      });
      return jsonResponse({ ok: true, ...result }, 200);
    }
    if (parsed.action === "fst.verify") {
      const result = verifyTurnFstBarrier({
        toolIntents: parsed.toolIntents,
        toolReceipts: parsed.toolReceipts,
      });
      return jsonResponse({ ok: true, ...result }, 200);
    }
    return jsonResponse({ error: "Unsupported action" }, 400);
  } catch (err) {
    if (err?.statusCode === 400) {
      return jsonResponse({ error: err.message || "Invalid request" }, 400);
    }
    if (err?.statusCode === 403) {
      return jsonResponse({ error: err.message || "Forbidden" }, 403);
    }
    if (err?.statusCode === 503) {
      return jsonResponse({ error: err.message || "Security store unavailable" }, 503);
    }
    return jsonResponse({ error: "Failed to process security taint action" }, 500);
  }
}
