import { NextResponse } from "next/server";
import { getRecentLogs } from "@/lib/usageDb";
import { isDashboardRequestAuthenticated } from "@/dashboardGuard";

const UNAUTH_DEFAULT_LIMIT = 8;
const UNAUTH_MAX_LIMIT = 20;

function sanitizeLogLine(line) {
  if (typeof line !== "string") return line;
  const parts = line.split(" | ");
  if (parts.length < 7) return line;
  const account = parts[3];
  const at = account.indexOf("@");
  if (at > 0) parts[3] = account.slice(0, at);
  return parts.join(" | ");
}

function parseUnauthLimit(request) {
  try {
    const raw = new URL(request.url).searchParams.get("limit");
    if (!raw) return UNAUTH_DEFAULT_LIMIT;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 1) return UNAUTH_DEFAULT_LIMIT;
    return Math.min(parsed, UNAUTH_MAX_LIMIT);
  } catch {
    return UNAUTH_DEFAULT_LIMIT;
  }
}

export async function GET(request) {
  try {
    const authenticated = await isDashboardRequestAuthenticated(request);
    if (authenticated) {
      const logs = await getRecentLogs(200);
      return NextResponse.json(logs, { headers: { "Cache-Control": "no-store" } });
    }
    const logs = await getRecentLogs(parseUnauthLimit(request));
    return NextResponse.json(logs.map(sanitizeLogLine), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[API ERROR] /api/usage/logs failed:", error);
    console.error("[API ERROR] Stack:", error?.stack);
    return NextResponse.json({ error: "Failed to fetch logs" }, { status: 500 });
  }
}
