import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { buildTaskDag, sliceGoalByDirectories } from "@/lib/agents/taskDag";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function extractDagOptions(body) {
  const base =
    body?.options && typeof body.options === "object" && !Array.isArray(body.options)
      ? { ...body.options }
      : {};
  if (typeof body?.projectRoot === "string" && body.projectRoot.trim()) {
    base.projectRoot = body.projectRoot;
  }
  return base;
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

  try {
    const action = body?.action;
    const options = extractDagOptions(body);
    if (action === "slice") {
      const slices = sliceGoalByDirectories(
        body?.goalText ?? body?.goal,
        body?.availableDirs ?? body?.dirs,
        options
      );
      return jsonResponse({ slices }, 200);
    }
    if (action === "plan") {
      return jsonResponse(buildTaskDag(body?.tasks, options), 200);
    }
    return jsonResponse({ error: "Unsupported DAG action" }, 400);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to process task DAG" }, 400);
  }
}
