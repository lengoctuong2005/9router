import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { planGitSlices, verifyGitSlice } from "@/lib/agents/gitSlice";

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
    const repoRoot = url.searchParams.get("repoRoot") || undefined;
    return jsonResponse(await planGitSlices({ repoRoot }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to plan git slices" }, 400);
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

  try {
    return jsonResponse(verifyGitSlice({
      repoRoot: body?.repoRoot,
      files: body?.files,
      timeoutMs: body?.timeoutMs,
    }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to verify git slice" }, 400);
  }
}
