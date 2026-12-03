import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getPreConnectStats, warmTopProviders } from "open-sse/utils/preConnectPool.js";
import { warmProxyTarget } from "open-sse/utils/proxyFetch.js";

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
  return jsonResponse({ ok: true, ...getPreConnectStats() }, 200);
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  try {
    if (typeof body?.url === "string" && body.url.trim()) {
      const safeProxyOpts = body.proxyOptions && typeof body.proxyOptions === "object"
        ? {
            enabled: body.proxyOptions.enabled === true,
            connectionProxyEnabled: body.proxyOptions.connectionProxyEnabled === true,
            url: typeof body.proxyOptions.url === "string" ? body.proxyOptions.url : "",
            connectionProxyUrl: typeof body.proxyOptions.connectionProxyUrl === "string" ? body.proxyOptions.connectionProxyUrl : "",
            noProxy: typeof body.proxyOptions.noProxy === "string" ? body.proxyOptions.noProxy : "",
            connectionNoProxy: typeof body.proxyOptions.connectionNoProxy === "string" ? body.proxyOptions.connectionNoProxy : "",
            strictProxy: body.proxyOptions.strictProxy === true,
            proxyPoolId: typeof body.proxyOptions.proxyPoolId === "string" ? body.proxyOptions.proxyPoolId : null,
            vercelRelayUrl: typeof body.proxyOptions.vercelRelayUrl === "string" ? body.proxyOptions.vercelRelayUrl : "",
          }
        : null;
      const res = await warmProxyTarget(body.url.trim(), safeProxyOpts, {
        force: body.force === true,
      });
      return jsonResponse(res, 200);
    }
    const res = await warmTopProviders({
      topN: body?.topN ?? 3,
      force: body?.force === true,
      warmWithDispatcher: (origin, proxyOptions) => warmProxyTarget(origin, proxyOptions, { force: body?.force === true }),
    });
    return jsonResponse(res, 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Pre-connect failed" }, 400);
  }
}
