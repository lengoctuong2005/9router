import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  deleteEntry,
  deleteSession,
  exportSessionMarkdown,
  getSessionEntries,
  getVaultStatus,
  importLegacyHistory,
  listSessions,
  renameSession,
  setEntryPinned,
  setSessionPinned,
  setVaultEnabled,
} from "@/lib/prompts/promptVault";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_ACTIONS = new Set([
  "pin",
  "unpin",
  "pinSession",
  "unpinSession",
  "renameSession",
  "deleteEntry",
  "deleteSession",
  "importLegacy",
  "exportMarkdown",
  "setEnabled",
]);

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, { requireWriteOrigin: false });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url, "http://127.0.0.1");
    const view = url.searchParams.get("view") || "";
    const sessionId = url.searchParams.get("sessionId") || "";
    const q = url.searchParams.get("q") || "";
    const client = url.searchParams.get("client") || "";
    const workspace = url.searchParams.get("workspace") || "";
    const activeOnly = url.searchParams.get("activeOnly") === "1" || url.searchParams.get("activeOnly") === "true";
    const pinnedOnly = url.searchParams.get("pinnedOnly") === "1" || url.searchParams.get("pinnedOnly") === "true";
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;

    if (view === "status") {
      return jsonResponse(getVaultStatus(), 200);
    }

    if (sessionId) {
      const data = getSessionEntries({ sessionId, q, pinnedOnly, limit });
      return jsonResponse(data, 200);
    }

    const sessions = await listSessions({ q, client, workspace, activeOnly, limit });
    const workspaces = [...new Set(sessions.map((s) => s.workspace_name).filter(Boolean))].sort();
    const clients = [...new Set(sessions.map((s) => s.client).filter(Boolean))].sort();

    return jsonResponse(
      {
        ...getVaultStatus(),
        sessions,
        workspaces,
        clients,
      },
      200
    );
  } catch {
    return jsonResponse({ error: "Failed to query prompt vault" }, 500);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, { requireWriteOrigin: true });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (!ALLOWED_ACTIONS.has(action)) {
    return jsonResponse({ error: "Unknown action" }, 400);
  }

  try {
    switch (action) {
      case "pin":
      case "unpin": {
        const id = Number(body.id);
        if (!Number.isInteger(id) || id <= 0) {
          return jsonResponse({ error: "Valid entry id required" }, 400);
        }
        return jsonResponse(setEntryPinned({ id, pinned: action === "pin" }), 200);
      }
      case "pinSession":
      case "unpinSession": {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        if (!sessionId) {
          return jsonResponse({ error: "sessionId required" }, 400);
        }
        return jsonResponse(setSessionPinned({ sessionId, pinned: action === "pinSession" }), 200);
      }
      case "renameSession": {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        if (!sessionId || typeof body.title !== "string") {
          return jsonResponse({ error: "sessionId and title required" }, 400);
        }
        return jsonResponse(renameSession({ sessionId, title: body.title }), 200);
      }
      case "deleteEntry": {
        const id = Number(body.id);
        if (!Number.isInteger(id) || id <= 0) {
          return jsonResponse({ error: "Valid entry id required" }, 400);
        }
        return jsonResponse(deleteEntry({ id }), 200);
      }
      case "deleteSession": {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        if (!sessionId) {
          return jsonResponse({ error: "sessionId required" }, 400);
        }
        return jsonResponse(deleteSession({ sessionId }), 200);
      }
      case "importLegacy": {
        const res = importLegacyHistory();
        return jsonResponse(res, 200);
      }
      case "exportMarkdown": {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        if (!sessionId) {
          return jsonResponse({ error: "sessionId required" }, 400);
        }
        const markdown = exportSessionMarkdown({ sessionId });
        if (markdown === null) {
          return jsonResponse({ error: "Session not found" }, 404);
        }
        return jsonResponse({ sessionId, markdown }, 200);
      }
      case "setEnabled": {
        if (typeof body.enabled !== "boolean") {
          return jsonResponse({ error: "enabled must be a boolean" }, 400);
        }
        return jsonResponse(setVaultEnabled(body.enabled), 200);
      }
      default:
        return jsonResponse({ error: "Unknown action" }, 400);
    }
  } catch {
    return jsonResponse({ error: "Failed to process prompt vault action" }, 500);
  }
}
