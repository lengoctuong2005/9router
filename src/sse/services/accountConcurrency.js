const inFlightByConnection = (globalThis._9routerAccountInFlight ??= new Map());
const circuitByKey = (globalThis._9routerAccountCircuit ??= new Map());
const aimdByConnection = (globalThis._9routerAccountAimd ??= new Map());
const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 6;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 30000;
const AIMD_ALPHA = 0.3;
const AIMD_FAST_STREAK = 3;
const AIMD_LATENCY_SPIKE_MS = 8000;

export function resolveAccountConcurrencyLimit(settings = null) {
  const raw = settings?.maxConcurrentPerAccount ?? process.env.MAX_CONCURRENT_PER_ACCOUNT;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_MAX_CONCURRENT_PER_ACCOUNT;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CONCURRENT_PER_ACCOUNT;
  return parsed <= 0 ? 0 : parsed;
}

export function getActiveAccountCount(connectionId) {
  return inFlightByConnection.get(connectionId) || 0;
}

export function resetAccountConcurrency() {
  inFlightByConnection.clear();
  circuitByKey.clear();
  aimdByConnection.clear();
}

export function recordAccountLatencyOutcome(
  connectionId,
  {
    latencyMs,
    ok = true,
    rateLimited = false,
    maxLimit = DEFAULT_MAX_CONCURRENT_PER_ACCOUNT,
    now = Date.now(),
  } = {}
) {
  if (!connectionId || connectionId === "noauth") return null;
  const ceiling = Number.isFinite(maxLimit) && maxLimit > 0
    ? Math.floor(maxLimit)
    : DEFAULT_MAX_CONCURRENT_PER_ACCOUNT;
  const prev = aimdByConnection.get(connectionId) || {
    limit: ceiling,
    ewmaMs: null,
    streak: 0,
    updatedAt: now,
  };
  let ewmaMs = prev.ewmaMs;
  if (Number.isFinite(latencyMs) && latencyMs >= 0) {
    ewmaMs = ewmaMs === null ? latencyMs : AIMD_ALPHA * latencyMs + (1 - AIMD_ALPHA) * ewmaMs;
  }
  const degraded = rateLimited || !ok || (ewmaMs !== null && ewmaMs > AIMD_LATENCY_SPIKE_MS);
  let limit = Math.min(prev.limit, ceiling);
  let streak = prev.streak;
  if (degraded) {
    limit = Math.max(1, Math.floor(limit * 0.5));
    streak = 0;
  } else {
    streak += 1;
    if (streak >= AIMD_FAST_STREAK) {
      limit = Math.min(ceiling, limit + 1);
      streak = 0;
    }
  }
  const next = { limit, ewmaMs, streak, updatedAt: now };
  aimdByConnection.set(connectionId, next);
  return { ...next };
}

export function getEffectiveAccountLimit(connectionId, settings = null) {
  const staticLimit = resolveAccountConcurrencyLimit(settings);
  if (staticLimit === 0) return 0;
  if (!connectionId || connectionId === "noauth") return staticLimit;
  const entry = aimdByConnection.get(connectionId);
  if (!entry) return staticLimit;
  return Math.max(1, Math.min(staticLimit, entry.limit));
}

export function getAdaptiveConcurrencyStats() {
  const stats = {};
  for (const [connectionId, entry] of aimdByConnection.entries()) {
    stats[connectionId] = { ...entry };
  }
  return stats;
}

export function getAccountConcurrencySnapshot(now = Date.now()) {
  let totalActive = 0;
  const accounts = [];
  for (const [connectionId, active] of inFlightByConnection.entries()) {
    if (active > 0) {
      totalActive += active;
      accounts.push({ connectionId, active });
    }
  }

  const openCircuits = [];
  let openCircuitCount = 0;
  for (const [key, entry] of circuitByKey.entries()) {
    if (!entry?.openUntil) continue;
    const state = now < entry.openUntil ? "open" : "half-open";
    if (state === "open") openCircuitCount += 1;
    openCircuits.push({
      key,
      state,
      failures: entry.strikes,
      openUntil: entry.openUntil,
    });
  }

  return {
    totalActive,
    accounts,
    openCircuits,
    openCircuitCount,
  };
}

export function checkCircuitState(key, now = Date.now()) {
  if (!key) return { open: false, retryAfterMs: 0 };
  const entry = circuitByKey.get(key);
  if (!entry || !entry.openUntil) return { open: false, retryAfterMs: 0 };
  if (now < entry.openUntil) {
    return { open: true, retryAfterMs: entry.openUntil - now };
  }
  if (entry.probingUntil && now < entry.probingUntil) {
    return { open: true, retryAfterMs: Math.max(1000, entry.probingUntil - now) };
  }
  entry.probingUntil = now + CIRCUIT_OPEN_MS;
  return { open: false, retryAfterMs: 0, halfOpen: true };
}

export function releaseCircuitProbe(key) {
  if (!key) return;
  const entry = circuitByKey.get(key);
  if (entry) entry.probingUntil = 0;
}

export function recordCircuitSuccess(key) {
  if (!key) return;
  circuitByKey.delete(key);
}

export function recordCircuitFailure(key, now = Date.now(), openMs = CIRCUIT_OPEN_MS) {
  if (!key) return { opened: false, strikes: 0 };
  const entry = circuitByKey.get(key) || { strikes: 0, openUntil: 0, probingUntil: 0 };
  entry.strikes += 1;
  entry.probingUntil = 0;
  if (entry.strikes >= CIRCUIT_FAILURE_THRESHOLD) {
    entry.openUntil = now + openMs;
    circuitByKey.set(key, entry);
    return { opened: true, strikes: entry.strikes, openUntil: entry.openUntil };
  }
  circuitByKey.set(key, entry);
  return { opened: false, strikes: entry.strikes };
}

export function acquireAccountSlot(connectionId, limit = DEFAULT_MAX_CONCURRENT_PER_ACCOUNT) {
  if (!connectionId || connectionId === "noauth" || !Number.isFinite(limit) || limit <= 0) {
    return { acquired: true, active: 0, limit: 0, release: () => {} };
  }
  const current = inFlightByConnection.get(connectionId) || 0;
  if (current >= limit) {
    return { acquired: false, active: current, limit, release: () => {} };
  }
  const nextActive = current + 1;
  inFlightByConnection.set(connectionId, nextActive);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const remaining = (inFlightByConnection.get(connectionId) || 1) - 1;
    if (remaining <= 0) inFlightByConnection.delete(connectionId);
    else inFlightByConnection.set(connectionId, remaining);
  };
  return { acquired: true, active: nextActive, limit, release };
}

export function attachSlotToResponse(response, release) {
  if (typeof release !== "function") return response;
  if (!response?.body || typeof response.body.getReader !== "function") {
    release();
    return response;
  }
  let started = false;
  const idleTimer = setImmediate(() => {
    if (!started) release();
  });
  idleTimer.unref?.();
  const reader = response.body.getReader();
  const wrappedBody = new ReadableStream({
    async pull(controller) {
      if (!started) {
        started = true;
        clearImmediate(idleTimer);
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    async cancel(reason) {
      started = true;
      clearImmediate(idleTimer);
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
