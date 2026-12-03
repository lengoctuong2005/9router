import { NextResponse } from "next/server";
import { getUsageStats } from "@/lib/usageDb";
import { isDashboardRequestAuthenticated } from "@/dashboardGuard";

const VALID_PERIODS = new Set(["today", "24h", "7d", "30d", "60d", "all"]);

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
    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "7d";

    if (!VALID_PERIODS.has(period)) {
      return NextResponse.json({ error: "Invalid period" }, { status: 400 });
    }

    const stats = await getUsageStats(period);
    const authenticated = await isDashboardRequestAuthenticated(request);
    const payload = authenticated ? stats : sanitizePublicUsageStats(stats);
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return NextResponse.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
