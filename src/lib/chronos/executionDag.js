import crypto from "node:crypto";
import { redactSecretText, redactSecretsInValue } from "open-sse/utils/secretRedactor.js";

const initializedDbs = new WeakSet();
const memoryNodes = new Map();
let memorySeq = 0;

function canonicalize(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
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

function sha256Json(value) {
  const encoded = JSON.stringify(canonicalize(value));
  return crypto.createHash("sha256").update(encoded).digest("hex");
}

function ensureDagSchema(db) {
  if (initializedDbs.has(db)) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS chronos_execution_dag (
      node_id TEXT PRIMARY KEY,
      parent_id TEXT,
      session_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      context_hash TEXT NOT NULL,
      tool_io_hash TEXT NOT NULL,
      git_tree_hash TEXT,
      envelope_hash TEXT NOT NULL,
      oracle_verdict TEXT,
      model TEXT,
      meta_json TEXT,
      forked_from_node_id TEXT,
      seq INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_chronos_dag_session ON chronos_execution_dag(session_id, step_index, seq)");
  db.run("CREATE INDEX IF NOT EXISTS idx_chronos_dag_parent ON chronos_execution_dag(parent_id)");
  initializedDbs.add(db);
}

function rowToNode(row) {
  if (!row) return null;
  let meta = null;
  if (typeof row.meta_json === "string" && row.meta_json.trim()) {
    try {
      meta = JSON.parse(row.meta_json);
    } catch {
      meta = null;
    }
  }
  return {
    nodeId: row.node_id,
    parentId: row.parent_id ?? null,
    sessionId: row.session_id,
    stepIndex: Number(row.step_index),
    contextHash: row.context_hash,
    toolIoHash: row.tool_io_hash,
    gitTreeHash: row.git_tree_hash ?? null,
    envelopeHash: row.envelope_hash,
    oracleVerdict: row.oracle_verdict ?? null,
    model: row.model ?? null,
    meta,
    forkedFromNodeId: row.forked_from_node_id ?? null,
    createdAt: row.created_at,
  };
}

function getNode(db, nodeId) {
  if (!nodeId) return null;
  if (!db) {
    const rec = memoryNodes.get(nodeId);
    return rec ? { ...rec, meta: rec.meta ? structuredClone(rec.meta) : null } : null;
  }
  ensureDagSchema(db);
  const row = db.get("SELECT * FROM chronos_execution_dag WHERE node_id = ?", [nodeId]);
  return rowToNode(row);
}

function listSessionNodes(db, sessionId) {
  if (!sessionId) return [];
  if (!db) {
    return Array.from(memoryNodes.values())
      .filter((n) => n.sessionId === sessionId)
      .sort((a, b) => a.stepIndex - b.stepIndex || a.seq - b.seq)
      .map((n) => ({ ...n, meta: n.meta ? structuredClone(n.meta) : null }));
  }
  ensureDagSchema(db);
  const rows = db.all(
    "SELECT * FROM chronos_execution_dag WHERE session_id = ? ORDER BY step_index ASC, seq ASC",
    [sessionId]
  );
  return rows.map(rowToNode);
}

function nextMemorySeq(db) {
  if (!db) {
    memorySeq += 1;
    return memorySeq;
  }
  const row = db.get("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM chronos_execution_dag", []);
  return Number(row?.max_seq || 0) + 1;
}

export function computeEnvelopeHashes({ context = null, toolIo = null, gitTreeHash = null } = {}) {
  const normGitHash =
    typeof gitTreeHash === "string" && gitTreeHash.trim() ? gitTreeHash.trim() : null;
  const contextHash = sha256Json(context ?? null);
  const toolIoHash = sha256Json(toolIo ?? null);
  const envelopeHash = sha256Json({
    contextHash,
    toolIoHash,
    gitTreeHash: normGitHash,
  });
  return {
    contextHash,
    toolIoHash,
    gitTreeHash: normGitHash,
    envelopeHash,
  };
}

export function recordDagNode({
  db = null,
  nodeId = null,
  parentId = null,
  sessionId,
  stepIndex = null,
  context = null,
  toolIo = null,
  gitTreeHash = null,
  oracleVerdict = null,
  model = null,
  meta = null,
  forkedFromNodeId = null,
} = {}) {
  const cleanSessionId = typeof sessionId === "string" ? redactSecretText(sessionId.trim()) : "";
  if (!cleanSessionId) {
    throw new Error("sessionId is required");
  }
  const cleanNodeId =
    typeof nodeId === "string" && nodeId.trim() ? nodeId.trim() : crypto.randomUUID();
  const cleanParentId =
    typeof parentId === "string" && parentId.trim() ? parentId.trim() : null;
  if (cleanParentId && cleanParentId === cleanNodeId) {
    throw new Error("Self-referential parentId is not allowed");
  }

  let resolvedStep = Number.isInteger(stepIndex) ? stepIndex : null;
  if (resolvedStep === null) {
    const parent = cleanParentId ? getNode(db, cleanParentId) : null;
    if (parent) {
      resolvedStep = parent.stepIndex + 1;
    } else {
      const existing = listSessionNodes(db, cleanSessionId);
      resolvedStep = existing.length > 0 ? existing[existing.length - 1].stepIndex + 1 : 0;
    }
  }

  const hashes = computeEnvelopeHashes({ context, toolIo, gitTreeHash });
  const cleanVerdict =
    oracleVerdict === null || oracleVerdict === undefined
      ? null
      : redactSecretText(String(oracleVerdict).trim()) || null;
  const cleanModel =
    typeof model === "string" && model.trim() ? redactSecretText(model.trim()) : null;
  const cleanMeta =
    meta && typeof meta === "object" ? redactSecretsInValue(meta) : null;
  const cleanForkedFrom =
    typeof forkedFromNodeId === "string" && forkedFromNodeId.trim()
      ? forkedFromNodeId.trim()
      : null;
  const createdAt = new Date().toISOString();

  if (!db) {
    const seq = nextMemorySeq(null);
    const record = {
      nodeId: cleanNodeId,
      parentId: cleanParentId,
      sessionId: cleanSessionId,
      stepIndex: resolvedStep,
      contextHash: hashes.contextHash,
      toolIoHash: hashes.toolIoHash,
      gitTreeHash: hashes.gitTreeHash,
      envelopeHash: hashes.envelopeHash,
      oracleVerdict: cleanVerdict,
      model: cleanModel,
      meta: cleanMeta,
      forkedFromNodeId: cleanForkedFrom,
      seq,
      createdAt,
    };
    memoryNodes.set(cleanNodeId, record);
    return { ...record, meta: cleanMeta ? structuredClone(cleanMeta) : null };
  }

  ensureDagSchema(db);
  const seq = nextMemorySeq(db);
  const metaJson = cleanMeta ? JSON.stringify(cleanMeta) : null;
  db.run(
    `INSERT OR REPLACE INTO chronos_execution_dag (
      node_id, parent_id, session_id, step_index, context_hash, tool_io_hash,
      git_tree_hash, envelope_hash, oracle_verdict, model, meta_json,
      forked_from_node_id, seq, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      cleanNodeId,
      cleanParentId,
      cleanSessionId,
      resolvedStep,
      hashes.contextHash,
      hashes.toolIoHash,
      hashes.gitTreeHash,
      hashes.envelopeHash,
      cleanVerdict,
      cleanModel,
      metaJson,
      cleanForkedFrom,
      seq,
      createdAt,
    ]
  );

  return getNode(db, cleanNodeId);
}

export function getDagLineage({ db = null, sessionId = null, tipNodeId = null } = {}) {
  const normSession = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
  const normTip = typeof tipNodeId === "string" && tipNodeId.trim() ? tipNodeId.trim() : null;

  let tip = null;
  let sessionNodes = null;
  if (normTip) {
    tip = getNode(db, normTip);
    if (!tip) return [];
    if (normSession && tip.sessionId !== normSession) return [];
  } else if (normSession) {
    sessionNodes = listSessionNodes(db, normSession);
    if (sessionNodes.length === 0) return [];
    tip = sessionNodes[sessionNodes.length - 1];
  } else {
    return [];
  }

  const lineage = [];
  const visited = new Set();
  let cursor = tip;
  while (cursor && !visited.has(cursor.nodeId)) {
    visited.add(cursor.nodeId);
    lineage.unshift(cursor);
    cursor = cursor.parentId ? getNode(db, cursor.parentId) : null;
  }

  if (
    !normTip &&
    sessionNodes &&
    lineage.length === 1 &&
    sessionNodes.length > 1 &&
    sessionNodes.every((n) => !n.parentId)
  ) {
    return sessionNodes;
  }

  return lineage;
}

export function forkFromDagStep({
  db = null,
  sessionId = null,
  targetNodeId,
  newSessionId = null,
  note = "",
} = {}) {
  const normTarget = typeof targetNodeId === "string" && targetNodeId.trim() ? targetNodeId.trim() : "";
  if (!normTarget) {
    throw new Error("targetNodeId is required");
  }
  const target = getNode(db, normTarget);
  if (!target) {
    throw new Error(`Target DAG node not found: ${normTarget}`);
  }
  const normSession = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
  if (normSession && target.sessionId !== normSession) {
    const lineage = getDagLineage({ db, sessionId: normSession });
    if (!lineage.some((n) => n.nodeId === target.nodeId)) {
      throw new Error(`Target node ${normTarget} does not belong to session ${normSession}`);
    }
  }

  const forkSessionId =
    typeof newSessionId === "string" && newSessionId.trim()
      ? redactSecretText(newSessionId.trim())
      : `${target.sessionId}-fork-${crypto.randomUUID().slice(0, 8)}`;
  const cleanNote = redactSecretText(String(note || "").trim());

  const forkNode = recordDagNode({
    db,
    parentId: target.nodeId,
    sessionId: forkSessionId,
    stepIndex: target.stepIndex + 1,
    context: {
      forkedFromNodeId: target.nodeId,
      sourceSessionId: target.sessionId,
      note: cleanNote,
    },
    toolIo: null,
    gitTreeHash: target.gitTreeHash,
    oracleVerdict: null,
    model: target.model,
    forkedFromNodeId: target.nodeId,
    meta: {
      fork: true,
      forkedFromNodeId: target.nodeId,
      sourceSessionId: target.sessionId,
      note: cleanNote,
    },
  });

  return {
    forkNodeId: forkNode.nodeId,
    newSessionId: forkSessionId,
    sourceSessionId: target.sessionId,
    targetNodeId: target.nodeId,
    parentId: target.nodeId,
    stepIndex: forkNode.stepIndex,
    note: cleanNote,
    node: forkNode,
    lineage: getDagLineage({ db, tipNodeId: forkNode.nodeId }),
  };
}

function normalizeVerdict(raw) {
  if (raw === true) return "PASS";
  if (raw === false) return "FAIL";
  const text = String(raw || "").trim().toUpperCase();
  if (text === "PASS" || text === "PASSED" || text === "OK" || text === "SUCCESS") return "PASS";
  if (text === "FAIL" || text === "FAILED" || text === "ERROR") return "FAIL";
  return "UNKNOWN";
}

function round8(num) {
  return Math.round(Number(num || 0) * 1e8) / 1e8;
}

export function replayDagPolicy({ nodes = [], selectModelFn = null, costEstimatorFn = null } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const deltas = [];
  let baselinePass = 0;
  let baselineScored = 0;
  let simPass = 0;
  let simScored = 0;
  let baselineCostTotal = 0;
  let simCostTotal = 0;

  for (let i = 0; i < list.length; i += 1) {
    const node = list[i] || {};
    const baselineModel = node.model || null;
    const baselineVerdict = normalizeVerdict(node.oracleVerdict ?? node.verdict);
    const rawBaselineCost = node.costUsd ?? node.meta?.costUsd;
    const baselineCost = Number.isFinite(Number(rawBaselineCost))
      ? Number(rawBaselineCost)
      : typeof costEstimatorFn === "function"
        ? Number(costEstimatorFn(baselineModel, node, i) || 0)
        : 0;

    const selected = typeof selectModelFn === "function" ? selectModelFn(node, i, list) : baselineModel;
    const isObj = selected && typeof selected === "object";
    const simulatedModel = (isObj ? selected.model : selected) ?? baselineModel;
    const simulatedVerdict = isObj && (selected.oracleVerdict !== undefined || selected.verdict !== undefined || selected.pass !== undefined)
      ? normalizeVerdict(selected.oracleVerdict ?? selected.verdict ?? selected.pass)
      : baselineVerdict;
    const simulatedCost =
      isObj && Number.isFinite(Number(selected.costUsd))
        ? Number(selected.costUsd)
        : typeof costEstimatorFn === "function"
          ? Number(costEstimatorFn(simulatedModel, node, i) || 0)
          : baselineCost;

    if (baselineVerdict === "PASS" || baselineVerdict === "FAIL") {
      baselineScored += 1;
      if (baselineVerdict === "PASS") baselinePass += 1;
    }
    if (simulatedVerdict === "PASS" || simulatedVerdict === "FAIL") {
      simScored += 1;
      if (simulatedVerdict === "PASS") simPass += 1;
    }

    baselineCostTotal += baselineCost;
    simCostTotal += simulatedCost;

    deltas.push({
      nodeId: node.nodeId ?? null,
      stepIndex: Number.isInteger(node.stepIndex) ? node.stepIndex : i,
      baselineModel,
      simulatedModel,
      modelChanged: simulatedModel !== baselineModel,
      baselineVerdict,
      simulatedVerdict,
      verdictChanged: simulatedVerdict !== baselineVerdict,
      baselineCostUsd: round8(baselineCost),
      simulatedCostUsd: round8(simulatedCost),
      costDeltaUsd: round8(simulatedCost - baselineCost),
    });
  }

  const winRate = simScored > 0 ? Math.round((simPass / simScored) * 10000) / 10000 : 0;
  const baselineWinRate = baselineScored > 0 ? Math.round((baselinePass / baselineScored) * 10000) / 10000 : 0;
  const estimatedCostUsd = round8(simCostTotal);
  const baselineCostUsd = round8(baselineCostTotal);

  return {
    totalSteps: list.length,
    winRate,
    baselineWinRate,
    estimatedCostUsd,
    baselineCostUsd,
    costDeltaUsd: round8(estimatedCostUsd - baselineCostUsd),
    deltas,
  };
}
