import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  deleteDejaVuHint,
  listDejaVuHints,
  syncDejaVuHintsToRtk,
  upsertDejaVuHint,
} from "@/lib/knowledge/dejaVuHint";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_KNOWLEDGE_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const hints = listDejaVuHints();
    return jsonResponse({ hints }, 200);
  } catch {
    return jsonResponse({ error: "Failed to list deja-vu hints" }, 500);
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

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (!isPlainObject(body)) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const pattern = typeof body.pattern === "string" ? body.pattern.trim() : "";
  const cause = typeof body.cause === "string" ? body.cause.trim() : "";
  const fix = typeof body.fix === "string" ? body.fix.trim() : "";
  if (!pattern || !cause || !fix) {
    return jsonResponse({ error: "pattern, cause, and fix are required" }, 400);
  }

  try {
    const hint = upsertDejaVuHint({
      id: typeof body.id === "string" ? body.id : undefined,
      signatureHash: typeof body.signatureHash === "string" ? body.signatureHash : undefined,
      pattern,
      cause,
      fix,
    });
    syncDejaVuHintsToRtk();
    return jsonResponse({ hint }, 200);
  } catch {
    return jsonResponse({ error: "Failed to save deja-vu hint" }, 500);
  }
}

export async function DELETE(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  let targetId = "";
  try {
    const { searchParams } = new URL(request.url);
    targetId = (searchParams.get("id") || "").trim();
  } catch {}

  if (!targetId) {
    const mediaType = (request.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    if (mediaType === "application/json") {
      try {
        const body = await request.json();
        if (isPlainObject(body) && typeof body.id === "string") {
          targetId = body.id.trim();
        }
      } catch {
        return jsonResponse({ error: "Invalid request payload" }, 400);
      }
    }
  }

  if (!targetId) {
    return jsonResponse({ error: "id is required" }, 400);
  }

  try {
    const result = deleteDejaVuHint(targetId);
    if (!result.deleted) {
      return jsonResponse({ error: "Hint not found" }, 404);
    }
    syncDejaVuHintsToRtk();
    return jsonResponse(result, 200);
  } catch {
    return jsonResponse({ error: "Failed to delete deja-vu hint" }, 500);
  }
}
