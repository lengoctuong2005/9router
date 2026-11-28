import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { isChronosEnabled } from "@/lib/agents/agentBoard";
import fs from "node:fs";
import path from "node:path";
import { previewRestore } from "@/lib/agents/shadowBackup";
import { recoverToNewCopy } from "@/lib/agents/chronosRecovery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "FLIGHT_RECORDER_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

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

  if (body.mode === "apply") return jsonResponse({ error: "Web restore is preview-only" }, 409);

  const mode = body.mode === undefined ? "preview" : body.mode;
  if (mode !== "preview" && mode !== "copy") {
    return jsonResponse({ error: "Expected a stored backup id" }, 400);
  }

  const allowedKeys = mode === "copy" ? new Set(["id", "mode", "confirm"]) : new Set(["id", "mode"]);
  if (
    Object.keys(body).some((key) => !allowedKeys.has(key)) ||
    typeof body.id !== "string" ||
    !/^[a-f0-9]{16}$/.test(body.id)
  ) {
    return jsonResponse({ error: "Expected a stored backup id" }, 400);
  }

  if (mode === "copy" && body.confirm !== true) {
    return jsonResponse({ error: "Explicit confirmation required" }, 400);
  }

  const root = process.env.CHRONOS_WORKSPACE_ROOT;
  if (!root || !path.isAbsolute(root)) return jsonResponse({ error: "Workspace not configured" }, 503);
  try {
    const workspaceRoot = fs.realpathSync(root);
    if (workspaceRoot === path.parse(workspaceRoot).root || !fs.statSync(workspaceRoot).isDirectory()) {
      return jsonResponse({ error: "Invalid workspace" }, 503);
    }
    if (mode === "copy") {
      const result = recoverToNewCopy(body.id, { confirm: body.confirm, workspaceRoot });
      return jsonResponse(result, 200);
    }
    const result = previewRestore(body.id, { workspaceRoot });
    const entries = result.entries.filter(({ path: file }) => {
      const rel = path.relative(workspaceRoot, file);
      return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    });
    if (entries.length !== result.entries.length) return jsonResponse({ error: "Backup not in workspace" }, 403);
    return jsonResponse({ ...result, canApply: false, previewOnly: true }, 200);
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 500;
    return jsonResponse(
      { error: status < 500 || status === 503 ? err.message : "Failed to process flight recorder restore" },
      status
    );
  }
}
