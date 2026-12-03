import { getSettings, updateSettings } from "@/lib/localDb";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  CLAUDE_DENY_PRESETS,
  CLAUDE_MODES,
  evaluatePermissionDryRun,
  getPermissionsState,
  getWorkspacePermissionProfile,
  grantJitPermission,
  hardenHostFilePermissions,
  isValidHermesPolicyField,
  listJitPermissions,
  probeStackHealth,
  reapMcpChildren,
  restartMcpBridge,
  revokeJitPermission,
  setClaudeDefaultMode,
  setHermesPolicy,
  setWorkspacePermissionProfile,
  toggleClaudeDenyPreset,
} from "@/lib/permissions/permissionsRegistry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_PERMISSIONS_ADMIN_ORIGIN",
  "NATIVE_HOOKS_ADMIN_ORIGIN",
  "NATIVE_MCP_ADMIN_ORIGIN",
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

function parseExactPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "claude.setMode": {
      if (!hasExactKeys(body, ["action", "defaultMode"])) return null;
      if (typeof body.defaultMode !== "string" || !CLAUDE_MODES.includes(body.defaultMode)) return null;
      return { action: body.action, defaultMode: body.defaultMode };
    }
    case "claude.toggleDenyPreset": {
      if (!hasExactKeys(body, ["action", "presetId", "enabled"])) return null;
      if (typeof body.presetId !== "string" || !CLAUDE_DENY_PRESETS.some((p) => p.id === body.presetId)) {
        return null;
      }
      if (typeof body.enabled !== "boolean") return null;
      return { action: body.action, presetId: body.presetId, enabled: body.enabled };
    }
    case "hermes.setPolicy": {
      if (!hasExactKeys(body, ["action", "field", "value"])) return null;
      if (typeof body.field !== "string" || !isValidHermesPolicyField(body.field, body.value)) {
        return null;
      }
      return { action: body.action, field: body.field, value: body.value };
    }
    case "router.setTunnelDashboardAccess": {
      if (!hasExactKeys(body, ["action", "enabled"])) return null;
      if (typeof body.enabled !== "boolean") return null;
      return { action: body.action, enabled: body.enabled };
    }
    case "files.hardenPermissions": {
      if (!hasExactKeys(body, ["action"])) return null;
      return { action: body.action };
    }
    case "ops.restartMcpBridge": {
      if (!hasExactKeys(body, ["action"])) return null;
      return { action: body.action };
    }
    case "ops.reapMcpChildren": {
      if (!hasExactKeys(body, ["action"])) return null;
      return { action: body.action };
    }
    case "jit.grant": {
      const keys = Object.keys(body);
      const allowed = new Set(["action", "sessionId", "scope", "target", "ttlMinutes", "maxUses", "reason"]);
      if (!keys.every((k) => allowed.has(k))) return null;
      if (typeof body.sessionId !== "string" || typeof body.target !== "string") return null;
      if (body.scope !== undefined && typeof body.scope !== "string") return null;
      if (body.ttlMinutes !== undefined && !Number.isInteger(body.ttlMinutes)) return null;
      if (body.maxUses !== undefined && !Number.isInteger(body.maxUses)) return null;
      if (body.reason !== undefined && typeof body.reason !== "string") return null;
      return {
        action: body.action,
        sessionId: body.sessionId,
        scope: body.scope ?? "shell",
        target: body.target,
        ttlMinutes: body.ttlMinutes ?? 15,
        maxUses: body.maxUses ?? 3,
        reason: body.reason ?? "",
      };
    }
    case "jit.revoke": {
      if (!hasExactKeys(body, ["action", "id"])) return null;
      if (typeof body.id !== "string" || !/^[a-f0-9]{16}$/.test(body.id.trim())) return null;
      return { action: body.action, id: body.id.trim() };
    }
    case "dryRun.evaluate": {
      const keys = Object.keys(body);
      const allowed = new Set(["action", "command", "targetPath", "sessionId", "cwd"]);
      if (!keys.every((k) => allowed.has(k))) return null;
      if (body.command !== undefined && typeof body.command !== "string") return null;
      if (body.targetPath !== undefined && typeof body.targetPath !== "string") return null;
      if (body.sessionId !== undefined && typeof body.sessionId !== "string") return null;
      if (body.cwd !== undefined && typeof body.cwd !== "string") return null;
      if (!body.command?.trim() && !body.targetPath?.trim()) return null;
      return {
        action: body.action,
        command: body.command ?? "",
        targetPath: body.targetPath ?? "",
        sessionId: body.sessionId ?? "",
        cwd: body.cwd ?? "",
      };
    }
    case "workspace.getProfile": {
      if (!hasExactKeys(body, ["action", "cwd"])) return null;
      if (typeof body.cwd !== "string" || !body.cwd.trim() || body.cwd.length > 512) return null;
      return { action: body.action, cwd: body.cwd.trim() };
    }
    case "workspace.setProfile": {
      if (!hasExactKeys(body, ["action", "cwd", "rules"])) return null;
      if (typeof body.cwd !== "string" || !body.cwd.trim() || body.cwd.length > 512) return null;
      if (!Array.isArray(body.rules) || body.rules.length > 200) return null;
      return { action: body.action, cwd: body.cwd.trim(), rules: body.rules };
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
    let forceFresh = false;
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      forceFresh = url.searchParams.get("fresh") === "1";
    } catch {}
    const stackHealth = await probeStackHealth({ forceFresh });
    return jsonResponse({ ...getPermissionsState(auth.settings), stackHealth, jitLeases: listJitPermissions() }, 200);
  } catch {
    return jsonResponse({ error: "Failed to read native permissions" }, 500);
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
    let settings = auth.settings;
    if (parsed.action === "claude.setMode") {
      await setClaudeDefaultMode(parsed.defaultMode);
    } else if (parsed.action === "claude.toggleDenyPreset") {
      await toggleClaudeDenyPreset(parsed.presetId, parsed.enabled);
    } else if (parsed.action === "hermes.setPolicy") {
      await setHermesPolicy(parsed.field, parsed.value);
    } else if (parsed.action === "router.setTunnelDashboardAccess") {
      await updateSettings({ tunnelDashboardAccess: parsed.enabled });
      settings = await getSettings();
    } else if (parsed.action === "files.hardenPermissions") {
      await hardenHostFilePermissions();
    } else if (parsed.action === "ops.restartMcpBridge") {
      await restartMcpBridge();
    } else if (parsed.action === "ops.reapMcpChildren") {
      await reapMcpChildren();
    } else if (parsed.action === "jit.grant") {
      try {
        await grantJitPermission(parsed);
      } catch (err) {
        return jsonResponse({ error: err?.message || "Invalid JIT lease parameters" }, 400);
      }
    } else if (parsed.action === "jit.revoke") {
      await revokeJitPermission(parsed.id);
    } else if (parsed.action === "dryRun.evaluate") {
      const dryRunResult = await evaluatePermissionDryRun(parsed);
      const stackHealth = await probeStackHealth({ forceFresh: false });
      return jsonResponse(
        { ...getPermissionsState(settings), stackHealth, jitLeases: listJitPermissions(), dryRunResult },
        200
      );
    } else if (parsed.action === "workspace.getProfile") {
      const workspaceProfile = getWorkspacePermissionProfile(parsed.cwd);
      const stackHealth = await probeStackHealth({ forceFresh: false });
      return jsonResponse(
        { ...getPermissionsState(settings), stackHealth, jitLeases: listJitPermissions(), workspaceProfile },
        200
      );
    } else if (parsed.action === "workspace.setProfile") {
      let workspaceProfile;
      try {
        workspaceProfile = await setWorkspacePermissionProfile(parsed.cwd, parsed.rules);
      } catch (err) {
        return jsonResponse({ error: err?.message || "Invalid workspace permission profile" }, 400);
      }
      const stackHealth = await probeStackHealth({ forceFresh: false });
      return jsonResponse(
        { ...getPermissionsState(settings), stackHealth, jitLeases: listJitPermissions(), workspaceProfile },
        200
      );
    }

    const stackHealth = await probeStackHealth({ forceFresh: true });
    return jsonResponse({ ...getPermissionsState(settings), stackHealth, jitLeases: listJitPermissions() }, 200);
  } catch {
    return jsonResponse({ error: "Failed to update native permissions" }, 500);
  }
}
