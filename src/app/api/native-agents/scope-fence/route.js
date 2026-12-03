import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { checkScopeFence } from "@/lib/agents/scopeFence";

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
  if (!Array.isArray(body.allowedDirs) || body.allowedDirs.length === 0) {
    return jsonResponse({ error: "allowedDirs must be a non-empty array" }, 400);
  }

  try {
    return jsonResponse(checkScopeFence(body, { requireFence: true }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to check scope fence" }, 400);
  }
}
