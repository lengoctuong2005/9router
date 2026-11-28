import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { isChronosEnabled } from "@/lib/agents/agentBoard";
import { assessArenaReadiness, runSafeArenaComparison } from "@/sse/services/systemoneRouter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "FLIGHT_RECORDER_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const DISALLOWED_ARENA_FIELDS = [
  "messages",
  "transcript",
  "rawTranscript",
  "tools",
  "functions",
  "tool_calls",
  "toolCalls",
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

  const readiness = await assessArenaReadiness();
  return jsonResponse(readiness, 200);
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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  for (const field of DISALLOWED_ARENA_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined) {
      return jsonResponse(
        { error: `Raw transcripts and tool definitions (${field}) are not permitted in arena requests` },
        400
      );
    }
  }

  const result = await runSafeArenaComparison({
    prompt: body.prompt,
    models: body.models,
    timeoutMs: body.timeoutMs,
    maxTokens: body.maxTokens,
    consentEgress: body.consentEgress,
    signal: request.signal,
  });

  return jsonResponse(result, result.status || (result.ok ? 200 : 503));
}
