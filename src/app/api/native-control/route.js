import { getSettings } from "@/lib/localDb";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { emitMeshSignal, invalidateKnowledgeCache } from "@/lib/knowledge/knowledgeBroker";
import { CLAUDE_MODES } from "@/lib/permissions/permissionsRegistry";
import {
  SMART_MODES,
  TOKEN_SAVER_FIELDS,
  applyQuickPermission,
  applySmartMode,
  getControlState,
  isValidRuleName,
  runAutoDetect,
  runOptimizeNow,
  setAutoConfig,
  setTokenSaverField,
  toggleRule,
} from "@/lib/control/controlRegistry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "NATIVE_PERMISSIONS_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];
const AUTO_DETECT_ALLOWED_KEYS = new Set(["action", "cwd", "prompt", "trigger", "apply"]);

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
  }
  return true;
}

function parseExactPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "mode.apply": {
      const hasReap = Object.prototype.hasOwnProperty.call(body, "reapIdle");
      const expected = hasReap ? ["action", "modeId", "reapIdle"] : ["action", "modeId"];
      if (!hasExactKeys(body, expected)) return null;
      if (typeof body.modeId !== "string" || !SMART_MODES.some((m) => m.id === body.modeId)) {
        return null;
      }
      if (hasReap && typeof body.reapIdle !== "boolean") return null;
      return { action: body.action, modeId: body.modeId, reapIdle: hasReap ? body.reapIdle : false };
    }
    case "rule.toggle": {
      if (!hasExactKeys(body, ["action", "harness", "name", "enabled"])) return null;
      if (body.harness !== "claude" && body.harness !== "gemini") return null;
      if (!isValidRuleName(body.name)) return null;
      if (typeof body.enabled !== "boolean") return null;
      return { action: body.action, harness: body.harness, name: body.name, enabled: body.enabled };
    }
    case "tokenSaver.toggle": {
      if (!hasExactKeys(body, ["action", "field", "enabled"])) return null;
      if (typeof body.field !== "string" || !TOKEN_SAVER_FIELDS.includes(body.field)) return null;
      if (typeof body.enabled !== "boolean") return null;
      return { action: body.action, field: body.field, enabled: body.enabled };
    }
    case "permissions.quick": {
      if (!hasExactKeys(body, ["action", "target", "value"])) return null;
      if (typeof body.target !== "string") return null;
      if (body.target === "claude.defaultMode") {
        if (typeof body.value !== "string" || !CLAUDE_MODES.includes(body.value)) return null;
      } else if (body.target === "claude.denyAll") {
        if (typeof body.value !== "boolean") return null;
      } else if (body.target === "hermes.approvals.mode") {
        if (body.value !== "off" && body.value !== "manual" && body.value !== "smart") return null;
      } else if (body.target === "hermes.hardStop") {
        if (typeof body.value !== "boolean") return null;
      } else {
        return null;
      }
      return { action: body.action, target: body.target, value: body.value };
    }
    case "ops.optimizeNow": {
      if (!hasExactKeys(body, ["action"])) return null;
      return { action: body.action };
    }
    case "auto.setConfig": {
      const hasUltraLean = Object.prototype.hasOwnProperty.call(body, "ultraLeanMcp");
      const expected = hasUltraLean
        ? ["action", "autoSwitchEnabled", "modeLocked", "autoReapOnSwitch", "ultraLeanMcp"]
        : ["action", "autoSwitchEnabled", "modeLocked", "autoReapOnSwitch"];
      if (!hasExactKeys(body, expected)) {
        return null;
      }
      if (
        typeof body.autoSwitchEnabled !== "boolean" ||
        typeof body.modeLocked !== "boolean" ||
        typeof body.autoReapOnSwitch !== "boolean" ||
        (hasUltraLean && typeof body.ultraLeanMcp !== "boolean")
      ) {
        return null;
      }
      return {
        action: body.action,
        autoSwitchEnabled: body.autoSwitchEnabled,
        modeLocked: body.modeLocked,
        autoReapOnSwitch: body.autoReapOnSwitch,
        ...(hasUltraLean ? { ultraLeanMcp: body.ultraLeanMcp } : {}),
      };
    }
    case "auto.detect": {
      for (const key of Object.keys(body)) {
        if (!AUTO_DETECT_ALLOWED_KEYS.has(key)) return null;
      }
      const hasCwd = Object.prototype.hasOwnProperty.call(body, "cwd");
      if (hasCwd && (typeof body.cwd !== "string" || body.cwd.length > 512 || body.cwd.includes("\0"))) {
        return null;
      }
      const hasPrompt = Object.prototype.hasOwnProperty.call(body, "prompt");
      if (hasPrompt && (typeof body.prompt !== "string" || body.prompt.length > 2000)) {
        return null;
      }
      const hasTrigger = Object.prototype.hasOwnProperty.call(body, "trigger");
      if (hasTrigger && body.trigger !== "prompt" && body.trigger !== "session") {
        return null;
      }
      const hasApply = Object.prototype.hasOwnProperty.call(body, "apply");
      if (hasApply && typeof body.apply !== "boolean") {
        return null;
      }
      return {
        action: body.action,
        cwd: hasCwd ? body.cwd : "",
        prompt: hasPrompt ? body.prompt : "",
        trigger: hasTrigger ? body.trigger : "prompt",
        apply: hasApply ? body.apply : false,
      };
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
    return jsonResponse(await getControlState(auth.settings), 200);
  } catch {
    return jsonResponse({ error: "Failed to read native control state" }, 500);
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

  const parsed = parseExactPayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    let actionResult;
    if (parsed.action === "mode.apply") {
      actionResult = await applySmartMode(parsed.modeId, { reapIdle: parsed.reapIdle });
      invalidateKnowledgeCache();
    } else if (parsed.action === "rule.toggle") {
      actionResult = await toggleRule(parsed.harness, parsed.name, parsed.enabled);
      invalidateKnowledgeCache();
    } else if (parsed.action === "tokenSaver.toggle") {
      actionResult = await setTokenSaverField(parsed.field, parsed.enabled);
    } else if (parsed.action === "permissions.quick") {
      actionResult = await applyQuickPermission(parsed.target, parsed.value);
    } else if (parsed.action === "ops.optimizeNow") {
      actionResult = await runOptimizeNow();
      invalidateKnowledgeCache();
    } else if (parsed.action === "auto.setConfig") {
      actionResult = await setAutoConfig({
        autoSwitchEnabled: parsed.autoSwitchEnabled,
        modeLocked: parsed.modeLocked,
        autoReapOnSwitch: parsed.autoReapOnSwitch,
        ...(parsed.ultraLeanMcp !== undefined ? { ultraLeanMcp: parsed.ultraLeanMcp } : {}),
      });
    } else if (parsed.action === "auto.detect") {
      actionResult = await runAutoDetect({
        cwd: parsed.cwd,
        prompt: parsed.prompt,
        trigger: parsed.trigger,
        apply: parsed.apply,
      });
    }

    if (parsed.action !== "auto.detect") {
      emitMeshSignal("control", {
        action: parsed.action,
        detail: parsed.modeId || parsed.field || parsed.name || parsed.target || "updated",
      });
    }

    const freshSettings = await getSettings();
    const state = await getControlState(freshSettings);
    return jsonResponse({ ...state, actionResult }, 200);
  } catch (err) {
    if (err?.statusCode === 400) {
      return jsonResponse({ error: err.message || "Invalid request" }, 400);
    }
    if (err?.statusCode === 404) {
      return jsonResponse({ error: err.message || "Not found" }, 404);
    }
    return jsonResponse({ error: "Failed to update native control" }, 500);
  }
}
