import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { applySymbolRename, findSymbolRefs } from "@/lib/agents/symRefactor";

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

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Request body must be a JSON object" }, 400);
  }

  try {
    if (body.action === "find") {
      return jsonResponse(
        findSymbolRefs({
          rootDir: body.rootDir,
          symbol: body.symbol,
          extensions: body.extensions,
          includeDirs: body.includeDirs,
          maxMatches: body.maxMatches,
        }),
        200
      );
    }

    if (body.action === "rename") {
      return jsonResponse(
        applySymbolRename({
          rootDir: body.rootDir,
          fromSymbol: body.fromSymbol,
          toSymbol: body.toSymbol,
          extensions: body.extensions,
          includeDirs: body.includeDirs,
          expectedHashes: body.expectedHashes,
          dryRun: body.dryRun,
        }),
        200
      );
    }

    return jsonResponse({ error: "Unsupported sym-refactor action" }, 400);
  } catch (err) {
    return jsonResponse({ error: err?.message || "Failed to run sym-refactor" }, 400);
  }
}
