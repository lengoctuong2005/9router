import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { consumeContractDriftAlerts, recordContractChange } from "@/lib/agents/contractDrift";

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
    const sessionId = url.searchParams.get("sessionId") || "";
    const limit = url.searchParams.get("limit");
    return jsonResponse(await consumeContractDriftAlerts({
      repoRoot,
      sessionId,
      limit,
      acknowledge: false,
    }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to read contract drift alerts" }, 400);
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
    if (body?.action === "acknowledge") {
      return jsonResponse(await consumeContractDriftAlerts({
        repoRoot: body.repoRoot,
        sessionId: body.sessionId,
        limit: body.limit,
        acknowledge: true,
      }), 200);
    }
    return jsonResponse(await recordContractChange({
      repoRoot: body?.repoRoot,
      filePath: body?.filePath,
      content: body?.content,
      sessionId: body?.sessionId,
    }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to record contract change" }, 400);
  }
}
