import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { evaluateAgentActivity } from "@/lib/agents/silentSpinWatchdog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Request body must be a JSON object" }, 400);
  }

  if (body.action !== "evaluate") {
    return jsonResponse({ error: "Unsupported silent-spin action" }, 400);
  }

  if (body.events !== undefined && !Array.isArray(body.events)) {
    return jsonResponse({ error: "events must be an array" }, 400);
  }

  if (
    body.buildTestPatterns !== undefined &&
    (!Array.isArray(body.buildTestPatterns) ||
      body.buildTestPatterns.some((item) => typeof item !== "string"))
  ) {
    return jsonResponse({ error: "buildTestPatterns must be an array of strings" }, 400);
  }

  try {
    const result = evaluateAgentActivity({
      events: body.events,
      maxConsecutiveReads: body.maxConsecutiveReads,
      slowToolThresholdMs: body.slowToolThresholdMs,
      now: body.now,
      buildTestPatterns: body.buildTestPatterns,
    });
    return jsonResponse(result, 200);
  } catch (err) {
    return jsonResponse({ error: err?.message || "Failed to evaluate agent activity" }, 400);
  }
}
