import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  listPinnedDocs,
  pinDocument,
  searchPinnedDocs,
  unpinDocument,
} from "@/lib/knowledge/docPin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_GUIDE_ADMIN_ORIGIN",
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
    const projectRoot = url.searchParams.get("projectRoot") || process.cwd();
    const query = url.searchParams.get("q") || "";
    const version = url.searchParams.get("version") || "";
    const limit = url.searchParams.get("limit");
    if (query.trim()) {
      return jsonResponse(await searchPinnedDocs({ projectRoot, query, version, limit }), 200);
    }
    return jsonResponse(await listPinnedDocs({ projectRoot }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to query pinned docs" }, 400);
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
    return jsonResponse(await pinDocument({
      projectRoot: body?.projectRoot,
      docKey: body?.docKey,
      title: body?.title,
      version: body?.version,
      sourceUrl: body?.sourceUrl,
      content: body?.content,
    }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to pin document" }, 400);
  }
}

export async function DELETE(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url);
    const projectRoot = url.searchParams.get("projectRoot") || process.cwd();
    const docKey = url.searchParams.get("docKey") || "";
    return jsonResponse(await unpinDocument({ projectRoot, docKey }), 200);
  } catch (err) {
    return jsonResponse({ error: err.message || "Failed to unpin document" }, 400);
  }
}
