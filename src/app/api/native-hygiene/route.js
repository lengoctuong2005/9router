import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  cleanHygieneTarget,
  migrateDirectMcpConfigs,
  repairSymlinks,
  scanHygiene,
} from "@/lib/knowledge/hygieneScanner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_HYGIENE_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
  }
  return true;
}

function parseHygienePayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "hygiene.repairSymlinks": {
      if (!hasExactKeys(body, ["action", "dryRun"])) return null;
      if (typeof body.dryRun !== "boolean") return null;
      return { action: body.action, dryRun: body.dryRun };
    }
    case "hygiene.clean": {
      if (!hasExactKeys(body, ["action", "targetId", "dryRun"])) return null;
      if (typeof body.targetId !== "string" || !body.targetId.trim() || body.targetId.length > 256) {
        return null;
      }
      if (typeof body.dryRun !== "boolean") return null;
      return { action: body.action, targetId: body.targetId.trim(), dryRun: body.dryRun };
    }
    case "hygiene.migrateDirectMcp": {
      if (!hasExactKeys(body, ["action", "dryRun"])) return null;
      if (typeof body.dryRun !== "boolean") return null;
      return { action: body.action, dryRun: body.dryRun };
    }
    default:
      return null;
  }
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    return jsonResponse(await scanHygiene(), 200);
  } catch {
    return jsonResponse({ error: "Failed to scan native hygiene" }, 500);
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

  const parsed = parseHygienePayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    let result;
    if (parsed.action === "hygiene.repairSymlinks") {
      result = await repairSymlinks({ dryRun: parsed.dryRun });
    } else if (parsed.action === "hygiene.clean") {
      result = await cleanHygieneTarget(parsed.targetId, { dryRun: parsed.dryRun });
    } else if (parsed.action === "hygiene.migrateDirectMcp") {
      result = await migrateDirectMcpConfigs({ dryRun: parsed.dryRun });
    }
    return jsonResponse({ result, scan: await scanHygiene() }, 200);
  } catch (err) {
    if (err?.statusCode === 400) {
      return jsonResponse({ error: err.message || "Invalid request" }, 400);
    }
    if (err?.statusCode === 404) {
      return jsonResponse({ error: err.message || "Not found" }, 404);
    }
    return jsonResponse({ error: "Failed to execute hygiene action" }, 500);
  }
}
