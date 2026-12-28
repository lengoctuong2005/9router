import { getUsageStats } from "@/lib/usageDb";
import { isDashboardRequestAuthenticated } from "@/dashboardGuard";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

function redactAccountLabel(value) {
  if (typeof value !== "string") return value;
  const at = value.indexOf("@");
  return at > 0 ? value.slice(0, at) : value;
}

function sanitizePublicUsageStats(stats) {
  if (!stats || typeof stats !== "object") return stats;
  const activeRequests = Array.isArray(stats.activeRequests)
    ? stats.activeRequests.map((entry) =>
        entry && typeof entry === "object"
          ? { ...entry, account: redactAccountLabel(entry.account) }
          : entry
      )
    : stats.activeRequests;
  const recentRequests = Array.isArray(stats.recentRequests)
    ? stats.recentRequests.map((entry) =>
        entry && typeof entry === "object"
          ? { ...entry, client: redactAccountLabel(entry.client) }
          : entry
      )
    : stats.recentRequests;
  const pending = stats.pending && typeof stats.pending === "object"
    ? { ...stats.pending, byAccount: {} }
    : stats.pending;
  const burnRate15m = stats.burnRate15m && typeof stats.burnRate15m === "object"
    ? { ...stats.burnRate15m, byConnectionId: {} }
    : stats.burnRate15m;
  return {
    ...stats,
    byApiKey: {},
    byAccount: {},
    pending,
    burnRate15m,
    activeRequests,
    recentRequests,
  };
}

export async function GET(request) {
  try {
    const { period, keyId, error } = parseUsageQuery(request);
    if (error) return Response.json({ error }, { status: 400 });

    const authenticated = await isDashboardRequestAuthenticated(request);
    if (keyId !== null && !authenticated) {
      return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
    }

    const result = await getUsageStats(period, keyId);
    if (result === null) {
      return Response.json({ error: "Unknown keyId" }, { status: 404 });
    }
    const payload = authenticated ? result : sanitizePublicUsageStats(result);
    return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return Response.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
