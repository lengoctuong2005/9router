import crypto from "node:crypto";

function hashSeed(seed) {
  const str = `${typeof seed}:${String(seed ?? 0)}`;
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function canonicalize(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.code !== undefined ? { code: value.code } : {}),
    };
  }
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalize(item, seen));
    }
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const next = value[key];
      if (next !== undefined) {
        out[key] = canonicalize(next, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function createSeededPrng(seed = 0) {
  let state = hashSeed(seed);
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.next = next;
  next.int = (min, max) => {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return lo + Math.floor(next() * (hi - lo + 1));
  };
  next.pick = (items) => {
    if (!Array.isArray(items) || items.length === 0) return undefined;
    return items[Math.floor(next() * items.length)];
  };
  next.chance = (probability) => next() < probability;
  return next;
}

export function createVirtualClock(startMs = 1700000000000) {
  let current = Number.isFinite(startMs) ? startMs : 1700000000000;
  let nextId = 1;
  const timers = [];

  function schedule(fn, delayMs = 0) {
    const delay = Math.max(0, Number(delayMs) || 0);
    const entry = { id: nextId++, at: current + delay, fn };
    timers.push(entry);
    timers.sort((a, b) => a.at - b.at || a.id - b.id);
    return entry.id;
  }

  return {
    now: () => current,
    setTimeout: schedule,
    clearTimeout: (id) => {
      const idx = timers.findIndex((t) => t.id === id);
      if (idx >= 0) timers.splice(idx, 1);
    },
    sleep: (ms = 0) => new Promise((resolve) => schedule(resolve, ms)),
    advance: (ms = 0) => {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError("Virtual clock advance requires non-negative finite ms");
      }
      const target = current + ms;
      while (timers.length > 0 && timers[0].at <= target) {
        const next = timers.shift();
        current = next.at;
        next.fn();
      }
      current = target;
      return current;
    },
  };
}

function makeChunkStream(chunks, errorOnEnd = null) {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx]));
        idx += 1;
        return;
      }
      if (errorOnEnd) {
        controller.error(errorOnEnd);
        return;
      }
      controller.close();
    },
  });
}

function buildTruncatedSseChunks(fixture) {
  const source = Array.isArray(fixture?.chunks) ? fixture.chunks : [];
  const prefix = source.filter((c) => String(c).trim() !== "data: [DONE]");
  if (prefix.length === 0) {
    return [
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"partial',
    ];
  }
  return [...prefix, 'data: {"choices":[{"delta":{"content":"trunc'];
}

function matchesFixture(fixture, req) {
  if (fixture.method && fixture.method.toUpperCase() !== req.method) return false;
  if (fixture.requestBody !== undefined && req.body !== fixture.requestBody) return false;
  if (typeof fixture.match === "function") return Boolean(fixture.match(req));
  if (fixture.url instanceof RegExp) return fixture.url.test(req.url);
  if (fixture.url === "*") return true;
  return fixture.url === req.url;
}

export function createHttpVcr({
  fixtures = [],
  clock = createVirtualClock(),
  rng = createSeededPrng(0),
  faultRate = 0,
  faultTypes = ["429", "ECONNRESET", "truncated-sse"],
  onEvent = null,
} = {}) {
  const entries = fixtures.map((fixture) => ({ fixture, uses: 0 }));
  const history = [];
  const nextRand = () => (typeof rng === "function" ? rng() : rng.next());

  function record(entry) {
    const item = { seq: history.length, at: clock.now(), ...entry };
    history.push(item);
    if (typeof onEvent === "function") onEvent(item);
    return item;
  }

  async function vcrFetch(input, init = {}) {
    const url = typeof input === "string" ? input : input?.url || "";
    const method = String(init?.method || (typeof input === "object" && input?.method) || "GET").toUpperCase();
    const headers = init?.headers || {};
    const body = init?.body;
    const req = { url, method, headers, body };

    const matching = entries.filter((e) => matchesFixture(e.fixture, req));
    if (matching.length === 0) {
      throw new Error(`VCR fixture miss: ${method} ${url}`);
    }

    const picked =
      matching.find((e) => e.uses < (e.fixture.times ?? (matching.length > 1 ? 1 : Infinity))) ||
      matching[matching.length - 1];
    picked.uses += 1;
    const { fixture } = picked;

    const delayMs = Number(fixture.latencyMs ?? fixture.delayMs ?? 0);
    if (delayMs > 0) clock.advance(delayMs);

    const explicitFault =
      typeof fixture.fault === "string"
        ? { type: fixture.fault }
        : fixture.fault && typeof fixture.fault === "object"
          ? fixture.fault
          : null;

    let activeFault = explicitFault;
    if (!activeFault && faultRate > 0 && faultTypes.length > 0 && nextRand() < faultRate) {
      const idx = Math.floor(nextRand() * faultTypes.length);
      activeFault = { type: faultTypes[idx] };
    }

    const fixtureId = fixture.id ?? null;

    if (activeFault?.type === "ECONNRESET") {
      record({ method, url, fixtureId, fault: "ECONNRESET", status: null });
      const err = new Error("read ECONNRESET");
      err.code = "ECONNRESET";
      err.errno = "ECONNRESET";
      throw err;
    }

    if (activeFault?.type === "429") {
      const retryAfterSec = activeFault.retryAfterSec ?? fixture.retryAfterSec ?? 1;
      const resHeaders = {
        "content-type": "application/json",
        "retry-after": String(retryAfterSec),
        ...(fixture.headers || {}),
      };
      const payload =
        fixture.body !== undefined
          ? typeof fixture.body === "string"
            ? fixture.body
            : JSON.stringify(fixture.body)
          : JSON.stringify({
              error: {
                code: 429,
                message: "RESOURCE_EXHAUSTED",
                status: "RESOURCE_EXHAUSTED",
              },
            });
      record({ method, url, fixtureId, fault: "429", status: 429 });
      return new Response(payload, { status: 429, headers: resHeaders });
    }

    if (activeFault?.type === "truncated-sse") {
      const chunks = buildTruncatedSseChunks(fixture);
      const streamError = fixture.errorAfterTruncate
        ? Object.assign(new Error("truncated SSE stream"), { code: "ECONNRESET" })
        : null;
      record({ method, url, fixtureId, fault: "truncated-sse", status: 200 });
      return new Response(makeChunkStream(chunks, streamError), {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          ...(fixture.headers || {}),
        },
      });
    }

    if (Array.isArray(fixture.chunks)) {
      const status = fixture.status ?? 200;
      record({ method, url, fixtureId, fault: null, status });
      return new Response(makeChunkStream(fixture.chunks), {
        status,
        headers: {
          "content-type": "text/event-stream",
          ...(fixture.headers || {}),
        },
      });
    }

    const status = fixture.status ?? 200;
    const isJson = fixture.body !== null && typeof fixture.body === "object" && !(fixture.body instanceof Uint8Array);
    const resHeaders = {
      ...(isJson ? { "content-type": "application/json" } : {}),
      ...(fixture.headers || {}),
    };
    const resBody =
      status === 204 || status === 304
        ? null
        : isJson
          ? JSON.stringify(fixture.body)
          : fixture.body ?? "";

    record({ method, url, fixtureId, fault: null, status });
    return new Response(resBody, { status, headers: resHeaders });
  }

  return {
    fetch: vcrFetch,
    history,
    reset: () => {
      history.length = 0;
      for (const entry of entries) entry.uses = 0;
    },
  };
}

export async function runDeterministicSimulation({
  seed = 0,
  startMs = 1700000000000,
  scenarioFn,
} = {}) {
  if (typeof scenarioFn !== "function") {
    throw new TypeError("runDeterministicSimulation requires a scenarioFn function");
  }
  const rng = createSeededPrng(seed);
  const clock = createVirtualClock(startMs);
  const events = [];

  const emit = (type, data = null) => {
    const entry = {
      seq: events.length,
      at: clock.now(),
      type: String(type),
      data: canonicalize(data),
    };
    events.push(entry);
    return entry;
  };

  const createVcr = (options = {}) =>
    createHttpVcr({
      ...options,
      clock: options.clock || clock,
      rng: options.rng || rng,
      onEvent: (ev) => {
        emit("http", ev);
        if (typeof options.onEvent === "function") options.onEvent(ev);
      },
    });

  const result = await scenarioFn({ seed, rng, clock, emit, events, createVcr });
  const canonicalPayload = canonicalize({ seed, events, result });
  const traceDigest = crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalPayload))
    .digest("hex");

  return {
    seed,
    traceDigest,
    events,
    result,
  };
}
