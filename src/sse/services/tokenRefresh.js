// Re-export from open-sse with local logger
import crypto from "node:crypto";
import * as log from "../utils/logger.js";
import * as localDb from "../../lib/localDb.js";

function callLocalDb(fnName, ...args) {
  let fn = null;
  try {
    fn = localDb?.[fnName];
  } catch {}
  return typeof fn === "function" ? fn(...args) : undefined;
}

const getProviderConnectionById = (...args) => callLocalDb("getProviderConnectionById", ...args);
const updateProviderConnection = (...args) => callLocalDb("updateProviderConnection", ...args);
import {
  getProjectIdForConnection,
  invalidateProjectId,
  removeConnection,
} from "open-sse/services/projectId.js";
import {
  TOKEN_EXPIRY_BUFFER_MS as BUFFER_MS,
  refreshAccessToken as _refreshAccessToken,
  refreshClaudeOAuthToken as _refreshClaudeOAuthToken,
  refreshGoogleToken as _refreshGoogleToken,
  refreshCodexToken as _refreshCodexToken,
  refreshIflowToken as _refreshIflowToken,
  refreshGitHubToken as _refreshGitHubToken,
  refreshCopilotToken as _refreshCopilotToken,
  getAccessToken as _getAccessToken,
  refreshTokenByProvider as _refreshTokenByProvider,
  formatProviderCredentials as _formatProviderCredentials,
  getAllAccessTokens as _getAllAccessTokens,
  refreshKiroToken as _refreshKiroToken,
  refreshNousToken as _refreshNousToken,
  getRefreshLeadMs as _getRefreshLeadMs
} from "open-sse/services/tokenRefresh.js";
import {
  refreshProviderCredentials as _refreshProviderCredentials,
  shouldRefreshCredentials as _shouldRefreshCredentials,
} from "open-sse/services/oauthCredentialManager.js";
import { isPermanentAccountUnusableError } from "open-sse/config/errorConfig.js";
import { recordProviderAuthOutcome } from "@/lib/providers/healthHeatmap.js";

export const TOKEN_EXPIRY_BUFFER_MS = BUFFER_MS;

// ─── Re-exports wrapped with local logger ─────────────────────────────────────

export const refreshAccessToken = (provider, refreshToken, credentials) =>
  _refreshAccessToken(provider, refreshToken, credentials, log);

export const refreshClaudeOAuthToken = (refreshToken) =>
  _refreshClaudeOAuthToken(refreshToken, log);

export const refreshGoogleToken = (refreshToken, clientId, clientSecret) =>
  _refreshGoogleToken(refreshToken, clientId, clientSecret, log);

export const refreshCodexToken = (refreshToken) =>
  _refreshCodexToken(refreshToken, log);

export const refreshIflowToken = (refreshToken) =>
  _refreshIflowToken(refreshToken, log);

export const refreshGitHubToken = (refreshToken) =>
  _refreshGitHubToken(refreshToken, log);

export const refreshCopilotToken = (githubAccessToken) =>
  _refreshCopilotToken(githubAccessToken, log);

export const refreshKiroToken = (refreshToken, providerSpecificData) =>
  _refreshKiroToken(refreshToken, providerSpecificData, log);

export const refreshNousToken = (refreshToken) =>
  _refreshNousToken(refreshToken, log);

export const getAccessToken = (provider, credentials) =>
  _getAccessToken(provider, credentials, log);

export const refreshTokenByProvider = (provider, credentials) =>
  _refreshTokenByProvider(provider, credentials, log);

export const formatProviderCredentials = (provider, credentials) =>
  _formatProviderCredentials(provider, credentials, log);

export const getAllAccessTokens = (userInfo) =>
  _getAllAccessTokens(userInfo, log);

export const shouldRefreshCredentials = (provider, credentials) =>
  _shouldRefreshCredentials(provider, credentials);

// ─── Lifecycle hook ───────────────────────────────────────────────────────────

/**
 * Call this when a connection is fully closed / removed.
 * Aborts any in-flight projectId fetch and evicts its cache entry,
 * preventing the module-level Maps from accumulating stale entries.
 *
 * @param {string} connectionId
 */
export function releaseConnection(connectionId) {
  if (!connectionId) return;
  removeConnection(connectionId);
  log.debug("TOKEN_REFRESH", "Released connection resources", { connectionId });
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Compute an ISO expiry timestamp from a relative expiresIn (seconds).
 * @param {number} expiresIn
 * @returns {string}
 */
function toExpiresAt(expiresIn) {
  return new Date(Date.now() + expiresIn * 1000).toISOString();
}

function normalizeExpiresAt(expiresAt) {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

/**
 * Providers that carry a real Google project ID.
 * @param {string} provider
 * @returns {boolean}
 */
function needsProjectId(provider) {
  return provider === "antigravity" || provider === "agy" || provider === "gemini-cli";
}

/**
 * Non-blocking: fetch the project ID for a connection after a token refresh and
 * persist it to localDb.  Invalidates the stale cached value first so the fetch
 * always retrieves a fresh one.
 *
 * @param {string} provider
 * @param {string} connectionId
 * @param {string} accessToken
 */
function _refreshProjectId(provider, connectionId, accessToken) {
  if (!needsProjectId(provider) || !connectionId || !accessToken) return;

  // Invalidate the stale cached entry so getProjectIdForConnection does a real fetch
  invalidateProjectId(connectionId);

  // Lazy resolution: Do not eagerly trigger onboardUser during background token refresh.
  // Eagerly fetching projectId across multiple accounts simultaneously triggers Google Cloud anti-abuse / rate limits.
  // Runtime handlers (e.g. chat handler) will lazily call getProjectIdForConnection() on demand.
  if (process.env.EAGER_PROJECT_ID_REFRESH === "true") {
    getProjectIdForConnection(connectionId, accessToken, provider)
      .then((projectId) => {
        if (!projectId) return;
        updateProviderCredentials(connectionId, { projectId }).catch((err) => {
          log.debug("TOKEN_REFRESH", "Failed to persist refreshed projectId", {
            connectionId,
            error: err?.message ?? err,
          });
        });
      })
      .catch((err) => {
        log.debug("TOKEN_REFRESH", "Failed to fetch projectId after token refresh", {
          connectionId,
          error: err?.message ?? err,
        });
      });
  }
}

// ─── Local-specific: persist credentials to localDb ──────────────────────────

/**
 * Persist updated credentials for a connection to localDb.
 * Only fields that are present in `newCredentials` are written.
 *
 * @param {string} connectionId
 * @param {object} newCredentials
 * @returns {Promise<boolean>}
 */
export async function updateProviderCredentials(connectionId, newCredentials) {
  try {
    const updates = {};

    if (newCredentials.accessToken)         updates.accessToken  = newCredentials.accessToken;
    if (newCredentials.refreshToken)        updates.refreshToken = newCredentials.refreshToken;
    if (newCredentials.apiKey)              updates.apiKey       = newCredentials.apiKey;
    if (newCredentials.idToken)             updates.idToken = newCredentials.idToken;
    if (newCredentials.lastRefreshAt)       updates.lastRefreshAt = newCredentials.lastRefreshAt;
    if (newCredentials.expiresAt)           updates.expiresAt = newCredentials.expiresAt;
    if (newCredentials.expiresIn) {
      updates.expiresAt = toExpiresAt(newCredentials.expiresIn);
      updates.expiresIn = newCredentials.expiresIn;
    } else if (newCredentials.expiresAt) {
      const expiresAt = normalizeExpiresAt(newCredentials.expiresAt);
      if (expiresAt) {
        updates.expiresAt = expiresAt;
        updates.expiresIn = Math.max(1, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
      }
    }
    if (newCredentials.providerSpecificData) {
      updates.providerSpecificData = {
        ...(newCredentials.existingProviderSpecificData || {}),
        ...newCredentials.providerSpecificData,
      };
    }
    if (newCredentials.copilotToken || newCredentials.copilotTokenExpiresAt) {
      updates.providerSpecificData = {
        ...(updates.providerSpecificData || newCredentials.existingProviderSpecificData || {}),
        ...(newCredentials.copilotToken ? { copilotToken: newCredentials.copilotToken } : {}),
        ...(newCredentials.copilotTokenExpiresAt ? { copilotTokenExpiresAt: newCredentials.copilotTokenExpiresAt } : {}),
      };
    }
    if (newCredentials.projectId)            updates.projectId = newCredentials.projectId;

    const result = await updateProviderConnection(connectionId, updates);
    log.info("TOKEN_REFRESH", "Credentials updated in localDb", {
      connectionId,
      success: !!result
    });
    return !!result;
  } catch (error) {
    log.error("TOKEN_REFRESH", "Error updating credentials in localDb", {
      connectionId,
      error: error.message,
    });
    return false;
  }
}

// ─── Local-specific: proactive token refresh ─────────────────────────────────

/**
 * Check whether the provider token (and, for GitHub, the Copilot token) is
 * about to expire and refresh it proactively.
 *
 * @param {string} provider
 * @param {object} credentials
 * @param {{ force?: boolean }} [options]  force=true skips the on-request lead check
 *   (used by background scheduler which applies a larger lead). Request path omits this.
 * @returns {Promise<object>} updated credentials object
 */
const inFlightRefreshes = new Map();
const directInFlightRefreshes = new Map();
const REFRESH_LEASE_TTL_MS = 30_000;
const REFRESH_LEASE_WAIT_MS = 15_000;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasUsableTokens(tokens) {
  return Boolean(tokens?.accessToken || tokens?.apiKey || tokens?.token || tokens?.copilotToken);
}

function hasNewerDbCredentials(latest, current) {
  if (!latest) return false;
  const latestRefreshMs = Date.parse(latest.lastRefreshAt || "");
  const currentRefreshMs = Date.parse(current?.lastRefreshAt || "");
  if (Number.isFinite(currentRefreshMs)) {
    return Number.isFinite(latestRefreshMs) && latestRefreshMs > currentRefreshMs;
  }
  if (Number.isFinite(latestRefreshMs)) return true;
  if (latest.accessToken && current?.accessToken && latest.accessToken !== current.accessToken) {
    return true;
  }
  if (latest.refreshToken && current?.refreshToken && latest.refreshToken !== current.refreshToken) {
    return true;
  }
  return false;
}

function adoptDbCredentials(creds, latest) {
  if (!latest) return creds;
  return {
    ...creds,
    accessToken: latest.accessToken || creds.accessToken,
    refreshToken: latest.refreshToken || creds.refreshToken,
    apiKey: latest.apiKey || creds.apiKey,
    idToken: latest.idToken || creds.idToken,
    expiresAt: latest.expiresAt || latest.tokenExpiresAt || creds.expiresAt,
    lastRefreshAt: latest.lastRefreshAt || creds.lastRefreshAt,
    providerSpecificData: latest.providerSpecificData
      ? { ...(creds.providerSpecificData || {}), ...latest.providerSpecificData }
      : creds.providerSpecificData,
    copilotToken: latest.providerSpecificData?.copilotToken ?? creds.copilotToken,
    copilotTokenExpiresAt: latest.providerSpecificData?.copilotTokenExpiresAt ?? creds.copilotTokenExpiresAt,
  };
}

export async function withConnectionRefreshLease(
  connectionId,
  fn,
  { ttlMs = REFRESH_LEASE_TTL_MS, waitTimeoutMs = REFRESH_LEASE_WAIT_MS } = {}
) {
  let acquireLease = null;
  let releaseLease = null;
  try {
    acquireLease = localDb.acquireProviderRefreshLease;
    releaseLease = localDb.releaseProviderRefreshLease;
  } catch {}
  if (!connectionId || typeof acquireLease !== "function") {
    return fn({ waitedForPeer: false });
  }
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  const deadline = Date.now() + Math.max(100, waitTimeoutMs);
  let waitedForPeer = false;

  while (true) {
    const lease = await acquireLease(connectionId, owner, ttlMs);
    if (lease?.acquired) {
      try {
        return await fn({ waitedForPeer });
      } finally {
        if (typeof releaseLease === "function") {
          await releaseLease(connectionId, owner).catch(() => {});
        }
      }
    }
    waitedForPeer = true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`OAuth refresh lease timeout for connection ${connectionId}`);
    }
    const baseDelay = Math.min(remaining, Math.max(25, Math.min(90, lease?.retryAfterMs || 50)));
    const jitter = Math.floor(Math.random() * 20);
    await sleepMs(Math.min(remaining, baseDelay + jitter));
  }
}

export async function refreshConnectionWithSingleFlight(provider, connection, refreshFn, options = {}) {
  const connId = connection?.connectionId || connection?.id;
  if (!connId) return refreshFn(connection);
  const key = `${provider}:${connId}`;
  const existing = directInFlightRefreshes.get(key);
  if (existing) return existing;

  const task = withConnectionRefreshLease(connId, async ({ waitedForPeer }) => {
    const latest = await getProviderConnectionById(connId).catch(() => null);
    if (waitedForPeer && latest && hasNewerDbCredentials(latest, connection) && hasUsableTokens(latest)) {
      return {
        accessToken: latest.accessToken,
        refreshToken: latest.refreshToken,
        apiKey: latest.apiKey,
        idToken: latest.idToken,
        expiresAt: latest.expiresAt || latest.tokenExpiresAt,
        lastRefreshAt: latest.lastRefreshAt,
        providerSpecificData: latest.providerSpecificData,
        copilotToken: latest.providerSpecificData?.copilotToken,
        copilotTokenExpiresAt: latest.providerSpecificData?.copilotTokenExpiresAt,
        adoptedFromPeer: true,
      };
    }

    const activeCreds = latest ? adoptDbCredentials({ ...connection, connectionId: connId }, latest) : connection;
    const refreshed = await refreshFn(activeCreds);
    if (hasUsableTokens(refreshed) && options.persist !== false) {
      await updateProviderCredentials(connId, {
        ...refreshed,
        existingProviderSpecificData: activeCreds?.providerSpecificData,
      });
    }
    return refreshed;
  }, options).finally(() => {
    if (directInFlightRefreshes.get(key) === task) {
      directInFlightRefreshes.delete(key);
    }
  });

  directInFlightRefreshes.set(key, task);
  return task;
}

function raceWithSignal(promise, signal, fallbackValue) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(fallbackValue);
  let onAbort = null;
  const abortPromise = new Promise((resolve) => {
    onAbort = () => resolve(fallbackValue);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

export async function checkAndRefreshToken(provider, credentials, options = {}) {
  const signal = options?.signal || null;
  if (signal?.aborted) return credentials;
  const connId = credentials?.connectionId || credentials?.id;
  if (!connId) return raceWithSignal(runCheckAndRefreshToken(provider, credentials, options), signal, credentials);
  const key = `${provider}:${connId}`;
  const existing = inFlightRefreshes.get(key);
  if (existing) {
    const result = await raceWithSignal(existing.task, signal, credentials);
    if (signal?.aborted) return credentials;
    if (options?.force === true && !existing.refreshed) {
      return checkAndRefreshToken(provider, credentials, options);
    }
    return result;
  }
  const entry = { refreshed: false };
  entry.task = runCheckAndRefreshToken(provider, credentials, options, entry).finally(() => {
    if (inFlightRefreshes.get(key) === entry) inFlightRefreshes.delete(key);
  });
  inFlightRefreshes.set(key, entry);
  return raceWithSignal(entry.task, signal, credentials);
}

async function runCheckAndRefreshToken(provider, credentials, options = {}, refreshState = null) {
  let creds = { ...credentials };
  if (!creds.connectionId && creds.id) {
    creds.connectionId = creds.id;
  }

  // Adopt latest DB tokens: OpenAI rotates the refresh token on every refresh, and
  // refreshing with a stale snapshot (reuse) revokes the whole session → account logout.
  if (creds.connectionId) {
    const latest = await getProviderConnectionById(creds.connectionId).catch(() => null);
    if (hasNewerDbCredentials(latest, creds)) {
      creds = adoptDbCredentials(creds, latest);
    }
  }

  const force = options?.force === true;
  const needsCopilotCheck = provider === "github" && (
    !creds.providerSpecificData?.copilotToken ||
    ((creds.providerSpecificData?.copilotTokenExpiresAt ? creds.providerSpecificData.copilotTokenExpiresAt * 1000 : 0) - Date.now() < TOKEN_EXPIRY_BUFFER_MS)
  );
  const needsAccessRefresh = force || _shouldRefreshCredentials(provider, creds);

  if (!needsAccessRefresh && !needsCopilotCheck) {
    return creds;
  }

  return withConnectionRefreshLease(creds.connectionId, async ({ waitedForPeer }) => {
    if (waitedForPeer && creds.connectionId) {
      const latest = await getProviderConnectionById(creds.connectionId).catch(() => null);
      if (latest && hasNewerDbCredentials(latest, creds)) {
        creds = adoptDbCredentials(creds, latest);
        if (hasUsableTokens(creds) && (!force || latest.lastRefreshAt !== credentials?.lastRefreshAt)) {
          return creds;
        }
      }
    }

    if (force || _shouldRefreshCredentials(provider, creds)) {
      const expiresAt = creds.expiresAt ? new Date(creds.expiresAt).getTime() : null;
      const remaining = expiresAt ? expiresAt - Date.now() : null;
      const refreshLead = _getRefreshLeadMs(provider);

      log.info("TOKEN_REFRESH", "Refreshing provider credentials proactively", {
        provider,
        expiresIn: remaining === null ? null : Math.round(remaining / 1000),
        refreshLeadMs: refreshLead,
        lastRefreshAt: creds.lastRefreshAt || null,
      });

      if (refreshState) refreshState.refreshed = true;
      const newCreds = await _refreshProviderCredentials(provider, creds, log);
      const refreshErrText = [newCreds?.error, newCreds?.code, newCreds?.message].filter(Boolean).join(": ");
      const isPermanentRefreshFailure =
        Boolean(newCreds && !hasUsableTokens(newCreds)) &&
        (
          newCreds.error === "invalid_grant" ||
          newCreds.error === "unrecoverable_refresh_error" ||
          isPermanentAccountUnusableError(400, refreshErrText, { allowOAuthBadRequest: true }) ||
          isPermanentAccountUnusableError(401, refreshErrText)
        );
      if (isPermanentRefreshFailure) {
        const nowIso = new Date().toISOString();
        const reason = `[401]: ${String(refreshErrText || "invalid_grant").slice(0, 180)}`;
        if (creds.connectionId) {
          const freshDbConn = await getProviderConnectionById(creds.connectionId).catch(() => null);
          const persistedSpecificData = freshDbConn?.providerSpecificData || creds._connection?.providerSpecificData || {};
          await updateProviderConnection(creds.connectionId, {
            isActive: false,
            testStatus: "unavailable",
            errorCode: 401,
            lastError: reason,
            lastErrorAt: nowIso,
            providerSpecificData: {
              ...persistedSpecificData,
              autoDisabledAt: nowIso,
              autoDisabledReason: reason,
              autoDisabledCode: 401,
            },
          }).catch(() => {});
          await recordProviderAuthOutcome({
            connectionId: creds.connectionId,
            provider,
            email: freshDbConn?.email || creds.email || creds.name || "",
            statusCode: 401,
            errorText: reason,
            permanent: true,
          }).catch(() => {});
        }
        creds = { ...creds, _permanentRefreshError: reason };
      } else if (newCreds?.accessToken || newCreds?.apiKey || newCreds?.copilotToken) {
        const mergedCreds = {
          ...newCreds,
          existingProviderSpecificData: creds.providerSpecificData,
        };

        await updateProviderCredentials(creds.connectionId, mergedCreds);

        creds = {
          ...creds,
          ...newCreds,
          expiresAt: newCreds.expiresIn
            ? toExpiresAt(newCreds.expiresIn)
            : normalizeExpiresAt(newCreds.expiresAt) || newCreds.expiresAt || creds.expiresAt,
          providerSpecificData: newCreds.providerSpecificData
            ? { ...creds.providerSpecificData, ...newCreds.providerSpecificData }
            : creds.providerSpecificData,
        };

        _refreshProjectId(provider, creds.connectionId, creds.accessToken);
      }
    }

    if (provider === "github") {
      const copilotToken = creds.providerSpecificData?.copilotToken;
      const copilotExpiresAt = creds.providerSpecificData?.copilotTokenExpiresAt
        ? creds.providerSpecificData.copilotTokenExpiresAt * 1000
        : 0;
      const now = Date.now();
      const remaining = copilotExpiresAt - now;

      if (!copilotToken || remaining < TOKEN_EXPIRY_BUFFER_MS) {
        log.info("TOKEN_REFRESH", "Copilot token expiring soon or missing, refreshing proactively", {
          provider,
          expiresIn: copilotToken ? Math.round(remaining / 1000) : "missing",
        });

        const copilotTokenResult = await refreshCopilotToken(creds.accessToken);
        if (copilotTokenResult) {
          const updatedSpecific = {
            ...creds.providerSpecificData,
            copilotToken: copilotTokenResult.token,
            copilotTokenExpiresAt: copilotTokenResult.expiresAt,
          };

          await updateProviderCredentials(creds.connectionId, {
            providerSpecificData: updatedSpecific,
          });

          creds.providerSpecificData = updatedSpecific;
          creds.copilotToken = copilotTokenResult.token;
        }
      }
    }

    return creds;
  }, options).catch(async (err) => {
    if (creds.connectionId) {
      const latest = await getProviderConnectionById(creds.connectionId).catch(() => null);
      if (latest && hasNewerDbCredentials(latest, creds)) {
        return adoptDbCredentials(creds, latest);
      }
    }
    throw err;
  });
}

// ─── Local-specific: combined GitHub + Copilot refresh ───────────────────────

/**
 * Refresh the GitHub OAuth token and immediately exchange it for a fresh
 * Copilot token.
 *
 * @param {object} credentials  – must contain `refreshToken`
 * @returns {Promise<object|null>} merged credentials or the raw GitHub credentials on Copilot failure
 */
export async function refreshGitHubAndCopilotTokens(credentials) {
  const newGitHubCreds = await refreshGitHubToken(credentials.refreshToken);
  if (!newGitHubCreds?.accessToken) return newGitHubCreds;

  const copilotToken = await refreshCopilotToken(newGitHubCreds.accessToken);
  if (!copilotToken) return newGitHubCreds;

  return {
    ...newGitHubCreds,
    providerSpecificData: {
      copilotToken:          copilotToken.token,
      copilotTokenExpiresAt: copilotToken.expiresAt,
    },
  };
}
