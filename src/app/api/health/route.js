import { NextResponse } from "next/server";
import { hasValidApiKey, hasValidCliToken, hasValidToken, isLocalRequest } from "@/dashboardGuard";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

async function isTelemetryAuthorized(request) {
  if (!request) return false;
  try {
    if (isLocalRequest(request)) return true;
  } catch {}
  try {
    if (await hasValidCliToken(request)) return true;
  } catch {}
  try {
    if (await hasValidToken(request)) return true;
  } catch {}
  try {
    if (await hasValidApiKey(request)) return true;
  } catch {}
  return false;
}

function readCanaryTelemetry() {
  const rssBytes = process.memoryUsage().rss;
  const counters = globalThis.__9rTelemetry && typeof globalThis.__9rTelemetry === "object"
    ? globalThis.__9rTelemetry
    : {};
  return {
    pid: process.pid,
    uptimeSec: Math.floor(process.uptime()),
    rssBytes,
    rssMb: Math.round((rssBytes / 1048576) * 10) / 10,
    pidRestarts: Number(globalThis.__9rBootCount) || 0,
    totalRequests: Number(counters.totalRequests) || 0,
    status5xx: Number(counters.status5xx) || 0,
  };
}

export async function GET(request) {
  let includeTelemetry = false;
  try {
    const url = new URL(request?.url || "http://127.0.0.1/api/health", "http://127.0.0.1");
    if (url.searchParams.get("telemetry") === "1") {
      includeTelemetry = await isTelemetryAuthorized(request);
    }
  } catch {
    includeTelemetry = false;
  }

  const body = includeTelemetry ? { ok: true, ...readCanaryTelemetry() } : { ok: true };
  return NextResponse.json(body, { headers: CORS_HEADERS });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
