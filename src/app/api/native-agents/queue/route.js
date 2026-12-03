import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  claimNextLoungeTask,
  completeLoungeTask,
  enqueueLoungeTask,
  failLoungeTask,
  listLoungeQueue,
  releaseLoungeTask,
  renewLoungeTask,
} from "@/lib/agents/loungeQueue";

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
    const status = url.searchParams.get("status") || undefined;
    const projectRoot = url.searchParams.get("projectRoot") || undefined;
    const assignedAgent = url.searchParams.get("assignedAgent") || undefined;
    const tasks = await listLoungeQueue({ status, projectRoot, assignedAgent });
    return jsonResponse({ tasks }, 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to list lounge queue" }, 400);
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

  const { dbPath: _ignoredDbPath, ...safeBody } = body;

  try {
    const action = safeBody.action;
    if (action === "enqueue") {
      return jsonResponse({ task: await enqueueLoungeTask(safeBody) }, 200);
    }
    if (action === "claim") {
      return jsonResponse(await claimNextLoungeTask(safeBody), 200);
    }
    if (action === "renew") {
      const task = await renewLoungeTask(safeBody);
      if (!task) return jsonResponse({ error: "Task not found" }, 404);
      return jsonResponse({ task }, 200);
    }
    if (action === "release") {
      const task = await releaseLoungeTask(safeBody);
      if (!task) return jsonResponse({ error: "Task not found" }, 404);
      return jsonResponse({ task }, 200);
    }
    if (action === "complete") {
      const task = await completeLoungeTask(safeBody);
      if (!task) return jsonResponse({ error: "Task not found" }, 404);
      return jsonResponse({ task }, 200);
    }
    if (action === "fail") {
      const task = await failLoungeTask(safeBody);
      if (!task) return jsonResponse({ error: "Task not found" }, 404);
      return jsonResponse({ task }, 200);
    }
    return jsonResponse({ error: "Unsupported queue action" }, 400);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to update lounge queue" }, 400);
  }
}
