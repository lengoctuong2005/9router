import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  getRecentHookAuditEvents,
  listAllHooks,
  setHooksDryRun,
  setHooksEnabled,
} from "@/lib/hooks/hookRegistry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HOOK_ID_PATTERN = /^[a-f0-9]{16}$/;
const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_HOOKS_ADMIN_ORIGIN",
  "NATIVE_MCP_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function parseExactTogglePayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 2) return null;
  const hasEnabled = Object.prototype.hasOwnProperty.call(body, "enabled") && typeof body.enabled === "boolean";
  const hasDryRun = Object.prototype.hasOwnProperty.call(body, "dryRun") && typeof body.dryRun === "boolean";
  if (!hasEnabled && !hasDryRun) return null;
  const actionKind = hasDryRun ? "dryRun" : "enabled";
  const flagValue = hasDryRun ? body.dryRun : body.enabled;

  if (Object.prototype.hasOwnProperty.call(body, "id")) {
    if (typeof body.id !== "string") return null;
    if (!HOOK_ID_PATTERN.test(body.id)) return null;
    return { mode: "single", actionKind, id: body.id, value: flagValue };
  }

  if (Object.prototype.hasOwnProperty.call(body, "ids")) {
    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 100) return null;
    const seen = new Set();
    const ids = [];
    for (const item of body.ids) {
      if (typeof item !== "string") return null;
      if (!HOOK_ID_PATTERN.test(item) || seen.has(item)) return null;
      seen.add(item);
      ids.push(item);
    }
    return { mode: "batch", actionKind, ids, value: flagValue };
  }

  return null;
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const result = listAllHooks();
    const auditEvents = await getRecentHookAuditEvents(20);
    return jsonResponse({ ...result, auditEvents }, 200);
  } catch {
    return jsonResponse({ error: "Failed to read native hooks" }, 500);
  }
}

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

  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const parsed = parseExactTogglePayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const targetIds = parsed.mode === "single" ? [parsed.id] : parsed.ids;

  let result;
  try {
    result = parsed.actionKind === "dryRun"
      ? await setHooksDryRun(targetIds, parsed.value)
      : await setHooksEnabled(targetIds, parsed.value);
  } catch {
    return jsonResponse({ error: "Failed to update native hooks" }, 500);
  }

  if (parsed.mode === "single") {
    if (result.updated.length === 0) {
      return jsonResponse({ error: "Hook not found" }, 404);
    }
    const hook = result.updated[0];
    return jsonResponse({
      id: hook.id,
      enabled: hook.enabled,
      dryRun: Boolean(hook.dryRun),
      hook,
    }, 200);
  }

  if (result.updated.length === 0) {
    return jsonResponse({
      error: "No matching hooks found",
      updated: result.updated,
      notFound: result.notFound,
    }, 404);
  }

  return jsonResponse({
    ...(parsed.actionKind === "dryRun" ? { dryRun: parsed.value } : { enabled: parsed.value }),
    updated: result.updated,
    notFound: result.notFound,
  }, 200);
}
