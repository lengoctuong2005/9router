import { redactSecretText, redactSecretsInValue, sanitizeSensitiveHeaders } from "open-sse/utils/secretRedactor.js";
import { extractCausalEnvelope } from "open-sse/utils/sessionManager.js";
import { getAdapter } from "../driver.js";
import { redactReasoning } from "../../../../open-sse/utils/requestLogger.js";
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
  let reasoningRedacted = false;
  const str = JSON.stringify(redacted, function (key, value) {
    const safe = redactReasoning.call(this, key, value);
    if (safe !== value) reasoningRedacted = true;
    return safe;
  });
  if (str.length > maxSize) {
    return { _truncated: true, _originalSize: str.length, _preview: redactSecretText(str.substring(0, 200)) };
  }
  return reasoningRedacted ? JSON.parse(str) : redacted;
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
        autopsy: item.autopsy ? redactSecretsInValue(item.autopsy) : undefined,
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

export async function getTokenAutopsyReport({ sessionId, limit = 100 } = {}) {
  const db = await getAdapter();
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const normalizedSession = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;

  const sessionRows = db.all(
    `SELECT session_id, MAX(timestamp) as lastTimestamp, COUNT(*) as requests FROM requestDetails WHERE session_id IS NOT NULL AND session_id != '' GROUP BY session_id ORDER BY lastTimestamp DESC LIMIT 25`
  );

  const rows = normalizedSession
    ? db.all(
        `SELECT timestamp, provider, model, data, session_id FROM requestDetails WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?`,
        [normalizedSession, safeLimit]
      )
    : db.all(
        `SELECT timestamp, provider, model, data, session_id FROM requestDetails ORDER BY timestamp DESC LIMIT ?`,
        [safeLimit]
      );

  const totals = {
    requests: 0,
    autopsySamples: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    totalEstTokens: 0,
    systemTokens: 0,
    mcpSchemaTokens: 0,
    fileReadTokens: 0,
    repeatedReadTokens: 0,
    commandOutputTokens: 0,
    otherTokens: 0,
  };

  const toolCallsMap = new Map();
  const schemaMaxMap = new Map();
  const repeatedFilesMap = new Map();
  const serverLatestMap = new Map();

  for (const row of rows) {
    const parsed = parseJson(row.data, {}) || {};
    const t = parsed.tokens || {};
    totals.requests += 1;
    totals.promptTokens += Number(t.prompt_tokens || t.input_tokens || 0) || 0;
    totals.completionTokens += Number(t.completion_tokens || t.output_tokens || 0) || 0;
    totals.cachedTokens += Number(t.cached_tokens || t.cache_read_input_tokens || 0) || 0;

    const a = parsed.autopsy;
    if (!a || typeof a !== "object") continue;
    totals.autopsySamples += 1;
    totals.totalEstTokens += Number(a.totalEstTokens || 0) || 0;
    totals.systemTokens += Number(a.systemTokens || 0) || 0;
    totals.mcpSchemaTokens += Number(a.mcpSchemaTokens || 0) || 0;
    totals.fileReadTokens += Number(a.fileReadTokens || 0) || 0;
    totals.repeatedReadTokens += Number(a.repeatedReadTokens || 0) || 0;
    totals.commandOutputTokens += Number(a.commandOutputTokens || 0) || 0;
    totals.otherTokens += Number(a.otherTokens || 0) || 0;

    if (a.toolCalls && typeof a.toolCalls === "object") {
      for (const [name, count] of Object.entries(a.toolCalls)) {
        toolCallsMap.set(name, (toolCallsMap.get(name) || 0) + (Number(count) || 0));
      }
    }

    if (Array.isArray(a.schemas)) {
      const perReqServer = new Map();
      for (const item of a.schemas) {
        if (!item?.name) continue;
        const prev = schemaMaxMap.get(item.name) || { name: item.name, server: item.server || "builtin", maxSchemaTokens: 0, totalSchemaTokens: 0 };
        const tok = Number(item.tokens || 0) || 0;
        prev.maxSchemaTokens = Math.max(prev.maxSchemaTokens, tok);
        prev.totalSchemaTokens += tok;
        schemaMaxMap.set(item.name, prev);
        if (item.server && item.server !== "builtin") {
          perReqServer.set(item.server, (perReqServer.get(item.server) || 0) + tok);
        }
      }
      for (const [srv, tok] of perReqServer.entries()) {
        const prev = serverLatestMap.get(srv) || { server: srv, maxSchemaTokens: 0, totalSchemaTokens: 0 };
        prev.maxSchemaTokens = Math.max(prev.maxSchemaTokens, tok);
        prev.totalSchemaTokens += tok;
        serverLatestMap.set(srv, prev);
      }
    }

    if (Array.isArray(a.repeatedFiles)) {
      for (const rf of a.repeatedFiles) {
        if (!rf?.path) continue;
        const prev = repeatedFilesMap.get(rf.path) || { path: rf.path, maxReadsInTurn: 0, occurrences: 0, wastedTokens: 0 };
        prev.maxReadsInTurn = Math.max(prev.maxReadsInTurn, Number(rf.count || 0) || 0);
        prev.occurrences += 1;
        prev.wastedTokens += Number(rf.wastedTokens || 0) || 0;
        repeatedFilesMap.set(rf.path, prev);
      }
    }
  }

  const toolCalls = {};
  for (const [name, count] of [...toolCallsMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50)) {
    toolCalls[name] = count;
  }

  const topSchemas = [...schemaMaxMap.values()]
    .map((entry) => ({
      ...entry,
      calls: toolCallsMap.get(entry.name) || 0,
      unusedHeavy: entry.maxSchemaTokens >= 2000 && (toolCallsMap.get(entry.name) || 0) === 0,
    }))
    .sort((a, b) => b.totalSchemaTokens - a.totalSchemaTokens)
    .slice(0, 15);

  const serverCalls = new Map();
  for (const [name, count] of toolCallsMap.entries()) {
    const doubleMatch = name.match(/^mcp__([A-Za-z0-9._-]+)__/);
    const singleMatch = name.match(/^mcp_([A-Za-z0-9._-]+)_/);
    const srv = doubleMatch ? doubleMatch[1] : singleMatch ? singleMatch[1] : null;
    if (srv) serverCalls.set(srv, (serverCalls.get(srv) || 0) + count);
  }

  const mcpServers = [...serverLatestMap.values()]
    .map((entry) => ({
      ...entry,
      calls: serverCalls.get(entry.server) || 0,
      unusedHeavy: entry.maxSchemaTokens >= 2000 && (serverCalls.get(entry.server) || 0) === 0,
    }))
    .sort((a, b) => b.maxSchemaTokens - a.maxSchemaTokens);

  const repeatedFiles = [...repeatedFilesMap.values()]
    .sort((a, b) => b.wastedTokens - a.wastedTokens || b.maxReadsInTurn - a.maxReadsInTurn)
    .slice(0, 12);

  const alerts = [];
  for (const rf of repeatedFiles) {
    if (rf.maxReadsInTurn > 2) {
      alerts.push({
        type: "repeated_file_read",
        severity: "warn",
        label: `${rf.path} read ${rf.maxReadsInTurn}x in context`,
        tokens: rf.wastedTokens,
        actionLabel: "Enable Headroom / RTK",
      });
    }
  }
  for (const srv of mcpServers) {
    if (srv.unusedHeavy) {
      alerts.push({
        type: "unused_mcp_schema",
        severity: "warn",
        label: `MCP ${srv.server} (${srv.maxSchemaTokens.toLocaleString()} tok/req, 0 calls)`,
        tokens: srv.totalSchemaTokens,
        server: srv.server,
        actionLabel: "Disable in Native MCP",
      });
    }
  }
  if (totals.autopsySamples > 0 && totals.systemTokens / totals.autopsySamples >= 4000) {
    alerts.push({
      type: "heavy_system_rules",
      severity: "info",
      label: `System/Rules averaging ${Math.round(totals.systemTokens / totals.autopsySamples).toLocaleString()} tok/req`,
      tokens: totals.systemTokens,
      actionLabel: "Trim or lazy-load rules",
    });
  }

  return {
    sessionId: normalizedSession,
    totals,
    toolCalls,
    topSchemas,
    mcpServers,
    repeatedFiles,
    alerts,
    sessions: sessionRows.map((s) => ({
      sessionId: s.session_id,
      lastTimestamp: s.lastTimestamp,
      requests: Number(s.requests || 0),
    })),
  };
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
