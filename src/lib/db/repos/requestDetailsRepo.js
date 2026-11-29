import { redactSecretText, redactSecretsInValue, sanitizeSensitiveHeaders } from "open-sse/utils/secretRedactor.js";
import { extractCausalEnvelope } from "open-sse/utils/sessionManager.js";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;

let cachedConfig = null;
let cachedConfigTs = 0;

async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    const envRequestLogs = process.env.ENABLE_REQUEST_LOGS;
    if (envRequestLogs !== undefined) {
      const enabled = envRequestLogs.toLowerCase() === "true";
      cachedConfig = {
        enabled,
        maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
        batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
        flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
        maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
      };
      cachedConfigTs = Date.now();
      return cachedConfig;
    }
    const envFallback = process.env.OBSERVABILITY_ENABLED !== "false";
    const uiFlag = typeof settings.enableObservability === "boolean";
    const enabled = uiFlag
      ? settings.enableObservability
      : envFallback;

    cachedConfig = {
      enabled,
      maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch {
    cachedConfig = {
      enabled: false,
      maxRecords: DEFAULT_MAX_RECORDS,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

const SHUTDOWN_REGISTRY_KEY = Symbol.for("9router.requestDetailsRepo.shutdownRegistry");

function getShutdownRegistry() {
  if (!globalThis[SHUTDOWN_REGISTRY_KEY]) {
    globalThis[SHUTDOWN_REGISTRY_KEY] = { installed: false, entries: new Set() };
  }
  return globalThis[SHUTDOWN_REGISTRY_KEY];
}

let writeBuffer = [];
let flushTimer = null;
let activeFlush = null;
let currentShutdownEntry = null;

function sanitizeHeaders(headers) {
  return sanitizeSensitiveHeaders(headers, { omit: true });
}

function sanitizeChronosMeta(item) {
  if (process.env.CHRONOS_ENABLED !== "1") return undefined;
  const src = item?.chronos && typeof item.chronos === "object" ? item.chronos : null;
  const rawTraceId = src?.traceId ?? item?.traceId;
  const traceId = typeof rawTraceId === "string" ? rawTraceId.trim().slice(0, 128) : "";
  if (!traceId) return undefined;
  const sessionId = typeof src?.sessionId === "string" && src.sessionId.trim()
    ? src.sessionId.trim().slice(0, 128)
    : null;
  const turnSeq = Number.isInteger(src?.turnSeq) && src.turnSeq > 0 ? src.turnSeq : null;
  const rawParent = src?.causalParentId ?? src?.causal_parent_id ?? item?.causalParentId ?? item?.causal_parent_id;
  const causalParentId = typeof rawParent === "string" && rawParent.trim()
    ? rawParent.trim().slice(0, 128)
    : null;
  return {
    traceId,
    sessionId,
    turnSeq,
    turnKnown: Boolean(src?.turnKnown && sessionId && turnSeq !== null),
    isRetry: Boolean(src?.isRetry),
    causalParentId,
  };
}

export const __test__ = { sanitizeHeaders, sanitizeChronosMeta };

function generateDetailId(model) {
  const timestamp = new Date().toISOString();
  const random = Math.random().toString(36).substring(2, 8);
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${random}-${modelPart}`;
}

function truncateField(obj, maxSize) {
  if (typeof obj === "string") {
    const redactedText = redactSecretText(obj);
    if (redactedText.length > maxSize) {
      return { _truncated: true, _originalSize: redactedText.length, _preview: redactSecretText(redactedText.substring(0, 200)) };
    }
    return redactedText;
  }
  if (!obj || typeof obj !== "object") return {};
  const redacted = redactSecretsInValue(obj);
  if (redacted?.headers) redacted.headers = sanitizeHeaders(redacted.headers);
  const str = JSON.stringify(redacted);
  if (str.length > maxSize) {
    return { _truncated: true, _originalSize: str.length, _preview: redactSecretText(str.substring(0, 200)) };
  }
  return redacted;
}

function writeBatchSync(db, config, items) {
  db.transaction(() => {
    for (const item of items) {
      if (!item.id) item.id = generateDetailId(item.model);
      if (!item.timestamp) item.timestamp = new Date().toISOString();

      const record = {
        id: item.id,
        provider: item.provider ? redactSecretText(String(item.provider)) : null,
        model: item.model ? redactSecretText(String(item.model)) : null,
        connectionId: item.connectionId ? redactSecretText(String(item.connectionId)) : null,
        client: item.client ? redactSecretText(String(item.client)) : null,
        timestamp: item.timestamp,
        status: item.status ? redactSecretText(String(item.status)) : null,
        latency: item.latency || {},
        tokens: item.tokens || {},
        request: truncateField(item.request, config.maxJsonSize),
        providerRequest: truncateField(item.providerRequest, config.maxJsonSize),
        providerResponse: truncateField(item.providerResponse, config.maxJsonSize),
        response: truncateField(item.response, config.maxJsonSize),
        pxpipe: item.pxpipe ? redactSecretsInValue(item.pxpipe) : undefined,
        ...(Number.isFinite(Number(item.cost)) ? { cost: Number(item.cost) } : {}),
        chronos: sanitizeChronosMeta(item),
      };

      const itemCausal = extractCausalEnvelope(item);
      const chronosCausal = record.chronos
        ? extractCausalEnvelope(record.chronos)
        : (item.chronos && typeof item.chronos === "object" ? extractCausalEnvelope(item.chronos) : {});
      const causal = {
        session_id: chronosCausal.session_id ?? itemCausal.session_id ?? null,
        trace_id: chronosCausal.trace_id ?? itemCausal.trace_id ?? null,
        turn_seq: chronosCausal.turn_seq ?? itemCausal.turn_seq ?? null,
        causal_parent_id: chronosCausal.causal_parent_id ?? itemCausal.causal_parent_id ?? null,
      };

      db.run(
        `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data, session_id, trace_id, turn_seq, causal_parent_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, provider = excluded.provider, model = excluded.model, connectionId = excluded.connectionId, status = excluded.status, data = excluded.data, session_id = excluded.session_id, trace_id = excluded.trace_id, turn_seq = excluded.turn_seq, causal_parent_id = excluded.causal_parent_id`,
        [
          record.id,
          record.timestamp,
          record.provider,
          record.model,
          record.connectionId,
          record.status,
          stringifyJson(record),
          causal.session_id,
          causal.trace_id,
          causal.turn_seq,
          causal.causal_parent_id,
        ]
      );
    }

    const cnt = db.get(`SELECT COUNT(*) as c FROM requestDetails`);
    if (cnt && cnt.c > config.maxRecords) {
      db.run(
        `DELETE FROM requestDetails WHERE id IN (SELECT id FROM requestDetails ORDER BY timestamp ASC LIMIT ?)`,
        [cnt.c - config.maxRecords]
      );
    }
  });
}

async function flushToDatabase() {
  if (activeFlush) return activeFlush;
  if (writeBuffer.length === 0) return;
  const run = (async () => {
    try {
      while (writeBuffer.length > 0) {
        const items = writeBuffer.splice(0, writeBuffer.length);
        const db = await getAdapter();
        const config = await getObservabilityConfig();
        writeBatchSync(db, config, items);
      }
    } catch (e) {
      console.error("[requestDetailsRepo] Batch write failed:", e);
    } finally {
      activeFlush = null;
      if (writeBuffer.length === 0 && !flushTimer && currentShutdownEntry) {
        getShutdownRegistry().entries.delete(currentShutdownEntry);
        currentShutdownEntry = null;
      }
    }
  })();
  activeFlush = run;
  return run;
}

export async function saveRequestDetail(detail) {
  const config = await getObservabilityConfig();
  if (!config.enabled) {return;}

  writeBuffer.push(detail);
  if (!currentShutdownEntry) {
    currentShutdownEntry = {
      flush: () => flushRequestDetails(),
      flushSync: () => flushPendingSync(),
    };
  }
  getShutdownRegistry().entries.add(currentShutdownEntry);

  if (writeBuffer.length >= config.batchSize) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDatabase().catch(() => {});
    }, config.flushIntervalMs);
  }
}

export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  const rows = db.all(
    `SELECT data FROM requestDetails ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const details = rows.map((r) => parseJson(r.data, {}));

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getDistinctProviders() {
  const db = await getAdapter();
  const rows = db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL ORDER BY provider ASC`);
  return rows.map((r) => r.provider);
}

export async function getRequestDetailById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM requestDetails WHERE id = ?`, [id]);
  return row ? parseJson(row.data, null) : null;
}

export async function getRequestDetailsByCausalKeys({ sessionId, traceId, causalParentId, limit = 100 } = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (sessionId) { conds.push("session_id = ?"); params.push(String(sessionId).trim()); }
  if (traceId) { conds.push("trace_id = ?"); params.push(String(traceId).trim()); }
  if (causalParentId) { conds.push("causal_parent_id = ?"); params.push(String(causalParentId).trim()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 100));
  const rows = db.all(
    `SELECT data, session_id, trace_id, turn_seq, causal_parent_id FROM requestDetails ${where} ORDER BY timestamp ASC LIMIT ?`,
    [...params, safeLimit]
  );

  return rows.map((r) => {
    const parsed = parseJson(r.data, {}) || {};
    return {
      ...parsed,
      session_id: r.session_id ?? parsed.chronos?.sessionId ?? null,
      trace_id: r.trace_id ?? parsed.chronos?.traceId ?? null,
      turn_seq: r.turn_seq !== null && r.turn_seq !== undefined ? Number(r.turn_seq) : (parsed.chronos?.turnSeq ?? null),
      causal_parent_id: r.causal_parent_id ?? parsed.chronos?.causalParentId ?? null,
    };
  });
}

export async function flushRequestDetails() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  while (activeFlush || writeBuffer.length > 0) {
    await flushToDatabase();
  }
}

function flushPendingSync() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (writeBuffer.length === 0) {
    if (!activeFlush && currentShutdownEntry) {
      getShutdownRegistry().entries.delete(currentShutdownEntry);
      currentShutdownEntry = null;
    }
    return true;
  }
  const db = global._dbAdapter?.instance;
  if (!db || !cachedConfig || activeFlush) return false;
  const items = writeBuffer.splice(0, writeBuffer.length);
  try {
    writeBatchSync(db, cachedConfig, items);
    if (!activeFlush && writeBuffer.length === 0 && currentShutdownEntry) {
      getShutdownRegistry().entries.delete(currentShutdownEntry);
      currentShutdownEntry = null;
    }
    return true;
  } catch {
    return false;
  }
}

function ensureShutdownHandler() {
  const registry = getShutdownRegistry();
  if (registry.installed) return;
  registry.installed = true;

  const flushAllAsync = async () => {
    for (const entry of [...registry.entries]) {
      try {
        if (!entry.flushSync()) {
          await entry.flush();
        }
      } catch {}
    }
  };
  const flushAllSync = () => {
    for (const entry of [...registry.entries]) {
      try {
        entry.flushSync();
      } catch {}
    }
  };

  registry.flushAll = flushAllAsync;
  process.prependListener("beforeExit", flushAllAsync);
  process.prependListener("SIGINT", flushAllAsync);
  process.prependListener("SIGTERM", flushAllAsync);
  process.prependListener("exit", flushAllSync);
}

ensureShutdownHandler();
