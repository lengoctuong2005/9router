import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getTokenAutopsyReport } from "@/lib/db/repos/requestDetailsRepo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
  });
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url, "http://127.0.0.1");
    const sessionId = searchParams.get("sessionId") || undefined;
    const rawLimit = Number.parseInt(searchParams.get("limit") || "100", 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, rawLimit)) : 100;
    const report = await getTokenAutopsyReport({ sessionId, limit });
    return jsonResponse(report, 200);
  } catch {
    return jsonResponse({ error: "Failed to build token autopsy report" }, 500);
  }
}
