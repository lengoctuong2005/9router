import crypto from "node:crypto";

export const MAX_CACHE_ENTRIES = 512;
export const DEFAULT_TTL_MS = 60_000;

const cacheStore = new Map();
const inFlightStore = new Map();
const pureActionStore = new Map();
const stats = {
  hits: 0,
  misses: 0,
  coalesced: 0,
};

function readHeader(headers, targetName) {
  if (!headers) return null;
  const lowerTarget = targetName.toLowerCase();
  if (typeof headers.get === "function") {
    return headers.get(targetName);
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lowerTarget) return v;
    }
  }
  return null;
}

function isEventStreamResponse(response) {
  const ct = readHeader(response?.headers, "content-type");
  return typeof ct === "string" && ct.toLowerCase().includes("text/event-stream");
}

function hasToolSignals(body) {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (Array.isArray(body.functions) && body.functions.length > 0) return true;
  if (body.tool_choice != null || body.function_call != null) return true;
  if (body.toolConfig != null || body.tool_config != null) return true;

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "tool" || msg.role === "function") return true;
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
      if (msg.function_call != null) return true;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (
            block &&
            typeof block === "object" &&
            (block.type === "tool_use" ||
              block.type === "tool_result" ||
              block.type === "server_tool_use" ||
              block.type === "mcp_tool_use" ||
              block.type === "mcp_tool_result")
          ) {
            return true;
          }
        }
      }
    }
  }

  if (Array.isArray(body.contents)) {
    for (const item of body.contents) {
      if (!item || !Array.isArray(item.parts)) continue;
      for (const part of item.parts) {
        if (part && typeof part === "object" && (part.functionCall != null || part.functionResponse != null)) {
          return true;
        }
      }
    }
  }

  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue;
      if (
        item.role === "tool" ||
        item.type === "function_call" ||
        item.type === "function_call_output" ||
        item.type === "tool_call" ||
        item.type === "tool_result"
      ) {
        return true;
      }
    }
  }

  return false;
}

function stableStringify(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableStringify(item))).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${stableStringify(value[k])}`);
  }
  return `{${entries.join(",")}}`;
}

function hashScope(scope) {
  if (!scope) return "local";
  return crypto.createHash("sha256").update(String(scope)).digest("hex").slice(0, 16);
}

export function buildRequestDedupKey({ model, body, scope } = {}) {
  const payload = {
    scope: hashScope(scope),
    model: model ?? body?.model ?? "",
    body: body ?? null,
  };
  return crypto.createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function isCacheEligible({ body, cacheable }) {
  if (cacheable === false) return false;
  if (body?.stream === true) return false;
  if (hasToolSignals(body)) return false;
  if (cacheable === true) return true;
  return body?.temperature === 0;
}

function materializeResponseFromEntry(entry) {
  return new Response(entry.bytes.slice(0), {
    status: entry.status,
    statusText: entry.statusText,
    headers: new Headers(entry.headers),
  });
}

async function snapshotResponse(response) {
  const bytes = await response.arrayBuffer();
  return {
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(response.headers.entries()),
    bytes,
  };
}

function setLruEntry(key, snapshot, ttlMs) {
  if (!snapshot) return;
  if (cacheStore.has(key)) {
    cacheStore.delete(key);
  } else if (cacheStore.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cacheStore.keys().next().value;
    if (oldestKey !== undefined) cacheStore.delete(oldestKey);
  }
  cacheStore.set(key, {
    snapshot,
    expiresAt: Date.now() + ttlMs,
  });
}

export async function getCachedOrExecute({
  key,
  body,
  headers,
  scope,
  cacheable,
  ttlMs = DEFAULT_TTL_MS,
  execute,
}) {
  if (!isCacheEligible({ body, cacheable })) {
    return execute();
  }

  const effectiveKey = key || buildRequestDedupKey({ body, scope });
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  const now = Date.now();

  const cached = cacheStore.get(effectiveKey);
  if (cached) {
    if (now <= cached.expiresAt) {
      cacheStore.delete(effectiveKey);
      cacheStore.set(effectiveKey, cached);
      stats.hits++;
      return materializeResponseFromEntry(cached.snapshot);
    }
    cacheStore.delete(effectiveKey);
  }

  if (inFlightStore.has(effectiveKey)) {
    const shared = await inFlightStore.get(effectiveKey);
    if (!shared || shared.isStream || !shared.ok) {
      return execute();
    }
    stats.coalesced++;
    if (shared.snapshot) return materializeResponseFromEntry(shared.snapshot);
    return typeof shared.response?.clone === "function" ? shared.response.clone() : shared.response;
  }

  stats.misses++;
  const promise = (async () => {
    const res = await execute();
    if (!res) return { isStream: false, ok: false, snapshot: null, response: res };
    if (isEventStreamResponse(res)) {
      return { isStream: true, ok: res.ok, snapshot: null, response: res };
    }
    if (typeof res.arrayBuffer === "function") {
      const snapshot = await snapshotResponse(res);
      if (res.ok) setLruEntry(effectiveKey, snapshot, effectiveTtl);
      return { isStream: false, ok: res.ok, snapshot, response: null };
    }
    return { isStream: false, ok: Boolean(res.ok), snapshot: null, response: res };
  })();

  inFlightStore.set(effectiveKey, promise);
  try {
    const settled = await promise;
    if (settled.isStream) {
      return settled.response;
    }
    if (settled.snapshot) {
      return materializeResponseFromEntry(settled.snapshot);
    }
    return settled.response;
  } finally {
    if (inFlightStore.get(effectiveKey) === promise) inFlightStore.delete(effectiveKey);
  }
}

export function clearLocalDedupCache() {
  cacheStore.clear();
  inFlightStore.clear();
  pureActionStore.clear();
  stats.hits = 0;
  stats.misses = 0;
  stats.coalesced = 0;
}

export function getLocalDedupStats() {
  return {
    size: cacheStore.size,
    maxEntries: MAX_CACHE_ENTRIES,
    inFlight: inFlightStore.size,
    hits: stats.hits,
    misses: stats.misses,
    coalesced: stats.coalesced,
  };
}

function computePureProofDigest({
  actionKey,
  toolName,
  inputHash,
  subtreeHash,
  seed,
  resultJson,
  createdAt,
  expiresAt,
}) {
  return crypto
    .createHash("sha256")
    .update(
      stableStringify({
        actionKey: String(actionKey ?? ""),
        toolName: String(toolName ?? ""),
        inputHash: String(inputHash ?? ""),
        subtreeHash: String(subtreeHash ?? ""),
        seed: String(seed ?? ""),
        resultJson: String(resultJson ?? ""),
        createdAt: Number(createdAt),
        expiresAt: expiresAt == null ? null : Number(expiresAt),
      })
    )
    .digest("hex");
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computePureActionKey({ toolName = "", args = null, subtreeHash = "", seed = "" } = {}) {
  return crypto
    .createHash("sha256")
    .update(
      stableStringify({
        toolName: String(toolName ?? ""),
        args: args === undefined ? null : args,
        subtreeHash: String(subtreeHash ?? ""),
        seed: String(seed ?? ""),
      })
    )
    .digest("hex");
}

export function putPureActionProof({
  actionKey,
  toolName = "",
  inputHash = "",
  subtreeHash = "",
  seed = "",
  result,
  ttlMs = 3600000,
  now = Date.now(),
  db = null,
} = {}) {
  if (typeof actionKey !== "string" || !actionKey.trim()) {
    throw new Error("actionKey is required");
  }
  const normalizedToolName = String(toolName ?? "");
  const normalizedInputHash = String(inputHash ?? "");
  const normalizedSubtreeHash = String(subtreeHash ?? "");
  const normalizedSeed = String(seed ?? "");
  const resultJson = stableStringify(result === undefined ? null : result);
  const createdAt = Number.isFinite(now) ? Math.trunc(now) : Date.now();
  const expiresAt =
    ttlMs === null || ttlMs === Infinity
      ? null
      : createdAt + (Number.isFinite(ttlMs) ? Math.trunc(ttlMs) : 3600000);
  const proofDigest = computePureProofDigest({
    actionKey,
    toolName: normalizedToolName,
    inputHash: normalizedInputHash,
    subtreeHash: normalizedSubtreeHash,
    seed: normalizedSeed,
    resultJson,
    createdAt,
    expiresAt,
  });

  if (db && typeof db.run === "function") {
    db.run(
      `INSERT INTO pure_action_cache (action_key, tool_name, input_hash, subtree_hash, seed, result_json, proof_digest, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(action_key) DO UPDATE SET
         tool_name = excluded.tool_name,
         input_hash = excluded.input_hash,
         subtree_hash = excluded.subtree_hash,
         seed = excluded.seed,
         result_json = excluded.result_json,
         proof_digest = excluded.proof_digest,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`,
      [
        actionKey,
        normalizedToolName,
        normalizedInputHash,
        normalizedSubtreeHash,
        normalizedSeed,
        resultJson,
        proofDigest,
        createdAt,
        expiresAt,
      ]
    );
  } else {
    if (pureActionStore.has(actionKey)) {
      pureActionStore.delete(actionKey);
    } else if (pureActionStore.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = pureActionStore.keys().next().value;
      if (oldestKey !== undefined) pureActionStore.delete(oldestKey);
    }
    pureActionStore.set(actionKey, {
      action_key: actionKey,
      tool_name: normalizedToolName,
      input_hash: normalizedInputHash,
      subtree_hash: normalizedSubtreeHash,
      seed: normalizedSeed,
      result_json: resultJson,
      proof_digest: proofDigest,
      created_at: createdAt,
      expires_at: expiresAt,
    });
  }

  return {
    ok: true,
    actionKey,
    toolName: normalizedToolName,
    inputHash: normalizedInputHash,
    subtreeHash: normalizedSubtreeHash,
    seed: normalizedSeed,
    resultJson,
    proofDigest,
    createdAt,
    expiresAt,
    storage: db && typeof db.run === "function" ? "db" : "memory",
  };
}

export function getPureActionProof({ actionKey, db = null, now = Date.now() } = {}) {
  if (typeof actionKey !== "string" || !actionKey.trim()) {
    return { hit: false, reason: "invalid_key", result: null };
  }
  const currentNow = Number.isFinite(now) ? Math.trunc(now) : Date.now();
  const useDb = Boolean(db && typeof db.get === "function");
  const row = useDb
    ? db.get(
        `SELECT action_key, tool_name, input_hash, subtree_hash, seed, result_json, proof_digest, created_at, expires_at
         FROM pure_action_cache
         WHERE action_key = ?`,
        [actionKey]
      )
    : pureActionStore.get(actionKey);

  if (!row) {
    return { hit: false, reason: "miss", result: null };
  }

  if (row.expires_at != null && currentNow >= Number(row.expires_at)) {
    if (!useDb) pureActionStore.delete(actionKey);
    return { hit: false, reason: "expired", result: null };
  }

  const expectedDigest = computePureProofDigest({
    actionKey: row.action_key,
    toolName: row.tool_name,
    inputHash: row.input_hash,
    subtreeHash: row.subtree_hash ?? "",
    seed: row.seed ?? "",
    resultJson: row.result_json,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  });

  if (!constantTimeHexEqual(row.proof_digest, expectedDigest)) {
    return { hit: false, reason: "tampered", result: null };
  }

  let parsedResult;
  try {
    parsedResult = JSON.parse(row.result_json);
  } catch {
    return { hit: false, reason: "corrupted", result: null };
  }

  if (!useDb) {
    pureActionStore.delete(actionKey);
    pureActionStore.set(actionKey, row);
  }

  return {
    hit: true,
    reason: "hit",
    actionKey: row.action_key,
    toolName: row.tool_name,
    inputHash: row.input_hash,
    subtreeHash: row.subtree_hash ?? "",
    seed: row.seed ?? "",
    result: parsedResult,
    proofDigest: row.proof_digest,
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
  };
}

function readEntryCallId(entry) {
  if (typeof entry === "string") return entry.trim();
  if (!entry || typeof entry !== "object") return "";
  const raw = entry.callId ?? entry.call_id ?? entry.id;
  return typeof raw === "string" ? raw.trim() : "";
}

export function verifyTurnFstBarrier({ toolIntents = [], toolReceipts = [] } = {}) {
  if (!Array.isArray(toolIntents) || !Array.isArray(toolReceipts)) {
    return {
      valid: false,
      matchedCallIds: [],
      missingReceiptIds: [],
      extraReceiptIds: [],
      duplicateIntentIds: [],
      duplicateReceiptIds: [],
      invalidIntentIndices: [],
      invalidReceiptIndices: [],
      errors: ["toolIntents and toolReceipts must be arrays"],
    };
  }

  const intentIds = new Set();
  const duplicateIntentIds = [];
  const invalidIntentIndices = [];
  const errors = [];

  for (let i = 0; i < toolIntents.length; i++) {
    const callId = readEntryCallId(toolIntents[i]);
    if (!callId) {
      invalidIntentIndices.push(i);
      errors.push(`invalid_intent_call_id:${i}`);
      continue;
    }
    if (intentIds.has(callId)) {
      if (!duplicateIntentIds.includes(callId)) duplicateIntentIds.push(callId);
      errors.push(`duplicate_intent_call_id:${callId}`);
      continue;
    }
    intentIds.add(callId);
  }

  const receiptIds = new Set();
  const duplicateReceiptIds = [];
  const invalidReceiptIndices = [];

  for (let i = 0; i < toolReceipts.length; i++) {
    const callId = readEntryCallId(toolReceipts[i]);
    if (!callId) {
      invalidReceiptIndices.push(i);
      errors.push(`invalid_receipt_call_id:${i}`);
      continue;
    }
    if (receiptIds.has(callId)) {
      if (!duplicateReceiptIds.includes(callId)) duplicateReceiptIds.push(callId);
      errors.push(`duplicate_receipt_call_id:${callId}`);
      continue;
    }
    receiptIds.add(callId);
  }

  const matchedCallIds = [];
  const missingReceiptIds = [];
  for (const id of intentIds) {
    if (receiptIds.has(id)) {
      matchedCallIds.push(id);
    } else {
      missingReceiptIds.push(id);
      errors.push(`missing_receipt:${id}`);
    }
  }

  const extraReceiptIds = [];
  for (const id of receiptIds) {
    if (!intentIds.has(id)) {
      extraReceiptIds.push(id);
      errors.push(`extra_receipt:${id}`);
    }
  }

  const valid =
    invalidIntentIndices.length === 0 &&
    invalidReceiptIndices.length === 0 &&
    duplicateIntentIds.length === 0 &&
    duplicateReceiptIds.length === 0 &&
    missingReceiptIds.length === 0 &&
    extraReceiptIds.length === 0;

  return {
    valid,
    matchedCallIds,
    missingReceiptIds,
    extraReceiptIds,
    duplicateIntentIds,
    duplicateReceiptIds,
    invalidIntentIndices,
    invalidReceiptIndices,
    errors,
  };
}
