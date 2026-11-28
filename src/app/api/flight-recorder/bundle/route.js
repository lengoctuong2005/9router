import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getFlightRecorderBundle, isChronosEnabled } from "@/lib/agents/agentBoard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "FLIGHT_RECORDER_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  if (!isChronosEnabled()) {
    return jsonResponse(
      { error: "Chronos flight recorder is disabled", enabled: false, unavailable: true },
      503
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const sessionId = searchParams.get("sessionId");
    if (!sessionId || !sessionId.trim()) {
      return jsonResponse({ error: "sessionId is required" }, 400);
    }

    const bundle = await getFlightRecorderBundle({ sessionId });
    if (!bundle.exists) {
      return jsonResponse(
        {
          error: "Session not found",
          sessionId: bundle.sessionId,
          missingEvidence: bundle.missingEvidence,
        },
        404
      );
    }

    return jsonResponse(bundle, 200);
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to build flight recorder bundle" },
      status
    );
  }
}
