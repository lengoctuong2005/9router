import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { hydrateWorktree } from "@/lib/agents/worktreeHydrate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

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

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.repoRoot !== "string" ||
    !body.repoRoot.trim() ||
    typeof body.worktreeRoot !== "string" ||
    !body.worktreeRoot.trim()
  ) {
    return jsonResponse({ error: "repoRoot and worktreeRoot strings are required" }, 400);
  }

  try {
    const options = {
      repoRoot: body.repoRoot,
      worktreeRoot: body.worktreeRoot,
    };
    if (body.symlinkDirs !== undefined) options.symlinkDirs = body.symlinkDirs;
    if (body.copyFiles !== undefined) options.copyFiles = body.copyFiles;
    if (body.envFiles !== undefined) options.envFiles = body.envFiles;
    if (body.sharedCargoTarget !== undefined) options.sharedCargoTarget = body.sharedCargoTarget;
    if (body.dryRun !== undefined) options.dryRun = body.dryRun;

    return jsonResponse(hydrateWorktree(options), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to hydrate worktree" }, 400);
  }
}
