import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  getFlightRecorderTimeline,
  isChronosEnabled,
  listFlightRecorderSessions,
  recordChronosFeedback,
} from "@/lib/agents/agentBoard";
import { assessArenaReadiness } from "@/sse/services/systemoneRouter";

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
    const limitParam = searchParams.get("limit");
    const offsetParam = searchParams.get("offset");
    const pagination = {
      ...(limitParam !== null ? { limit: limitParam } : {}),
      ...(offsetParam !== null ? { offset: offsetParam } : {}),
    };

    if (!sessionId || !sessionId.trim()) {
      const data = await listFlightRecorderSessions(pagination);
      const arenaReadiness = await assessArenaReadiness();
      return jsonResponse(
        {
          ...data,
          arena: {
            available: arenaReadiness.available,
            endpoint: arenaReadiness.endpoint,
            readyCount: arenaReadiness.readyCount,
            distinctReadyModels: arenaReadiness.distinctReadyModels,
            models: arenaReadiness.models,
            reason: arenaReadiness.reason,
            code: arenaReadiness.code,
            verification: arenaReadiness.verification,
          },
          providers: arenaReadiness.providers,
        },
        200
      );
    }

    const timeline = await getFlightRecorderTimeline({
      sessionId,
      ...pagination,
    });
    if (!timeline.exists) {
      return jsonResponse(
        {
          error: "Session not found",
          sessionId: timeline.sessionId,
          missingEvidence: timeline.missingEvidence,
        },
        404
      );
    }

    return jsonResponse(
      {
        sessionId: timeline.sessionId,
        events: timeline.events,
        partial: timeline.partial,
        missingEvidence: timeline.missingEvidence,
        total: timeline.total,
        limit: timeline.limit,
        offset: timeline.offset,
        hasMore: timeline.hasMore,
      },
      200
    );
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to read flight recorder data" },
      status
    );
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

  if (!isChronosEnabled()) {
    return jsonResponse(
      { error: "Chronos flight recorder is disabled", enabled: false, unavailable: true },
      503
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !["sessionId", "model", "verifiedResult", "rewind", "taskContext"].includes(k))) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    const result = await recordChronosFeedback(body);
    return jsonResponse(result, 200);
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to record feedback" },
      status
    );
  }
}
