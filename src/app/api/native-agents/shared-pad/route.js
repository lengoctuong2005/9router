import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { padDelete, padGet, padSet } from "@/lib/agents/sharedPad";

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
    const repoRoot = url.searchParams.get("repoRoot") || undefined;
    const prefix = url.searchParams.get("prefix") || "";
    const limit = url.searchParams.get("limit");
    return jsonResponse(await padGet({ repoRoot, prefix, limit }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to read shared_pad" }, 400);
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
    if (body?.action === "delete") {
      return jsonResponse(await padDelete({
        repoRoot: body.repoRoot,
        key: body.key,
      }), 200);
    }
    return jsonResponse(await padSet({
      repoRoot: body?.repoRoot,
      key: body?.key,
      value: body?.value,
      sessionId: body?.sessionId,
      ttlMs: body?.ttlMs,
    }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to update shared_pad" }, 400);
  }
}
