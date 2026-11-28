import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { clearActivity, readActivity } from "@/lib/activity/activityStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_ACTIVITY_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function isClearPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "action" && body.action === "activity.clear";
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url);
    const data = readActivity({
      kind: searchParams.get("kind") || "",
      source: searchParams.get("source") || "",
      status: searchParams.get("status") || "",
      q: searchParams.get("q") || "",
      limit: searchParams.get("limit") || undefined,
    });
    return jsonResponse(data, 200);
  } catch {
    return jsonResponse({ error: "Failed to read native activity" }, 500);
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

  if (!isClearPayload(rawBody)) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    const data = clearActivity();
    return jsonResponse(data, 200);
  } catch {
    return jsonResponse({ error: "Failed to clear native activity" }, 500);
  }
}
