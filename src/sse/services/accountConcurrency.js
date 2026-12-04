const inFlightByConnection = (globalThis._9routerAccountInFlight ??= new Map());
const circuitByKey = (globalThis._9routerAccountCircuit ??= new Map());
const aimdByConnection = (globalThis._9routerAccountAimd ??= new Map());
const waitersByConnection = (globalThis._9routerAccountWaiters ??= new Map());
const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 6;
const DEFAULT_ACCOUNT_SLOT_WAIT_MS = 20000;
const DEFAULT_UNCONSUMED_SLOT_TIMEOUT_MS = 5000;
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

export function resolveAccountSlotWaitMs(settings = null) {
  const raw = settings?.accountSlotWaitMs ?? process.env.ACCOUNT_SLOT_WAIT_MS;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_ACCOUNT_SLOT_WAIT_MS;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_ACCOUNT_SLOT_WAIT_MS;
  return parsed <= 0 ? 0 : parsed;
}

export function getActiveAccountCount(connectionId) {
  return inFlightByConnection.get(connectionId) || 0;
}

export function resetAccountConcurrency() {
  for (const queue of [...waitersByConnection.values()]) {
    for (const waiter of [...queue]) waiter.cancel?.();
  }
  waitersByConnection.clear();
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

export function getAccountConcurrencySnapshot(now = Date.now(), settings = null) {
  const defaultLimit = resolveAccountConcurrencyLimit(settings);
  const adaptiveEnabled = Boolean(settings?.adaptiveAccountConcurrency);
  let totalActive = 0;
  const accounts = [];
  const seenIds = new Set();
  for (const [connectionId, active] of inFlightByConnection.entries()) {
    if (active > 0) {
      totalActive += active;
      const effectiveLimit = adaptiveEnabled ? getEffectiveAccountLimit(connectionId, settings) : defaultLimit;
      const aimd = aimdByConnection.get(connectionId);
      accounts.push({
        connectionId,
        active,
        effectiveLimit,
        availableSlots: effectiveLimit > 0 ? Math.max(0, effectiveLimit - active) : null,
        ewmaMs: aimd?.ewmaMs ?? null,
      });
      seenIds.add(connectionId);
    }
  }

  for (const [connectionId, aimd] of aimdByConnection.entries()) {
    if (seenIds.has(connectionId)) continue;
    const effectiveLimit = adaptiveEnabled ? getEffectiveAccountLimit(connectionId, settings) : defaultLimit;
    accounts.push({
      connectionId,
      active: 0,
      effectiveLimit,
      availableSlots: effectiveLimit > 0 ? effectiveLimit : null,
      ewmaMs: aimd?.ewmaMs ?? null,
    });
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
    defaultLimit,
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

function notifyAccountWaiters(connectionId) {
  while (true) {
    const queue = waitersByConnection.get(connectionId);
    if (!queue || queue.length === 0) return;
    const waiter = queue.shift();
    if (queue.length === 0) waitersByConnection.delete(connectionId);
    if (waiter.settled) continue;
    const slot = acquireAccountSlot(connectionId, waiter.getLimit(connectionId));
    if (slot.acquired) {
      waiter.resolve(connectionId, slot);
      continue;
    }
    const nextQueue = waitersByConnection.get(connectionId) || [];
    nextQueue.unshift(waiter);
    waitersByConnection.set(connectionId, nextQueue);
    return;
  }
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
    notifyAccountWaiters(connectionId);
  };
  return { acquired: true, active: nextActive, limit, release };
}

export function waitForAccountSlot(
  connectionIds,
  { getLimit = () => DEFAULT_MAX_CONCURRENT_PER_ACCOUNT, timeoutMs = DEFAULT_ACCOUNT_SLOT_WAIT_MS, signal = null } = {}
) {
  const ids = [...new Set((Array.isArray(connectionIds) ? connectionIds : [connectionIds]).filter((id) => id && id !== "noauth"))];
  if (ids.length === 0) {
    return Promise.resolve({ acquired: false, timedOut: false, aborted: false });
  }
  const limitOf = typeof getLimit === "function" ? getLimit : () => getLimit;
  for (const id of ids) {
    const slot = acquireAccountSlot(id, limitOf(id));
    if (slot.acquired) {
      return Promise.resolve({ acquired: true, connectionId: id, slot });
    }
  }
  if (signal?.aborted) {
    return Promise.resolve({ acquired: false, timedOut: false, aborted: true });
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve({ acquired: false, timedOut: true, aborted: false });
  }

  return new Promise((resolvePromise) => {
    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
      for (const id of ids) {
        const queue = waitersByConnection.get(id);
        if (!queue) continue;
        const idx = queue.indexOf(waiter);
        if (idx !== -1) queue.splice(idx, 1);
        if (queue.length === 0) waitersByConnection.delete(id);
      }
    };
    const finish = (payload) => {
      if (waiter.settled) return;
      waiter.settled = true;
      cleanup();
      resolvePromise(payload);
    };
    const onAbort = () => finish({ acquired: false, timedOut: false, aborted: true });
    const waiter = {
      settled: false,
      getLimit: limitOf,
      resolve: (connectionId, slot) => finish({ acquired: true, connectionId, slot }),
      cancel: () => finish({ acquired: false, timedOut: true, aborted: false }),
    };

    for (const id of ids) {
      const queue = waitersByConnection.get(id) || [];
      queue.push(waiter);
      waitersByConnection.set(id, queue);
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish({ acquired: false, timedOut: true, aborted: false }), timeoutMs);
    timer.unref?.();
  });
}

export function attachSlotToResponse(response, release, options = {}) {
  if (typeof release !== "function") return response;
  const { signal = null, unconsumedTimeoutMs = DEFAULT_UNCONSUMED_SLOT_TIMEOUT_MS } = options || {};
  if (!response?.body || typeof response.body.getReader !== "function") {
    release();
    return response;
  }
  if (signal?.aborted) {
    release();
    response.body.cancel(signal.reason).catch(() => {});
    return response;
  }
  const reader = response.body.getReader();
  let started = false;
  let released = false;
  let unconsumedTimer = null;
  const onAbort = () => {
    releaseOnce();
    reader.cancel(signal?.reason).catch(() => {});
  };
  const releaseOnce = () => {
    if (released) return;
    released = true;
    if (unconsumedTimer) {
      clearTimeout(unconsumedTimer);
      unconsumedTimer = null;
    }
    if (signal) signal.removeEventListener("abort", onAbort);
    release();
  };
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  if (Number.isFinite(unconsumedTimeoutMs) && unconsumedTimeoutMs > 0) {
    const isEventStream = (response.headers?.get?.("content-type") || "").toLowerCase().includes("text/event-stream");
    unconsumedTimer = setTimeout(() => {
      unconsumedTimer = null;
      if (!started) {
        releaseOnce();
        if (isEventStream) {
          reader.cancel("unconsumed_timeout").catch(() => {});
        }
      }
    }, unconsumedTimeoutMs);
    unconsumedTimer.unref?.();
  }
  const wrappedBody = new ReadableStream(
    {
      async pull(controller) {
        if (!started) {
          started = true;
          if (unconsumedTimer) {
            clearTimeout(unconsumedTimer);
            unconsumedTimer = null;
          }
        }
        try {
          const { done, value } = await reader.read();
          if (done) {
            releaseOnce();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          releaseOnce();
          controller.error(err);
        }
      },
      async cancel(reason) {
        started = true;
        releaseOnce();
        try {
          await reader.cancel(reason);
        } catch {}
      },
    },
    { highWaterMark: 0 }
  );
  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
