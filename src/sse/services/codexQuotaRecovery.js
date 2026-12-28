import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { MODEL_LOCK_ALL, MODEL_LOCK_PREFIX, isModelLockActive } from "open-sse/services/accountFallback.js";
import { getModelQuotaFamily } from "open-sse/config/providerModels.js";
import { getCodexUsage } from "open-sse/services/usage.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 3 min instead of adding one GET per request.
const PROBE_TTL_MS = 180_000;
const probeTimes = new Map();

function buildProxyOptions(config = {}) {
  return {
    proxyPoolId: config.proxyPoolId || null,
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: config.strictProxy === true,
  };
}

function getCodexQuotaFamily(model) {
  const base = String(model || "").replace(/\([^()]+\)\s*$/, "").trim();
  const declared = base ? getModelQuotaFamily("cx", base) : null;
  if (declared && declared !== "normal") return declared;
  if (base.endsWith("-review")) return "review";
  if (/spark/i.test(base)) return "spark";
  return "normal";
}

function isQuotaFamilyRecovered(usage, family) {
  if (!usage || typeof usage !== "object") return false;
  if (family === "review") return usage.reviewLimitReached === false;
  if (family === "spark") return usage.sparkLimitReached === false;
  return usage.limitReached === false;
}

function isAllFamiliesRecovered(usage) {
  if (!usage || typeof usage !== "object") return false;
  const flags = [usage.limitReached, usage.reviewLimitReached, usage.sparkLimitReached]
    .filter((value) => typeof value === "boolean");
  return flags.length > 0 && flags.every((value) => value === false);
}

function buildRecoveredLocksUpdate(connection, usage, now) {
  const clearAll = isAllFamiliesRecovered(usage);
  const updates = {};
  let hasActiveRemaining = false;

  for (const [key, value] of Object.entries(connection)) {
    if (!key.startsWith(MODEL_LOCK_PREFIX)) continue;
    const isActive = Boolean(value && new Date(value).getTime() > now);
    if (key === MODEL_LOCK_ALL) {
      if (clearAll) {
        if (value !== null && value !== undefined) updates[key] = null;
      } else if (isActive) {
        hasActiveRemaining = true;
      }
      continue;
    }
    const lockModel = key.slice(MODEL_LOCK_PREFIX.length);
    if (isQuotaFamilyRecovered(usage, getCodexQuotaFamily(lockModel))) {
      if (value !== null && value !== undefined) updates[key] = null;
    } else if (isActive) {
      hasActiveRemaining = true;
    }
  }

  return { updates, hasActiveRemaining };
}

async function probeConnection(conn, model) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `codex | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const usage = await getCodexUsage(connection.accessToken, proxyOptions);
    if (!isQuotaFamilyRecovered(usage, getCodexQuotaFamily(model))) return false;

    const wasBlocked = isModelLockActive(connection, model);
    const { updates, hasActiveRemaining } = buildRecoveredLocksUpdate(connection, usage, Date.now());
    if (Object.keys(updates).length === 0) return false;

    if (!hasActiveRemaining) {
      updates.testStatus = "active";
    }

    await updateProviderConnection(connection.id, updates);
    const nextConnection = { ...connection, ...updates };
    const unblocked = wasBlocked && !isModelLockActive(nextConnection, model);
    if (unblocked) {
      log.info("AUTH", `codex | upstream usage reset detected, cleared locks for ${connection.id?.slice(0, 8)}`);
    }
    return unblocked;
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

export async function recoverCodexRateLimitLocks(providerId, model) {
  if (providerId !== "codex") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      isModelLockActive(conn, model) && Number(conn.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn, model)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery failed: ${error.message}`);
    return false;
  }
}
