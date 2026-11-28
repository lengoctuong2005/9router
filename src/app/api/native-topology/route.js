import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getFullTopologyGraph } from "@/lib/knowledge/knowledgeBroker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_TOPOLOGY_ADMIN_ORIGIN",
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
    return jsonResponse(await getFullTopologyGraph(), 200);
  } catch {
    return jsonResponse({ error: "Failed to build native topology graph" }, 500);
  }
}
