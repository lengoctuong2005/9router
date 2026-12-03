import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getSettings } from "@/lib/db/index.js";
import { heartbeat, listAgents, recordAudit } from "@/lib/agents/agentBoard";
import { emitBoardEvent } from "@/lib/agents/boardEvents";
import {
  getBuildLockStatus,
  listMergeQueue,
  listPortLeases,
  listRemoteAlerts,
  prioritizeConflict,
  processMergeQueue,
  resolveRemoteAlert,
} from "@/lib/agents/orchestrator";
import { enqueueSteeringDirective } from "open-sse/services/runtimeSteering.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_GUIDE_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const ALLOWED_ACTIONS = new Set(["pause", "resume", "steer", "prioritize", "dismiss", "merge.process"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isNonEmptyString(val, maxLen) {
  return typeof val === "string" && val.trim().length > 0 && val.length <= maxLen && !val.includes("\0");
}

function isLoopbackHostRequest(request) {
  const hostHeader = (request.headers?.get?.("x-9r-forwarded-host") || request.headers?.get?.("host") || "")
    .trim()
    .toLowerCase();
  if (!hostHeader) return true;
  const hostOnly = hostHeader.startsWith("[")
    ? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
    : hostHeader.split(":")[0];
  return LOOPBACK_HOSTS.has(hostOnly);
}

function mapRemoteError(err) {
  const rawStatus = Number(err?.statusCode || err?.status);
  if (rawStatus === 400) return jsonResponse({ error: "Invalid request" }, 400);
  if (rawStatus === 403) return jsonResponse({ error: "Forbidden" }, 403);
  if (rawStatus === 404) return jsonResponse({ error: "Resource not found" }, 404);
  if (rawStatus === 409) return jsonResponse({ error: "Conflict detected" }, 409);
  if (rawStatus === 422) return jsonResponse({ error: "Unprocessable request" }, 422);
  return jsonResponse({ error: "Remote command failed" }, 500);
}

function parseRemotePayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (!ALLOWED_ACTIONS.has(body.action)) return null;

  if (body.action === "pause" || body.action === "resume") {
    if (!isNonEmptyString(body.sessionId, 128)) return null;
    return { action: body.action, sessionId: body.sessionId.trim() };
  }

  if (body.action === "steer") {
    if (!isNonEmptyString(body.sessionId, 128) || !isNonEmptyString(body.directive, 2000)) return null;
    return { action: "steer", sessionId: body.sessionId.trim(), directive: body.directive.trim() };
  }

  if (body.action === "prioritize") {
    if (!isNonEmptyString(body.winnerSessionId, 128) || !isNonEmptyString(body.loserSessionId, 128)) {
      return null;
    }
    const filePath = typeof body.filePath === "string" ? body.filePath.trim().slice(0, 1024) : "";
    const roomId = typeof body.roomId === "string" ? body.roomId.trim().slice(0, 128) : "";
    return {
      action: "prioritize",
      winnerSessionId: body.winnerSessionId.trim(),
      loserSessionId: body.loserSessionId.trim(),
      ...(filePath ? { filePath } : {}),
      ...(roomId ? { roomId } : {}),
    };
  }

  if (body.action === "dismiss") {
    const alertId = Number(body.alertId);
    if (!Number.isInteger(alertId) || alertId <= 0) return null;
    const resolution = typeof body.resolution === "string" ? body.resolution.trim().slice(0, 120) : "dismissed";
    return { action: "dismiss", alertId, resolution: resolution || "dismissed" };
  }

  if (body.action === "merge.process") {
    if (!isNonEmptyString(body.repoRoot, 512)) return null;
    if (body.skipVerify !== undefined && typeof body.skipVerify !== "boolean") return null;
    return {
      action: "merge.process",
      repoRoot: body.repoRoot.trim(),
      ...(body.skipVerify !== undefined ? { skipVerify: body.skipVerify } : {}),
    };
  }

  return null;
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const [settings, alerts, agents, buildLocks, portLeases, mergeQueue] = await Promise.all([
      Promise.resolve(getSettings()).catch(() => ({})),
      Promise.resolve(listRemoteAlerts({ status: "open", limit: 30 })).catch(() => []),
      Promise.resolve(listAgents({})).catch(() => []),
      Promise.resolve(getBuildLockStatus()).catch(() => []),
      Promise.resolve(listPortLeases()).catch(() => []),
      Promise.resolve(listMergeQueue({})).catch(() => []),
    ]);

    const requireLogin = Boolean(settings?.requireLogin);
    const requireApiKey = Boolean(settings?.requireApiKey);
    const activeAgents = (Array.isArray(agents) ? agents : []).filter(
      (a) => a && a.status !== "done" && a.status !== "completed" && a.status !== "stale"
    );
    const pendingApprovals = (Array.isArray(alerts) ? alerts : []).filter(
      (al) => al?.kind === "conflict" || al?.kind === "merge_conflict" || al?.kind === "taint_2fa"
    ).length;

    return jsonResponse(
      {
        alerts,
        agents: activeAgents.map((a) => ({
          sessionId: a.session_id,
          harness: a.harness,
          model: a.model || "",
          status: a.status,
          task: a.task || "",
          contextPct: Number(a.context_pct || 0),
          spendUsd: Number(a.spend_usd || 0),
          branch: a.branch || "",
        })),
        buildLocks,
        portLeases,
        mergeQueue,
        pendingApprovals,
        securityGate: {
          requireLogin,
          requireApiKey,
          hardenedForExternal: requireLogin && requireApiKey,
          externalTunnelAllowed: requireLogin && requireApiKey,
        },
      },
      200
    );
  } catch {
    return jsonResponse({ error: "Failed to load remote command state" }, 500);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  if (!isLoopbackHostRequest(request)) {
    const settings = await Promise.resolve(getSettings()).catch(() => ({}));
    if (!settings?.requireLogin || !settings?.requireApiKey) {
      return jsonResponse(
        { error: "External 9Remote commands require requireLogin and requireApiKey enabled" },
        403
      );
    }
  }

  const mediaType = (request.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const parsed = parseRemotePayload(body);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    if (parsed.action === "pause" || parsed.action === "resume") {
      const nextStatus = parsed.action === "pause" ? "waiting" : "active";
      const updated = await heartbeat(parsed.sessionId, { status: nextStatus });
      if (!updated) {
        return jsonResponse({ error: "Resource not found" }, 404);
      }
      await recordAudit({
        action: `remote_${parsed.action}`,
        actor: "human",
        sessionId: parsed.sessionId,
        details: { via: "9remote", status: nextStatus },
      });
      emitBoardEvent({ action: `remote.${parsed.action}`, sessionId: parsed.sessionId });
      return jsonResponse({ ok: true, agent: updated }, 200);
    }

    if (parsed.action === "steer") {
      const res = enqueueSteeringDirective(parsed.sessionId, parsed.directive, { source: "9remote" });
      await recordAudit({
        action: "remote_steer",
        actor: "human",
        sessionId: parsed.sessionId,
        details: { via: "9remote" },
      });
      emitBoardEvent({ action: "remote.steer", sessionId: parsed.sessionId });
      return jsonResponse({ ok: true, ...res }, 200);
    }

    if (parsed.action === "prioritize") {
      const res = await prioritizeConflict(parsed);
      emitBoardEvent({ action: "conflict.prioritize", sessionId: parsed.winnerSessionId });
      return jsonResponse(res, 200);
    }

    if (parsed.action === "dismiss") {
      const alert = await resolveRemoteAlert(parsed.alertId, parsed.resolution);
      if (!alert) {
        return jsonResponse({ error: "Resource not found" }, 404);
      }
      emitBoardEvent({ action: "remote.alert.resolve" });
      return jsonResponse({ ok: true, alert }, 200);
    }

    if (parsed.action === "merge.process") {
      const res = await processMergeQueue({
        repoRoot: parsed.repoRoot,
        ...(parsed.skipVerify !== undefined ? { skipVerify: parsed.skipVerify } : {}),
      });
      emitBoardEvent({ action: "merge.process" });
      return jsonResponse(res, 200);
    }

    return jsonResponse({ error: "Invalid request payload" }, 400);
  } catch (err) {
    return mapRemoteError(err);
  }
}
