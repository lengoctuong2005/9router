import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  claimResumedSession,
  listParkedSessions,
  parkSessionOnQuotaWall,
  reconcileQuotaReset,
} from "@/shared/services/quotaAutoPark";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url);
    const status = url.searchParams.get("status") || "";
    const provider = url.searchParams.get("provider") || "";
    const limit = url.searchParams.get("limit");
    return jsonResponse(await listParkedSessions({ status, provider, limit }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to list parked sessions" }, 400);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  try {
    if (body?.action === "reconcile") {
      return jsonResponse(await reconcileQuotaReset({
        provider: body.provider,
        connectionId: body.connectionId,
        quotaRecovered: body.quotaRecovered === true,
      }), 200);
    }
    if (body?.action === "claim") {
      return jsonResponse(await claimResumedSession({
        sessionId: body.sessionId,
      }), 200);
    }
    return jsonResponse(await parkSessionOnQuotaWall({
      sessionId: body?.sessionId,
      provider: body?.provider,
      comboId: body?.comboId,
      connectionId: body?.connectionId,
      reason: body?.reason,
      urgent: body?.urgent === true,
      touchedFiles: body?.touchedFiles,
      taskHint: body?.taskHint,
      resetAt: body?.resetAt,
      resumeGraceMs: body?.resumeGraceMs,
    }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to update quota park state" }, 400);
  }
}
