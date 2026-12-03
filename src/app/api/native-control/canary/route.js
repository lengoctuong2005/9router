import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  DEFAULT_THRESHOLDS,
  evaluateCanarySamples,
  runCanaryWatch,
} from "../../../../../scripts/canary-health-guard.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "NATIVE_PERMISSIONS_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_HTTP_PORT_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})(?:\/[^\s#]*)?$/i;

function validateLoopbackHealthUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("\0") || /[\s\\@]/.test(trimmed)) return null;
  const match = LOOPBACK_HTTP_PORT_URL_RE.exec(trimmed);
  if (!match) return null;
  const portNum = Number(match[1]);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (!parsed.pathname.startsWith("/")) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeWatchThresholds(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next = { ...raw };
  if (next.sampleCount !== undefined) {
    const n = Math.floor(Number(next.sampleCount));
    next.sampleCount = Number.isFinite(n) ? Math.max(1, Math.min(20, n)) : DEFAULT_THRESHOLDS.sampleCount;
  }
  if (next.sampleIntervalMs !== undefined) {
    const n = Math.floor(Number(next.sampleIntervalMs));
    next.sampleIntervalMs = Number.isFinite(n) ? Math.max(0, Math.min(10_000, n)) : 0;
  }
  if (next.requestTimeoutMs !== undefined) {
    const n = Math.floor(Number(next.requestTimeoutMs));
    next.requestTimeoutMs = Number.isFinite(n)
      ? Math.max(200, Math.min(10_000, n))
      : DEFAULT_THRESHOLDS.requestTimeoutMs;
  }
  return next;
}

function validateSafeAbsDir(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (!path.isAbsolute(trimmed)) return null;
  if (trimmed.split(/[\\/]/).includes("..")) return null;
  return path.resolve(trimmed);
}

function readLocalTelemetrySummary() {
  const rssBytes = process.memoryUsage().rss;
  const counters = globalThis.__9rTelemetry && typeof globalThis.__9rTelemetry === "object"
    ? globalThis.__9rTelemetry
    : {};
  return {
    pid: process.pid,
    uptimeSec: Math.floor(process.uptime()),
    rssMb: Math.round((rssBytes / 1048576) * 10) / 10,
    pidRestarts: Number(globalThis.__9rBootCount) || 0,
    totalRequests: Number(counters.totalRequests) || 0,
    status5xx: Number(counters.status5xx) || 0,
  };
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url);
    const rawHealthUrl = url.searchParams.get("healthUrl");

    if (rawHealthUrl !== null) {
      const safeHealthUrl = validateLoopbackHealthUrl(rawHealthUrl);
      if (!safeHealthUrl) {
        return jsonResponse(
          { error: "healthUrl must be http://127.0.0.1:<port>/..., http://localhost:<port>/..., or http://[::1]:<port>/..." },
          400
        );
      }
      const result = await runCanaryWatch({
        healthUrl: safeHealthUrl,
        dryRun: true,
        thresholds: { sampleCount: 1, sampleIntervalMs: 0 },
      });
      return jsonResponse({ ...result, telemetry: result.latestSample || readLocalTelemetrySummary() }, 200);
    }

    return jsonResponse(
      { ok: true, dryRun: true, thresholds: DEFAULT_THRESHOLDS, telemetry: readLocalTelemetrySummary() },
      200
    );
  } catch (err) {
    return jsonResponse({ error: err?.message || "Failed to read canary health" }, 400);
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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Request body must be a JSON object" }, 400);
  }

  if (
    body.thresholds !== undefined &&
    body.thresholds !== null &&
    (typeof body.thresholds !== "object" || Array.isArray(body.thresholds))
  ) {
    return jsonResponse({ error: "thresholds must be a JSON object" }, 400);
  }

  if (body.samples !== undefined && body.samples !== null && !Array.isArray(body.samples)) {
    return jsonResponse({ error: "samples must be an array" }, 400);
  }

  let safeHealthUrl = null;
  if (body.healthUrl !== undefined && body.healthUrl !== null) {
    safeHealthUrl = validateLoopbackHealthUrl(body.healthUrl);
    if (!safeHealthUrl) {
      return jsonResponse(
        { error: "healthUrl must be http://127.0.0.1:<port>/..., http://localhost:<port>/..., or http://[::1]:<port>/..." },
        400
      );
    }
  }

  let snapshotDir = null;
  let restoreTargetDir = null;
  let effectiveDryRun = true;
  if (body.dryRun === false) {
    snapshotDir = validateSafeAbsDir(body.snapshotDir);
    restoreTargetDir = validateSafeAbsDir(body.restoreTargetDir);
    if (!snapshotDir || !restoreTargetDir) {
      return jsonResponse(
        { error: "dryRun: false requires valid absolute snapshotDir and restoreTargetDir" },
        400
      );
    }
    effectiveDryRun = false;
  }

  try {
    if (body.action === "evaluate" || (Array.isArray(body.samples) && !safeHealthUrl && body.action !== "watch")) {
      const samples = Array.isArray(body.samples) ? body.samples : [];
      return jsonResponse(evaluateCanarySamples(samples, body.thresholds || {}), 200);
    }

    const result = await runCanaryWatch({
      healthUrl: safeHealthUrl,
      samples: Array.isArray(body.samples) ? body.samples : null,
      thresholds: sanitizeWatchThresholds(body.thresholds),
      snapshotDir,
      restoreTargetDir,
      dryRun: effectiveDryRun,
    });
    return jsonResponse({ ...result, telemetry: result.latestSample || readLocalTelemetrySummary() }, 200);
  } catch (err) {
    return jsonResponse({ error: err?.message || "Failed to evaluate canary health" }, 400);
  }
}
