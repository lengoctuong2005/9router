import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS, isPermanentAccountUnusableError } from "open-sse/config/errorConfig.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { recordProviderAuthOutcome } from "@/lib/providers/healthHeatmap.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import {
  getAntigravityQuotaCache,
  getAntigravityModelQuota,
  isAntigravityModelUnsupportedBySnapshot,
} from "./antigravityQuota.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { recoverClaudeRateLimitLocks, isClaudeUsageAvailable } from "./claudeQuotaRecovery.js";
import * as log from "../utils/logger.js";
import { startOauthSweeper } from "./oauthSweeper.js";
import { selectAccountsBinPacked } from "@/shared/services/quotaBinPacking.js";

// Providers whose usage endpoint can prove an upstream rate limit was reset early.
const RATE_LIMIT_RECOVERY = {
  codex: recoverCodexRateLimitLocks,
  claude: recoverClaudeRateLimitLocks,
};

const selectionMutexes = new Map();
const STICKY_TTL_MS = 1_800_000;
const STICKY_MAX_ENTRIES = 2000;

function getStickyAccountsMap() {
  return (globalThis._9routerStickyAccounts ??= new Map());
}

const AG_CAPS_STALE_MS = 24 * 60 * 60 * 1000;

function normalizeAgModelKey(value) {
  return String(value || "")
    .replace(/^[^/]+\//, "")
    .replace(/\([^()]+\)\s*$/, "")
    .replace(/\[[^\]]+\]\s*$/, "")
    .trim()
    .toLowerCase()
    .replace(/(\d)\.(\d)/g, "$1-$2");
}

function getAgGatedFamily(normalizedModel) {
  if (/^gemini-4-neon(?:$|-)/.test(normalizedModel)) return "neon4";
  if (/^gemini-4-argon(?:$|-)/.test(normalizedModel)) return "argon4";
  if (/^gemini-4-carbon(?:$|-)/.test(normalizedModel)) return "carbon4";
  if (/^claude-opus-5-5(?:$|-)/.test(normalizedModel)) return "opus55";
  if (/^claude-opus-4-6(?:$|-)/.test(normalizedModel)) return "opus46";
  if (/^claude-sonnet-5-5(?:$|-)/.test(normalizedModel)) return "sonnet55";
  return null;
}

export function isModelBlockedByAgCaps(agCaps, model) {
  if (!agCaps || typeof agCaps !== "object" || !model) return false;
  if (agCaps.updatedAt) {
    const updatedMs = Date.parse(agCaps.updatedAt);
    if (Number.isFinite(updatedMs) && Date.now() - updatedMs > AG_CAPS_STALE_MS) {
      return false;
    }
  }
  const normalized = normalizeAgModelKey(model);
  const gatedFamily = getAgGatedFamily(normalized);
  if (!gatedFamily) return false;

  if (Array.isArray(agCaps.availableModels) && agCaps.availableModels.length > 0) {
    const normAvail = agCaps.availableModels.map(normalizeAgModelKey);
    const basePrefix = normalized.replace(/(?:-(?:low|medium|high|xhigh|max|extra|thinking|agentic))+$/, "");
    if (normAvail.some((m) => m === normalized || m === basePrefix || m.startsWith(`${basePrefix}-`))) {
      return false;
    }
    return true;
  }
  if (gatedFamily === "neon4" && agCaps.hasNeon4 === false) return true;
  if (gatedFamily === "argon4" && agCaps.hasArgon4 === false) return true;
  if (gatedFamily === "carbon4" && agCaps.hasCarbon4 === false) return true;
  if (gatedFamily === "opus55" && agCaps.hasOpus55 === false) return true;
  if (gatedFamily === "opus46" && agCaps.hasOpus46 === false) return true;
  if (gatedFamily === "sonnet55" && agCaps.hasSonnet55 === false) return true;
  return false;
}

function isDeprioritizedConnection(c) {
  if (!c) return false;
  if (c.testStatus === "unavailable") return true;
  const err = String(c.lastError || "").toLowerCase();
  return err.includes("invalid_grant") || /\b401\b/.test(err);
}

export function clearStickyAccountsForTests() {
  getStickyAccountsMap().clear();
}

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 * @param {object} options - Optional connection selection constraints
 * @param {string} [options.authType] - Require connections of the given authentication type
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, options);
  const providerId = resolveProviderId(provider);
  const recoverRateLimitLocks = RATE_LIMIT_RECOVERY[providerId];
  if (options?.readOnly === true || !recoverRateLimitLocks) return credentials;

  // A Codex or Claude usage limit can be reset outside 9router (for example a
  // reset credit/grant consumed in the vendor app). The model lock only stores
  // the old reset deadline, so ask the live usage endpoint whether it still holds.
  // While another account serves the request, probe the locked ones in the
  // background (throttled per connection) so a reset is picked up without delay.
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(providerId, model);
    return credentials;
  }

  // Every account is locked: wait for the probe, then select again.
  if (!await recoverRateLimitLocks(providerId, model)) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, options);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const readOnly = options?.readOnly === true;
  if (!readOnly && !process.env.VITEST && process.env.NODE_ENV !== "test") {
    startOauthSweeper();
  }
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  const requiredAuthType = options?.authType;
  const providerId = resolveProviderId(provider);
  const currentMutex = selectionMutexes.get(providerId) || Promise.resolve();
  let resolveMutex;
  const nextMutex = new Promise(resolve => { resolveMutex = resolve; });
  selectionMutexes.set(providerId, nextMutex);

  try {
    await currentMutex;

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      if (readOnly) return { id: "noauth", connectionId: "noauth", isActive: true };
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    const activeConnections = await getProviderConnections({ provider: providerId, isActive: true });
    const connections = requiredAuthType
      ? activeConnections.filter((connection) => connection.authType === requiredAuthType)
      : activeConnections;
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity" || providerId === "agy";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections.
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      if (isAntigravity && model) {
        const agCaps = c.providerSpecificData?.antigravityCapabilities;
        if (isModelBlockedByAgCaps(agCaps, model)) {
          return false;
        }
      }
      if (isAntigravity && model && antigravityQuotaCache) {
        const connQuotas = antigravityQuotaCache.get(c.id);
        if (isAntigravityModelUnsupportedBySnapshot(connQuotas, model)) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CAPABILITY_SKIP ${model} — model absent from cached snapshot`);
          return false;
        }
        const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const connQuotas = antigravityQuotaCache.get(c.id);
          if (isAntigravityModelUnsupportedBySnapshot(connQuotas, model)) return;
          const quota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    const healthyConnections = availableConnections.filter((c) => !isDeprioritizedConnection(c));
    const deprioritizedConnections = availableConnections.filter(isDeprioritizedConnection);
    const candidatePool = healthyConnections.length > 0 ? healthyConnections : deprioritizedConnections;

    const sessionStickyKey = options?.sessionStickyKey || null;
    const stickyKey = sessionStickyKey ? `${sessionStickyKey}::${providerId}::${model || ""}` : null;

    if (readOnly) return { connectionId: candidatePool[0].id };
    let connection;
    if (preferredConnectionId) {
      connection = candidatePool.find((c) => c.id === preferredConnectionId)
        || availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (!connection && stickyKey && healthyConnections.length > 0 && strategy !== "bin-packing") {
      const stickyMap = getStickyAccountsMap();
      const stickyEntry = stickyMap.get(stickyKey);
      if (stickyEntry) {
        if (stickyEntry.expiresAt > Date.now()) {
          connection = healthyConnections.find((c) => c.id === stickyEntry.connectionId);
        } else {
          stickyMap.delete(stickyKey);
        }
      }
    }
    if (connection) {
    } else if (strategy === "bin-packing") {
      const enrichedPool = isAntigravity && model && antigravityQuotaCache
        ? candidatePool.map((c) => {
            if (c.providerSpecificData?.quotaSnapshot || c.quota) return c;
            const connQuotas = antigravityQuotaCache.get(c.id);
            const agQuota = getAntigravityModelQuota(connQuotas, model) || connQuotas?.[model];
            if (!agQuota) return c;
            const pct = typeof agQuota.remainingPercentage === "number" ? agQuota.remainingPercentage : null;
            return {
              ...c,
              quota: {
                remainingRatio: pct !== null ? Math.max(0, Math.min(1, pct > 1 ? pct / 100 : pct)) : null,
                resetAt: agQuota.resetAt || null,
              },
            };
          })
        : candidatePool;
      const packed = selectAccountsBinPacked(enrichedPool, {
        estimatedTokens: Number(options?.estimatedTokens) || 0,
        preferredConnectionId,
      });
      connection = packed[0];
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      const byRecency = [...candidatePool].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        connection = current;
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        const sortedByOldest = [...candidatePool].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      connection = candidatePool[0];
    }

    if (stickyKey && connection && !isDeprioritizedConnection(connection)) {
      const stickyMap = getStickyAccountsMap();
      if (stickyMap.has(stickyKey)) stickyMap.delete(stickyKey);
      while (stickyMap.size >= STICKY_MAX_ENTRIES) {
        stickyMap.delete(stickyMap.keys().next().value);
      }
      stickyMap.set(stickyKey, { connectionId: connection.id, expiresAt: Date.now() + STICKY_TTL_MS });
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      // Eligible accounts left for this request. Executors use it to tell whether an
      // in-stream overload can still fail over to another account.
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
    if (selectionMutexes.get(providerId) === nextMutex) {
      selectionMutexes.delete(providerId);
    }
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);

  let shouldFallback, cooldownMs, newBackoffLevel, modelScoped = false, accountWide = false, autoDisable = false;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    const resolvedProviderId = resolveProviderId(provider);
    cooldownMs = (resolvedProviderId === "antigravity" || resolvedProviderId === "agy" || resolvedProviderId === "claude")
      ? resetsAtMs - Date.now()
      : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel, modelScoped = false, accountWide = false, autoDisable = false } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  let reason = typeof errorText === "string" ? errorText.trim() : "Provider error";
  const prefixMatch = reason.match(/^(\[\d+\]:\s*)([\s\S]+)$/);
  const prefix = prefixMatch ? prefixMatch[1] : "";
  const payload = prefixMatch ? prefixMatch[2].trim() : reason;
  if (payload.startsWith("{")) {
    try {
      const parsed = JSON.parse(payload);
      const msg = parsed?.error?.message || parsed?.message;
      if (typeof msg === "string" && msg.trim()) {
        reason = `${prefix}${msg.trim()}`;
      }
    } catch {}
  }
  reason = reason.replace(/\s+/g, " ").slice(0, 200);
  const shouldAutoDisable = Boolean(autoDisable || isPermanentAccountUnusableError(status, errorText));
  const nowIso = new Date().toISOString();
  const lockUpdate = buildModelLockUpdate((githubResetAtMs || accountWide || shouldAutoDisable) ? null : model, cooldownMs);

  const connectionUpdates = {
    ...lockUpdate,
    ...(!modelScoped || !model || shouldAutoDisable || [401, 402, 403, 429].includes(Number(status)) ? { testStatus: "unavailable" } : {}),
    lastError: reason,
    errorCode: status,
    lastErrorAt: nowIso,
    backoffLevel: newBackoffLevel ?? backoffLevel,
  };

  if (shouldAutoDisable) {
    connectionUpdates.isActive = false;
    connectionUpdates.providerSpecificData = {
      ...(conn?.providerSpecificData || {}),
      autoDisabledAt: nowIso,
      autoDisabledReason: reason,
      autoDisabledCode: Number(status) || null,
    };
  }

  await updateProviderConnection(connectionId, connectionUpdates);

  if (shouldAutoDisable) {
    await recordProviderAuthOutcome({
      connectionId,
      provider: provider || conn?.provider || null,
      email: conn?.email || conn?.name || "",
      statusCode: Number(status) || 403,
      errorText: reason,
      permanent: true,
    }).catch(() => {});
  }

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn(
    "AUTH",
    shouldAutoDisable
      ? `${connName} auto-disabled [${status}]: ${reason}`
      : `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`
  );

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return shouldAutoDisable
    ? { shouldFallback: true, cooldownMs, autoDisabled: true }
    : { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  await updateProviderConnection(connectionId, clearObj);
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside 9router). Other errors (401/403/5xx) are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when usage proves capacity.
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  // Clear the released locks plus any expired ones.
  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
