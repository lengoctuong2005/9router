import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  assertAdrCompliantEdit,
  checkAdrLocksForPaths,
  listAdrLocks,
  lockAdrDecision,
  releaseAdrLock,
} from "@/lib/agents/adrLock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function sanitizeRepoRoot(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error("repoRoot must be a valid string");
  }
  return value.trim() || undefined;
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url);
    const repoRoot = sanitizeRepoRoot(url.searchParams.get("repoRoot"));

    if (url.searchParams.has("paths")) {
      const paths = url.searchParams
        .getAll("paths")
        .flatMap((entry) => entry.split(","))
        .map((entry) => entry.trim())
        .filter(Boolean);
      return jsonResponse(await checkAdrLocksForPaths(paths, { repoRoot }), 200);
    }

    const locks = await listAdrLocks(
      {
        status: url.searchParams.get("status") || undefined,
        glob: url.searchParams.get("glob") || undefined,
        path: url.searchParams.get("path") || undefined,
      },
      { repoRoot }
    );
    return jsonResponse({ locks }, 200);
  } catch (err) {
    return jsonResponse({ error: err?.message || "Failed to query ADR locks" }, 400);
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

  try {
    const repoRoot = sanitizeRepoRoot(body.repoRoot);

    if (body.action === "lock") {
      const lock = await lockAdrDecision(
        {
          id: body.id,
          glob: body.glob,
          decision: body.decision,
          reason: body.reason,
          baseCommit: body.baseCommit ?? body.base_commit,
          conflictKeywords: body.conflictKeywords ?? body.conflict_keywords,
          overrideTokenSha256: body.overrideTokenSha256 ?? body.override_token_sha256,
          overrideToken: body.overrideToken ?? body.override_token,
          status: body.status,
        },
        { repoRoot }
      );
      return jsonResponse({ ok: true, lock }, 200);
    }

    if (body.action === "release") {
      return jsonResponse(
        await releaseAdrLock(body.idOrGlob ?? body.id ?? body.glob, { repoRoot }),
        200
      );
    }

    if (body.action === "check") {
      return jsonResponse(
        await checkAdrLocksForPaths(body.paths ?? body.path, { repoRoot }),
        200
      );
    }

    if (body.action === "assert") {
      return jsonResponse(
        await assertAdrCompliantEdit(
          {
            path: body.path,
            proposedSummary: body.proposedSummary,
            overrideToken: body.overrideToken,
          },
          {
            repoRoot,
            throwOnConflict: body.throwOnConflict,
          }
        ),
        200
      );
    }

    return jsonResponse({ error: "Unsupported adr-lock action" }, 400);
  } catch (err) {
    if (err?.status === 409 || err?.code === "ADR_LOCK_VIOLATION") {
      return jsonResponse(
        {
          error: err.message || "ADR lock conflict",
          code: err.code || "ADR_LOCK_VIOLATION",
          path: err.path,
          conflicts: err.conflicts || [],
          contexts: err.contexts || [],
        },
        409
      );
    }
    return jsonResponse({ error: err?.message || "Failed to process ADR lock request" }, 400);
  }
}
