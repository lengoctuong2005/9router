import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { clearTapEntries, getLatestTapEntries, replayTapEntry } from "@/lib/netTap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const limit = url.searchParams.get("limit");
  const pathPrefix = url.searchParams.get("pathPrefix") || "";
  return jsonResponse(getLatestTapEntries({ limit, pathPrefix }), 200);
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
    const result = await replayTapEntry({
      id: body?.id,
      targetUrl: body?.targetUrl,
      methodOverride: body?.method || "",
      timeoutMs: body?.timeoutMs,
    });
    return jsonResponse(result, 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Tap replay failed" }, 400);
  }
}

export async function DELETE(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  return jsonResponse(clearTapEntries(), 200);
}
