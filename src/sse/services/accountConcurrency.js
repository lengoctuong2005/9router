const inFlightByConnection = (globalThis._9routerAccountInFlight ??= new Map());
const circuitByKey = (globalThis._9routerAccountCircuit ??= new Map());
const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 6;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 30000;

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
  const reader = response.body.getReader();
  const wrappedBody = new ReadableStream({
    async pull(controller) {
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
