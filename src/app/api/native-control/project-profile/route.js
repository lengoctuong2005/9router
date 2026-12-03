import os from "node:os";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { loadProjectProfile, saveProjectProfile } from "@/lib/agents/projectProfile";
import { isWithinDir, resolveRealPathWithAncestors } from "@/lib/agents/scopeFence";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "NATIVE_PERMISSIONS_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function checkAllowedProjectPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { ok: false, status: 400, error: "projectRoot/cwd must be a non-empty string" };
  }
  const resolved = resolveRealPathWithAncestors(rawPath);
  const allowedRoots = [
    resolveRealPathWithAncestors(process.cwd()),
    resolveRealPathWithAncestors(os.homedir()),
    resolveRealPathWithAncestors(os.tmpdir()),
  ];
  const allowed = allowedRoots.some((root) => isWithinDir(resolved, root));
  if (!allowed) {
    return { ok: false, status: 403, error: "Path is outside allowed workspace, home, or tmp directory" };
  }
  return { ok: true, path: resolved };
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url);
    const rawCwd = url.searchParams.has("cwd") ? url.searchParams.get("cwd") : process.cwd();
    const pathCheck = checkAllowedProjectPath(rawCwd);
    if (!pathCheck.ok) {
      return jsonResponse({ error: pathCheck.error }, pathCheck.status);
    }
    const result = loadProjectProfile(pathCheck.path);
    return jsonResponse({ ok: true, ...result });
  } catch (error) {
    return jsonResponse(
      { error: error instanceof Error ? error.message : "Failed to load project profile" },
      400
    );
  }
}

export async function PUT(request) {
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

  try {
    const rawRoot = body.projectRoot !== undefined
      ? body.projectRoot
      : body.cwd !== undefined
        ? body.cwd
        : process.cwd();
    const pathCheck = checkAllowedProjectPath(rawRoot);
    if (!pathCheck.ok) {
      return jsonResponse({ error: pathCheck.error }, pathCheck.status);
    }
    let profileInput = body.profile;
    if (profileInput === undefined) {
      const rest = { ...body };
      delete rest.projectRoot;
      delete rest.cwd;
      profileInput = rest;
    }
    const saved = saveProjectProfile(pathCheck.path, profileInput);
    return jsonResponse({ ok: true, ...saved });
  } catch (error) {
    return jsonResponse(
      { error: error instanceof Error ? error.message : "Failed to save project profile" },
      400
    );
  }
}
