import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  getFlightRecorderTimeline,
  isChronosEnabled,
  listFlightRecorderSessions,
  recordChronosFeedback,
} from "@/lib/agents/agentBoard";
import { getAdapter } from "@/lib/db/driver";
import {
  forkFromDagStep,
  getDagLineage,
  recordDagNode,
  replayDagPolicy,
} from "@/lib/chronos/executionDag";
import { runSleepTimeComputeCycle } from "@/lib/knowledge/sleepCompute";
import { queryUnifiedFlightLedger } from "@/lib/flightRecorder/unifiedLedger";
import { assessArenaReadiness } from "@/sse/services/systemoneRouter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "FLIGHT_RECORDER_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const FEEDBACK_KEYS = new Set([
  "sessionId",
  "model",
  "verifiedResult",
  "rewind",
  "taskContext",
  "traceId",
  "turnSeq",
  "causalParentId",
]);

const DAG_RECORD_KEYS = new Set([
  "action",
  "nodeId",
  "parentId",
  "sessionId",
  "stepIndex",
  "context",
  "toolIo",
  "gitTreeHash",
  "oracleVerdict",
  "model",
  "meta",
  "forkedFromNodeId",
]);

const DAG_FORK_KEYS = new Set([
  "action",
  "sessionId",
  "targetNodeId",
  "newSessionId",
  "note",
]);

const DAG_REPLAY_KEYS = new Set([
  "action",
  "sessionId",
  "tipNodeId",
  "nodes",
  "targetModel",
  "modelMap",
]);

const SLEEP_COMPUTE_KEYS = new Set([
  "action",
  "traces",
  "runRegression",
  "draftDir",
]);

function hasOnlyAllowedKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isNonEmptyString(value, maxLen = 256) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !value.includes("\0")
  );
}

function isOptionalNullableString(value, maxLen = 256) {
  if (value === undefined || value === null) return true;
  return typeof value === "string" && value.length <= maxLen && !value.includes("\0");
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseActionPayload(body) {
  switch (body.action) {
    case "dag.record": {
      if (!hasOnlyAllowedKeys(body, DAG_RECORD_KEYS)) return null;
      if (!isNonEmptyString(body.sessionId, 256)) return null;
      if (body.nodeId !== undefined && body.nodeId !== null && !isNonEmptyString(body.nodeId, 256)) return null;
      if (body.parentId !== undefined && body.parentId !== null && !isNonEmptyString(body.parentId, 256)) return null;
      if (
        body.stepIndex !== undefined &&
        body.stepIndex !== null &&
        (!Number.isInteger(body.stepIndex) || body.stepIndex < 0 || body.stepIndex > 1_000_000)
      ) {
        return null;
      }
      if (!isOptionalNullableString(body.gitTreeHash, 128)) return null;
      if (
        body.oracleVerdict !== undefined &&
        body.oracleVerdict !== null &&
        typeof body.oracleVerdict !== "boolean" &&
        (typeof body.oracleVerdict !== "string" || body.oracleVerdict.length > 64 || body.oracleVerdict.includes("\0"))
      ) {
        return null;
      }
      if (!isOptionalNullableString(body.model, 256)) return null;
      if (body.meta !== undefined && body.meta !== null && !isPlainObject(body.meta)) return null;
      if (!isOptionalNullableString(body.forkedFromNodeId, 256)) return null;
      return {
        action: body.action,
        sessionId: body.sessionId.trim(),
        nodeId: body.nodeId ? body.nodeId.trim() : null,
        parentId: body.parentId ? body.parentId.trim() : null,
        stepIndex: body.stepIndex ?? null,
        context: body.context ?? null,
        toolIo: body.toolIo ?? null,
        gitTreeHash: typeof body.gitTreeHash === "string" ? body.gitTreeHash.trim() || null : null,
        oracleVerdict: body.oracleVerdict ?? null,
        model: typeof body.model === "string" ? body.model.trim() || null : null,
        meta: body.meta ?? null,
        forkedFromNodeId: typeof body.forkedFromNodeId === "string" ? body.forkedFromNodeId.trim() || null : null,
      };
    }
    case "dag.fork": {
      if (!hasOnlyAllowedKeys(body, DAG_FORK_KEYS)) return null;
      if (!isNonEmptyString(body.targetNodeId, 256)) return null;
      if (body.sessionId !== undefined && body.sessionId !== null && !isNonEmptyString(body.sessionId, 256)) return null;
      if (body.newSessionId !== undefined && body.newSessionId !== null && !isNonEmptyString(body.newSessionId, 256)) return null;
      if (!isOptionalNullableString(body.note, 2000)) return null;
      return {
        action: body.action,
        targetNodeId: body.targetNodeId.trim(),
        sessionId: body.sessionId ? body.sessionId.trim() : null,
        newSessionId: body.newSessionId ? body.newSessionId.trim() : null,
        note: typeof body.note === "string" ? body.note : "",
      };
    }
    case "dag.replay": {
      if (!hasOnlyAllowedKeys(body, DAG_REPLAY_KEYS)) return null;
      const hasSession = body.sessionId !== undefined && body.sessionId !== null;
      const hasTip = body.tipNodeId !== undefined && body.tipNodeId !== null;
      const hasNodes = body.nodes !== undefined;
      if (!hasSession && !hasTip && !hasNodes) return null;
      if (hasSession && !isNonEmptyString(body.sessionId, 256)) return null;
      if (hasTip && !isNonEmptyString(body.tipNodeId, 256)) return null;
      if (hasNodes) {
        if (!Array.isArray(body.nodes) || body.nodes.length > 1000) return null;
        if (body.nodes.some((n) => !isPlainObject(n))) return null;
      }
      if (body.targetModel !== undefined && !isNonEmptyString(body.targetModel, 256)) return null;
      if (body.modelMap !== undefined) {
        if (!isPlainObject(body.modelMap)) return null;
        for (const [k, v] of Object.entries(body.modelMap)) {
          if (!isNonEmptyString(k, 256) || !isNonEmptyString(v, 256)) return null;
        }
      }
      return {
        action: body.action,
        sessionId: hasSession ? body.sessionId.trim() : null,
        tipNodeId: hasTip ? body.tipNodeId.trim() : null,
        nodes: hasNodes ? body.nodes : null,
        targetModel: body.targetModel ? body.targetModel.trim() : null,
        modelMap: body.modelMap || null,
      };
    }
    case "sleep.compute": {
      if (!hasOnlyAllowedKeys(body, SLEEP_COMPUTE_KEYS)) return null;
      if (body.traces !== undefined) {
        if (!Array.isArray(body.traces) || body.traces.length > 2000) return null;
        if (body.traces.some((t) => !isPlainObject(t))) return null;
      }
      if (body.runRegression !== undefined && typeof body.runRegression !== "boolean") return null;
      if (body.draftDir !== undefined && body.draftDir !== null) return null;
      return {
        action: body.action,
        traces: body.traces ?? [],
        runRegression: body.runRegression !== undefined ? body.runRegression : true,
      };
    }
    default:
      return null;
  }
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  if (!isChronosEnabled()) {
    return jsonResponse(
      { error: "Chronos flight recorder is disabled", enabled: false, unavailable: true },
      503
    );
  }

  try {
    const { searchParams } = new URL(request.url, "http://127.0.0.1");
    const view = searchParams.get("view");
    const sessionId = searchParams.get("sessionId");
    const traceId = searchParams.get("traceId");
    const causalParentId = searchParams.get("causalParentId");
    const filePath = searchParams.get("filePath");
    const commitSha = searchParams.get("commitSha");
    const limitParam = searchParams.get("limit");
    const offsetParam = searchParams.get("offset");
    const pagination = {
      ...(limitParam !== null ? { limit: limitParam } : {}),
      ...(offsetParam !== null ? { offset: offsetParam } : {}),
    };

    if (view === "dag") {
      const nodes = getDagLineage({
        db: await getAdapter(),
        sessionId,
        tipNodeId: searchParams.get("tipNodeId"),
      });
      return jsonResponse({ dag: true, nodes }, 200);
    }

    if (
      view === "unified" ||
      (traceId && traceId.trim()) ||
      (causalParentId && causalParentId.trim()) ||
      (filePath && filePath.trim()) ||
      (commitSha && commitSha.trim())
    ) {
      let parsedLimit;
      if (limitParam !== null) {
        parsedLimit = Number(limitParam);
        if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
          return jsonResponse({ error: "Invalid limit parameter" }, 400);
        }
      }
      const result = queryUnifiedFlightLedger({
        sessionId: sessionId || undefined,
        traceId: traceId || undefined,
        causalParentId: causalParentId || undefined,
        filePath: filePath || undefined,
        commitSha: commitSha || undefined,
        ...(parsedLimit !== undefined ? { limit: Math.trunc(parsedLimit) } : {}),
      });
      return jsonResponse({ unified: true, ...result }, 200);
    }

    if (!sessionId || !sessionId.trim()) {
      const data = await listFlightRecorderSessions(pagination);
      const arenaReadiness = await assessArenaReadiness();
      return jsonResponse(
        {
          ...data,
          arena: {
            available: arenaReadiness.available,
            endpoint: arenaReadiness.endpoint,
            readyCount: arenaReadiness.readyCount,
            distinctReadyModels: arenaReadiness.distinctReadyModels,
            models: arenaReadiness.models,
            reason: arenaReadiness.reason,
            code: arenaReadiness.code,
            verification: arenaReadiness.verification,
          },
          providers: arenaReadiness.providers,
        },
        200
      );
    }

    const timeline = await getFlightRecorderTimeline({
      sessionId,
      ...pagination,
    });
    if (!timeline.exists) {
      return jsonResponse(
        {
          error: "Session not found",
          sessionId: timeline.sessionId,
          missingEvidence: timeline.missingEvidence,
        },
        404
      );
    }

    return jsonResponse(
      {
        sessionId: timeline.sessionId,
        events: timeline.events,
        partial: timeline.partial,
        missingEvidence: timeline.missingEvidence,
        total: timeline.total,
        limit: timeline.limit,
        offset: timeline.offset,
        hasMore: timeline.hasMore,
      },
      200
    );
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to read flight recorder data" },
      status
    );
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  if (!isChronosEnabled()) {
    return jsonResponse(
      { error: "Chronos flight recorder is disabled", enabled: false, unavailable: true },
      503
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    if (body.action === undefined) {
      if (Object.keys(body).some((k) => !FEEDBACK_KEYS.has(k))) {
        return jsonResponse({ error: "Invalid request payload" }, 400);
      }
      const result = await recordChronosFeedback(body);
      return jsonResponse(result, 200);
    }

    if (typeof body.action !== "string") {
      return jsonResponse({ error: "Invalid request payload" }, 400);
    }

    const parsed = parseActionPayload(body);
    if (!parsed) {
      return jsonResponse({ error: "Invalid request payload" }, 400);
    }

    switch (parsed.action) {
      case "dag.record": {
        const node = recordDagNode({
          db: await getAdapter(),
          nodeId: parsed.nodeId,
          parentId: parsed.parentId,
          sessionId: parsed.sessionId,
          stepIndex: parsed.stepIndex,
          context: parsed.context,
          toolIo: parsed.toolIo,
          gitTreeHash: parsed.gitTreeHash,
          oracleVerdict: parsed.oracleVerdict,
          model: parsed.model,
          meta: parsed.meta,
          forkedFromNodeId: parsed.forkedFromNodeId,
        });
        return jsonResponse({ ok: true, node }, 200);
      }
      case "dag.fork": {
        const forked = forkFromDagStep({
          db: await getAdapter(),
          sessionId: parsed.sessionId,
          targetNodeId: parsed.targetNodeId,
          newSessionId: parsed.newSessionId,
          note: parsed.note,
        });
        return jsonResponse({ ok: true, ...forked }, 200);
      }
      case "dag.replay": {
        const nodes = parsed.nodes ?? getDagLineage({
          db: await getAdapter(),
          sessionId: parsed.sessionId,
          tipNodeId: parsed.tipNodeId,
        });
        const selectModelFn = parsed.targetModel
          ? () => parsed.targetModel
          : parsed.modelMap
            ? (node) =>
                node?.model && Object.hasOwn(parsed.modelMap, node.model)
                  ? parsed.modelMap[node.model]
                  : node?.model ?? null
            : null;
        const replay = replayDagPolicy({ nodes, selectModelFn });
        return jsonResponse({ ok: true, ...replay }, 200);
      }
      case "sleep.compute": {
        const result = await runSleepTimeComputeCycle({
          traces: parsed.traces,
          runRegression: parsed.runRegression,
          draftDir: null,
        });
        return jsonResponse({ ok: true, ...result }, 200);
      }
      default:
        return jsonResponse({ error: "Unsupported action" }, 400);
    }
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("Target DAG node not found")) {
      return jsonResponse({ error: msg }, 404);
    }
    if (msg.includes("does not belong to session") || msg.includes("is required") || msg.includes("Self-referential")) {
      return jsonResponse({ error: msg }, 400);
    }
    const status = Number.isInteger(err?.status)
      ? err.status
      : Number.isInteger(err?.statusCode)
        ? err.statusCode
        : 500;
    return jsonResponse(
      { error: status < 500 ? err.message : "Failed to record feedback" },
      status
    );
  }
}
