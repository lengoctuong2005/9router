import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { isValidRuleName, toggleRule } from "@/lib/control/controlRegistry";
import {
  approveAsset,
  archiveStaleAsset,
  evaluateCuratorLifecycle,
  readCuratorLedger,
  rollbackCuratorOperation,
} from "@/lib/knowledge/curator";
import {
  emitMeshSignal,
  getFavoritesDualScope,
  getKnowledgeOverview,
  invalidateKnowledgeCache,
  listKnowledgeItems,
  readAssetContent,
  redactSecrets,
  setQuarantine,
  toggleAssetPin,
  toggleClaudePlugin,
  upsertFavorite,
} from "@/lib/knowledge/knowledgeBroker";
import {
  approvePendingMemory,
  getBoundedMemorySnapshot,
  listPendingMemory,
  proposeBoundedMemoryWrite,
  rejectPendingMemory,
  searchCrossHarnessSessions,
} from "@/lib/knowledge/sessionSearch";
import { resolveHarnessPaths } from "@/lib/paths/harnessPaths";

const require = createRequire(import.meta.url);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_KNOWLEDGE_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const FAVORITE_ALLOWED_KEYS = new Set(["action", "scope", "category", "key", "value", "projectDir"]);
const HARNESS_SLIM_ALLOWED_KEYS = new Set([
  "action",
  "dryRun",
  "includePlugins",
  "cleanAllHarnesses",
  "consolidateHooks",
]);
const CURATOR_ARCHIVE_ALLOWED_KEYS = new Set(["action", "assetId", "srcPath", "reason", "dryRun"]);
const MEMORY_PROPOSE_ALLOWED_KEYS = new Set(["action", "target", "operation", "content", "oldSubstring"]);
const MEMORY_REJECT_ALLOWED_KEYS = new Set(["action", "proposalId", "reason"]);

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
  }
  return true;
}

function hasOnlyAllowedKeys(obj, allowedKeys) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
}

function clampInt(raw, min, max, fallback) {
  if (raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function getSlimScriptPath() {
  const { geminiRoot } = resolveHarnessPaths();
  return path.join(geminiRoot, "scripts", "slim_harness_baseline.py");
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function hasSqliteTable(db, tableName) {
  if (!db) return false;
  try {
    const row = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1")
      .get(tableName);
    return Boolean(row?.ok);
  } catch {
    return false;
  }
}

function escapeLikePattern(term) {
  return String(term || "").replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function sanitizeGraphNode(row) {
  if (!row) return null;
  return {
    id: String(row.id || ""),
    type: redactSecrets(String(row.type || "")),
    name: redactSecrets(String(row.name || "")),
    filePath: row.file_path ? redactSecrets(String(row.file_path)) : null,
  };
}

function sanitizeGraphEdge(row) {
  return {
    sourceId: String(row.source_id || ""),
    targetId: String(row.target_id || ""),
    relationType: redactSecrets(String(row.relation_type || "")),
    weight: Number.isFinite(Number(row.weight)) ? Number(row.weight) : 1,
    sourceName: row.source_name ? redactSecrets(String(row.source_name)) : null,
    sourceType: row.source_type ? redactSecrets(String(row.source_type)) : null,
    targetName: row.target_name ? redactSecrets(String(row.target_name)) : null,
    targetType: row.target_type ? redactSecrets(String(row.target_type)) : null,
  };
}

function queryGraphExplorer({ q = "", nodeId = "", limit = 50, offset = 0 } = {}) {
  const paths = resolveHarnessPaths();
  const safeLimit = Math.min(Math.max(1, Math.trunc(Number(limit) || 50)), 50);
  const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
  const empty = {
    tab: "graph",
    q,
    nodeId,
    limit: safeLimit,
    offset: safeOffset,
    totalNodes: 0,
    totalEdges: 0,
    focusNode: null,
    nodes: [],
    edges: [],
  };

  const db = openReadOnlyDb(paths.antigravityDbPath);
  if (!db) return empty;

  try {
    if (!hasSqliteTable(db, "graph_nodes") || !hasSqliteTable(db, "graph_edges")) {
      return empty;
    }

    const totalNodes = Number(db.prepare("SELECT COUNT(*) AS cnt FROM graph_nodes").get()?.cnt || 0);
    let totalEdges = Number(db.prepare("SELECT COUNT(*) AS cnt FROM graph_edges").get()?.cnt || 0);
    let focusNode = null;
    let edgeRows = [];
    const nodeMap = new Map();

    if (nodeId) {
      const focusRow = db
        .prepare("SELECT id, type, name, file_path FROM graph_nodes WHERE id = ? LIMIT 1")
        .get(nodeId);
      focusNode = sanitizeGraphNode(focusRow);
      if (focusNode) nodeMap.set(focusNode.id, focusNode);

      totalEdges = Number(
        db
          .prepare("SELECT COUNT(*) AS cnt FROM graph_edges WHERE source_id = ? OR target_id = ?")
          .get(nodeId, nodeId)?.cnt || 0
      );

      edgeRows = db
        .prepare(
          `SELECT e.source_id, e.target_id, e.relation_type, e.weight,
                  sn.name AS source_name, sn.type AS source_type,
                  tn.name AS target_name, tn.type AS target_type
           FROM graph_edges e
           LEFT JOIN graph_nodes sn ON sn.id = e.source_id
           LEFT JOIN graph_nodes tn ON tn.id = e.target_id
           WHERE e.source_id = ? OR e.target_id = ?
           ORDER BY e.weight DESC, e.source_id ASC, e.target_id ASC
           LIMIT ? OFFSET ?`
        )
        .all(nodeId, nodeId, safeLimit, safeOffset);
    } else if (q.trim()) {
      const pattern = `%${escapeLikePattern(q.trim().toLowerCase())}%`;
      const matchedNodes = db
        .prepare(
          `SELECT id, type, name, file_path
           FROM graph_nodes
           WHERE lower(name) LIKE ? ESCAPE '\\'
              OR lower(type) LIKE ? ESCAPE '\\'
              OR lower(coalesce(file_path, '')) LIKE ? ESCAPE '\\'
           ORDER BY name ASC
           LIMIT 50`
        )
        .all(pattern, pattern, pattern);

      for (const n of matchedNodes) {
        const sanitized = sanitizeGraphNode(n);
        if (sanitized) nodeMap.set(sanitized.id, sanitized);
      }

      const ids = Array.from(nodeMap.keys());
      if (ids.length > 0) {
        const placeholders = ids.map(() => "?").join(", ");
        totalEdges = Number(
          db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM graph_edges
               WHERE source_id IN (${placeholders}) OR target_id IN (${placeholders})`
            )
            .get(...ids, ...ids)?.cnt || 0
        );

        edgeRows = db
          .prepare(
            `SELECT e.source_id, e.target_id, e.relation_type, e.weight,
                    sn.name AS source_name, sn.type AS source_type,
                    tn.name AS target_name, tn.type AS target_type
             FROM graph_edges e
             LEFT JOIN graph_nodes sn ON sn.id = e.source_id
             LEFT JOIN graph_nodes tn ON tn.id = e.target_id
             WHERE e.source_id IN (${placeholders}) OR e.target_id IN (${placeholders})
             ORDER BY e.weight DESC, e.source_id ASC, e.target_id ASC
             LIMIT ? OFFSET ?`
          )
          .all(...ids, ...ids, safeLimit, safeOffset);
      } else {
        totalEdges = 0;
      }
    } else {
      const defaultNodes = db
        .prepare("SELECT id, type, name, file_path FROM graph_nodes ORDER BY name ASC LIMIT 50")
        .all();
      for (const n of defaultNodes) {
        const sanitized = sanitizeGraphNode(n);
        if (sanitized) nodeMap.set(sanitized.id, sanitized);
      }
      edgeRows = db
        .prepare(
          `SELECT e.source_id, e.target_id, e.relation_type, e.weight,
                  sn.name AS source_name, sn.type AS source_type,
                  tn.name AS target_name, tn.type AS target_type
           FROM graph_edges e
           LEFT JOIN graph_nodes sn ON sn.id = e.source_id
           LEFT JOIN graph_nodes tn ON tn.id = e.target_id
           ORDER BY e.weight DESC, e.source_id ASC, e.target_id ASC
           LIMIT ? OFFSET ?`
        )
        .all(safeLimit, safeOffset);
    }

    const missingIds = new Set();
    for (const edge of edgeRows) {
      if (edge.source_id && !nodeMap.has(edge.source_id)) missingIds.add(edge.source_id);
      if (edge.target_id && !nodeMap.has(edge.target_id)) missingIds.add(edge.target_id);
    }
    if (missingIds.size > 0) {
      const ids = Array.from(missingIds).slice(0, 100);
      const placeholders = ids.map(() => "?").join(", ");
      const extraNodes = db
        .prepare(`SELECT id, type, name, file_path FROM graph_nodes WHERE id IN (${placeholders})`)
        .all(...ids);
      for (const n of extraNodes) {
        const sanitized = sanitizeGraphNode(n);
        if (sanitized) nodeMap.set(sanitized.id, sanitized);
      }
    }

    return {
      tab: "graph",
      q,
      nodeId,
      limit: safeLimit,
      offset: safeOffset,
      totalNodes,
      totalEdges,
      focusNode,
      nodes: Array.from(nodeMap.values()),
      edges: edgeRows.map(sanitizeGraphEdge),
    };
  } catch {
    return empty;
  } finally {
    try {
      db.close();
    } catch {}
  }
}

function queryDbHealth() {
  const paths = resolveHarnessPaths();

  const compliance = {
    exists: false,
    path: paths.complianceDbPath,
    violationsCount: 0,
    scansCount: 0,
    violations: [],
    scans: [],
  };

  const complianceDb = openReadOnlyDb(paths.complianceDbPath);
  if (complianceDb) {
    compliance.exists = true;
    try {
      if (hasSqliteTable(complianceDb, "violations")) {
        compliance.violationsCount = Number(
          complianceDb.prepare("SELECT COUNT(*) AS cnt FROM violations").get()?.cnt || 0
        );
        const rows = complianceDb
          .prepare(
            `SELECT id, scan_id, project, category, severity, detail, matched_text, line_number, created_at
             FROM violations
             ORDER BY created_at DESC, id DESC
             LIMIT 50`
          )
          .all();
        compliance.violations = rows.map((r) => ({
          id: r.id,
          scanId: String(r.scan_id || ""),
          project: r.project ? redactSecrets(String(r.project)) : null,
          category: redactSecrets(String(r.category || "")),
          severity: String(r.severity || "warning"),
          detail: redactSecrets(String(r.detail || "")),
          matchedText: r.matched_text ? redactSecrets(String(r.matched_text)) : null,
          lineNumber: r.line_number ?? null,
          createdAt: r.created_at ?? null,
        }));
      }
      if (hasSqliteTable(complianceDb, "scans")) {
        compliance.scansCount = Number(
          complianceDb.prepare("SELECT COUNT(*) AS cnt FROM scans").get()?.cnt || 0
        );
        const scanRows = complianceDb
          .prepare(
            `SELECT id, project, total_violations, text_length, categories, created_at
             FROM scans
             ORDER BY created_at DESC
             LIMIT 20`
          )
          .all();
        compliance.scans = scanRows.map((r) => ({
          id: String(r.id || ""),
          project: r.project ? redactSecrets(String(r.project)) : null,
          totalViolations: Number(r.total_violations || 0),
          textLength: Number(r.text_length || 0),
          categories: redactSecrets(String(r.categories || "{}")),
          createdAt: r.created_at ?? null,
        }));
      }
    } catch {
    } finally {
      try {
        complianceDb.close();
      } catch {}
    }
  }

  const turnQueue = {
    exists: false,
    path: paths.turnQueueDbPath,
    leasesCount: 0,
    waitForEdgesCount: 0,
    batchReceiptsCount: 0,
    resourceLeases: [],
  };

  const turnQueueDb = openReadOnlyDb(paths.turnQueueDbPath);
  if (turnQueueDb) {
    turnQueue.exists = true;
    try {
      if (hasSqliteTable(turnQueueDb, "resource_leases")) {
        turnQueue.leasesCount = Number(
          turnQueueDb.prepare("SELECT COUNT(*) AS cnt FROM resource_leases").get()?.cnt || 0
        );
        const leaseRows = turnQueueDb
          .prepare(
            `SELECT resource_id, holder_agent_id, priority_tier, fencing_token, acquired_at, expires_at
             FROM resource_leases
             ORDER BY acquired_at DESC
             LIMIT 50`
          )
          .all();
        turnQueue.resourceLeases = leaseRows.map((r) => ({
          resourceId: redactSecrets(String(r.resource_id || "")),
          holderAgentId: redactSecrets(String(r.holder_agent_id || "")),
          priorityTier: Number(r.priority_tier || 0),
          fencingToken: Number(r.fencing_token || 0),
          acquiredAt: r.acquired_at ?? null,
          expiresAt: r.expires_at ?? null,
        }));
      }
      if (hasSqliteTable(turnQueueDb, "wait_for_edges")) {
        turnQueue.waitForEdgesCount = Number(
          turnQueueDb.prepare("SELECT COUNT(*) AS cnt FROM wait_for_edges").get()?.cnt || 0
        );
      }
      if (hasSqliteTable(turnQueueDb, "durable_batch_receipts")) {
        turnQueue.batchReceiptsCount = Number(
          turnQueueDb.prepare("SELECT COUNT(*) AS cnt FROM durable_batch_receipts").get()?.cnt || 0
        );
      }
    } catch {
    } finally {
      try {
        turnQueueDb.close();
      } catch {}
    }
  }

  return {
    tab: "db-health",
    compliance,
    turnQueue,
  };
}

function parseKnowledgePayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.action !== "string") return null;

  switch (body.action) {
    case "asset.togglePin": {
      if (!hasExactKeys(body, ["action", "type", "id", "pinned"])) return null;
      if (body.type !== "skill" && body.type !== "agent") return null;
      if (typeof body.id !== "string" || !body.id.trim() || body.id.length > 256) return null;
      if (typeof body.pinned !== "boolean") return null;
      return { action: body.action, type: body.type, id: body.id.trim(), pinned: body.pinned };
    }
    case "plugin.toggle": {
      if (!hasExactKeys(body, ["action", "pluginId", "enabled"])) return null;
      if (typeof body.pluginId !== "string" || !body.pluginId.trim() || body.pluginId.length > 256) return null;
      if (typeof body.enabled !== "boolean") return null;
      return { action: body.action, pluginId: body.pluginId.trim(), enabled: body.enabled };
    }
    case "rule.toggle": {
      if (!hasExactKeys(body, ["action", "harness", "name", "enabled"])) return null;
      if (body.harness !== "claude" && body.harness !== "gemini") return null;
      if (!isValidRuleName(body.name)) return null;
      if (typeof body.enabled !== "boolean") return null;
      return { action: body.action, harness: body.harness, name: body.name, enabled: body.enabled };
    }
    case "memory.quarantine": {
      if (!hasExactKeys(body, ["action", "kind", "itemId", "quarantined"])) return null;
      if (body.kind !== "memory" && body.kind !== "prompt") return null;
      if (typeof body.itemId !== "string" || !body.itemId.trim() || body.itemId.length > 256) return null;
      if (typeof body.quarantined !== "boolean") return null;
      return { action: body.action, kind: body.kind, itemId: body.itemId.trim(), quarantined: body.quarantined };
    }
    case "favorite.upsert": {
      if (!hasOnlyAllowedKeys(body, FAVORITE_ALLOWED_KEYS)) return null;
      if (body.scope !== "global" && body.scope !== "project") return null;
      if (typeof body.category !== "string" || !body.category.trim() || body.category.length > 128) return null;
      if (typeof body.key !== "string" || !body.key.trim() || body.key.length > 128) return null;
      if (typeof body.value !== "string" || !body.value.trim() || body.value.length > 2000) return null;
      if (
        body.projectDir !== undefined &&
        (typeof body.projectDir !== "string" || body.projectDir.length > 512 || body.projectDir.includes("\0"))
      ) {
        return null;
      }
      return {
        action: body.action,
        scope: body.scope,
        category: body.category.trim(),
        key: body.key.trim(),
        value: body.value.trim(),
        projectDir: body.projectDir ? body.projectDir.trim() : "",
      };
    }
    case "harness.slim": {
      if (!hasOnlyAllowedKeys(body, HARNESS_SLIM_ALLOWED_KEYS)) return null;
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return null;
      if (body.includePlugins !== undefined && typeof body.includePlugins !== "boolean") return null;
      if (body.cleanAllHarnesses !== undefined && typeof body.cleanAllHarnesses !== "boolean") return null;
      if (body.consolidateHooks !== undefined && typeof body.consolidateHooks !== "boolean") return null;
      return {
        action: body.action,
        dryRun: body.dryRun !== undefined ? body.dryRun : true,
        includePlugins: body.includePlugins !== undefined ? body.includePlugins : true,
        cleanAllHarnesses: body.cleanAllHarnesses !== undefined ? body.cleanAllHarnesses : true,
        consolidateHooks: body.consolidateHooks !== undefined ? body.consolidateHooks : true,
      };
    }
    case "harness.restore":
    case "harness.rollback": {
      if (!hasExactKeys(body, ["action"])) return null;
      return { action: "harness.restore" };
    }
    case "curator.archive": {
      if (!hasOnlyAllowedKeys(body, CURATOR_ARCHIVE_ALLOWED_KEYS)) return null;
      if (typeof body.assetId !== "string" || !body.assetId.trim() || body.assetId.length > 256) return null;
      if (
        typeof body.srcPath !== "string" ||
        !body.srcPath.trim() ||
        body.srcPath.length > 1024 ||
        body.srcPath.includes("\0")
      ) {
        return null;
      }
      if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 512)) return null;
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") return null;
      return {
        action: body.action,
        assetId: body.assetId.trim(),
        srcPath: body.srcPath.trim(),
        reason: body.reason ? body.reason.trim() : "stale",
        dryRun: body.dryRun !== undefined ? body.dryRun : false,
      };
    }
    case "curator.rollback": {
      if (!hasExactKeys(body, ["action", "opId"])) return null;
      if (typeof body.opId !== "string" || !body.opId.trim() || body.opId.length > 128) return null;
      return { action: body.action, opId: body.opId.trim() };
    }
    case "curator.approve": {
      if (!hasExactKeys(body, ["action", "assetId"])) return null;
      if (typeof body.assetId !== "string" || !body.assetId.trim() || body.assetId.length > 256) return null;
      return { action: body.action, assetId: body.assetId.trim() };
    }
    case "memory.propose": {
      if (!hasOnlyAllowedKeys(body, MEMORY_PROPOSE_ALLOWED_KEYS)) return null;
      if (typeof body.target !== "string" || !body.target.trim() || body.target.length > 64) return null;
      if (typeof body.operation !== "string" || !body.operation.trim() || body.operation.length > 32) return null;
      if (body.content !== undefined && (typeof body.content !== "string" || body.content.length > 8192)) return null;
      if (
        body.oldSubstring !== undefined &&
        (typeof body.oldSubstring !== "string" || body.oldSubstring.length > 8192)
      ) {
        return null;
      }
      return {
        action: body.action,
        target: body.target.trim(),
        operation: body.operation.trim(),
        content: body.content ?? "",
        oldSubstring: body.oldSubstring ?? "",
      };
    }
    case "memory.listPending": {
      if (!hasExactKeys(body, ["action"])) return null;
      return { action: body.action };
    }
    case "memory.approvePending": {
      if (!hasExactKeys(body, ["action", "proposalId"])) return null;
      if (typeof body.proposalId !== "string" || !body.proposalId.trim() || body.proposalId.length > 128) return null;
      return { action: body.action, proposalId: body.proposalId.trim() };
    }
    case "memory.rejectPending": {
      if (!hasOnlyAllowedKeys(body, MEMORY_REJECT_ALLOWED_KEYS)) return null;
      if (typeof body.proposalId !== "string" || !body.proposalId.trim() || body.proposalId.length > 128) return null;
      if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 512)) return null;
      return {
        action: body.action,
        proposalId: body.proposalId.trim(),
        reason: body.reason ? body.reason.trim() : "",
      };
    }
    default:
      return null;
  }
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  try {
    const { searchParams } = new URL(request.url);
    const readType = searchParams.get("readType");
    const readId = searchParams.get("readId");

    if (readType || readId) {
      if (!readType || !readId) {
        return jsonResponse({ error: "readType and readId are both required" }, 400);
      }
      const asset = await readAssetContent(readType, readId);
      if (!asset) return jsonResponse({ error: "Asset not found" }, 404);
      return jsonResponse(asset, 200);
    }

    const tab = searchParams.get("tab") || "overview";
    if (tab === "overview") {
      return jsonResponse(await getKnowledgeOverview(), 200);
    }

    const limit = clampInt(searchParams.get("limit"), 1, 200, 50);
    const offset = clampInt(searchParams.get("offset"), 0, 10000, 0);
    const q = searchParams.get("q") || "";
    const category = searchParams.get("category") || "";
    const status = searchParams.get("status") || "";

    if (tab === "favorites") {
      const projectDir = searchParams.get("projectDir") || "";
      const [overview, favorites, listResult] = await Promise.all([
        getKnowledgeOverview(),
        getFavoritesDualScope(projectDir),
        listKnowledgeItems({ tab: "favorites", q, category, status, limit, offset }),
      ]);
      return jsonResponse({ overview, favorites, ...listResult }, 200);
    }

    if (tab === "graph") {
      const nodeId = searchParams.get("nodeId") || "";
      const graphLimit = clampInt(searchParams.get("limit"), 1, 50, 50);
      return jsonResponse(queryGraphExplorer({ q, nodeId, limit: graphLimit, offset }), 200);
    }

    if (tab === "db-health") {
      return jsonResponse(queryDbHealth(), 200);
    }

    if (tab === "sessions") {
      const harness = searchParams.get("harness") || "all";
      const sessionLimit = clampInt(searchParams.get("limit"), 1, 100, 20);
      return jsonResponse(
        {
          tab: "sessions",
          ...searchCrossHarnessSessions({ query: q, harness, limit: sessionLimit }),
        },
        200
      );
    }

    if (tab === "curator") {
      const staleDays = clampInt(searchParams.get("staleDays"), 1, 365, 14);
      const archiveDays = clampInt(searchParams.get("archiveDays"), 1, 730, 30);
      const skillsResult = listKnowledgeItems({ tab: "skills", limit: "all", offset: 0 });
      const rulesResult = listKnowledgeItems({ tab: "rules", limit: "all", offset: 0 });
      const catalogItems = [...skillsResult.items, ...rulesResult.items];
      const totalCatalogCount = Number(skillsResult.total || 0) + Number(rulesResult.total || 0);
      const lifecycle = evaluateCuratorLifecycle(catalogItems, { staleDays, archiveDays });
      const ql = q.trim().toLowerCase();
      const filteredItems = lifecycle.items.filter((item) => {
        if (status && status !== "all" && item.lifecycle !== status) return false;
        if (ql) {
          const hay = `${item.id || ""} ${item.name || ""} ${item.title || ""} ${item.category || ""}`.toLowerCase();
          if (!hay.includes(ql)) return false;
        }
        return true;
      });
      const curatorLimitParam = searchParams.get("limit");
      const paginatedItems =
        curatorLimitParam !== null && curatorLimitParam !== "all"
          ? filteredItems.slice(offset, offset + limit)
          : filteredItems;
      const ledgerAll = readCuratorLedger();
      const pendingMemory = listPendingMemory();
      const boundedMemory = getBoundedMemorySnapshot();
      return jsonResponse(
        {
          tab: "curator",
          totalCatalogCount,
          filteredCount: filteredItems.length,
          counts: lifecycle.counts,
          thresholds: lifecycle.thresholds,
          evaluatedAt: lifecycle.evaluatedAt,
          items: paginatedItems,
          ledger: ledgerAll.slice(-50),
          ledgerTotal: ledgerAll.length,
          pendingMemory,
          boundedMemory,
        },
        200
      );
    }

    const result = await listKnowledgeItems({
      tab,
      q,
      category,
      status,
      limit,
      offset,
    });
    return jsonResponse(result, 200);
  } catch (err) {
    const status = err?.statusCode || err?.status;
    if (status === 400 || status === 403 || status === 404 || status === 422) {
      return jsonResponse({ error: err.message || "Request error" }, status);
    }
    return jsonResponse({ error: "Failed to read native knowledge state" }, 500);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const mediaType = (request.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return jsonResponse({ error: "Unsupported Content-Type" }, 415);
  }

  let rawBody;
  try {
    rawBody = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  const parsed = parseKnowledgePayload(rawBody);
  if (!parsed) {
    return jsonResponse({ error: "Invalid request payload" }, 400);
  }

  try {
    if (parsed.action === "asset.togglePin") {
      const result = await toggleAssetPin(parsed.type, parsed.id, parsed.pinned);
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "plugin.toggle") {
      const result = await toggleClaudePlugin(parsed.pluginId, parsed.enabled);
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "rule.toggle") {
      const result = await toggleRule(parsed.harness, parsed.name, parsed.enabled);
      invalidateKnowledgeCache();
      emitMeshSignal("vault-mutate", { action: parsed.action, target: parsed.name || "harness" });
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "memory.quarantine") {
      const result = await setQuarantine(parsed.kind, parsed.itemId, parsed.quarantined);
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "favorite.upsert") {
      const result = await upsertFavorite({
        scope: parsed.scope,
        category: parsed.category,
        key: parsed.key,
        value: parsed.value,
        projectDir: parsed.projectDir,
      });
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "harness.slim") {
      const args = ["-I", getSlimScriptPath(), "--json", parsed.dryRun ? "--dry-run" : "--apply"];
      if (parsed.includePlugins) args.push("--include-plugins");
      if (parsed.cleanAllHarnesses) args.push("--clean-all-harnesses");
      if (parsed.consolidateHooks) args.push("--consolidate-hooks");
      const stdout = execFileSync("python3", args, { timeout: 15000, encoding: "utf8" });
      const result = JSON.parse(stdout);
      invalidateKnowledgeCache();
      emitMeshSignal("vault-mutate", { action: parsed.action, target: parsed.name || "harness" });
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "harness.restore") {
      const args = ["-I", getSlimScriptPath(), "--json", "--rollback"];
      const stdout = execFileSync("python3", args, { timeout: 15000, encoding: "utf8" });
      const result = JSON.parse(stdout);
      invalidateKnowledgeCache();
      emitMeshSignal("vault-mutate", { action: parsed.action, target: parsed.name || "harness" });
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "curator.archive") {
      const result = archiveStaleAsset(parsed.assetId, {
        reason: parsed.reason,
        srcPath: parsed.srcPath,
        dryRun: parsed.dryRun,
      });
      if (!parsed.dryRun) {
        invalidateKnowledgeCache();
        emitMeshSignal("vault-mutate", { action: parsed.action, target: parsed.assetId });
      }
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "curator.rollback") {
      const result = rollbackCuratorOperation(parsed.opId);
      invalidateKnowledgeCache();
      emitMeshSignal("vault-mutate", { action: parsed.action, target: parsed.opId });
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "curator.approve") {
      const result = approveAsset(parsed.assetId);
      invalidateKnowledgeCache();
      emitMeshSignal("vault-mutate", { action: parsed.action, target: parsed.assetId });
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "memory.propose") {
      const result = proposeBoundedMemoryWrite({
        target: parsed.target,
        operation: parsed.operation,
        content: parsed.content,
        oldSubstring: parsed.oldSubstring,
      });
      emitMeshSignal("vault-mutate", { action: parsed.action, target: parsed.target });
      return jsonResponse(
        { result, pending: listPendingMemory(), overview: await getKnowledgeOverview() },
        200
      );
    }

    if (parsed.action === "memory.listPending") {
      const result = listPendingMemory();
      return jsonResponse({ result, overview: await getKnowledgeOverview() }, 200);
    }

    if (parsed.action === "memory.approvePending") {
      const result = approvePendingMemory(parsed.proposalId);
      emitMeshSignal("vault-mutate", { action: parsed.action, target: result.target });
      return jsonResponse(
        {
          result,
          pending: listPendingMemory(),
          boundedMemory: getBoundedMemorySnapshot(),
          overview: await getKnowledgeOverview(),
        },
        200
      );
    }

    if (parsed.action === "memory.rejectPending") {
      const result = rejectPendingMemory(parsed.proposalId, { reason: parsed.reason });
      emitMeshSignal("vault-mutate", { action: parsed.action, target: result.target });
      return jsonResponse(
        { result, pending: listPendingMemory(), overview: await getKnowledgeOverview() },
        200
      );
    }

    return jsonResponse({ error: "Invalid request payload" }, 400);
  } catch (err) {
    const status = err?.statusCode || err?.status;
    if (status === 422 || err?.code === "SECRET_DETECTED") {
      return jsonResponse({ error: err.message || "Secret detected in favorite value" }, 422);
    }
    if (err?.code === "ERR_PATH_OUTSIDE_HARNESS_ROOTS") {
      return jsonResponse({ error: err.message || "Path outside harness roots" }, 403);
    }
    if (status === 400 || status === 403 || status === 404) {
      return jsonResponse({ error: err.message || "Request error" }, status);
    }
    if (/not found|missing/i.test(err?.message || "")) {
      return jsonResponse({ error: err.message }, 404);
    }
    if (/already rolled back|already exists/i.test(err?.message || "")) {
      return jsonResponse({ error: err.message }, 409);
    }
    return jsonResponse({ error: "Failed to update native knowledge" }, 500);
  }
}
