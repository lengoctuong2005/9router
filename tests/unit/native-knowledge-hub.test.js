import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-nkh-db-"));
const tempControlHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-nkh-home-"));
const tempOutsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-nkh-outside-"));
const tempControlStatePath = path.join(tempControlHome, ".9router", "control-state.json");

process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_CONTROL_HOME = tempControlHome;
process.env.NATIVE_PERMISSIONS_HOME = tempControlHome;
process.env.NATIVE_HOOKS_HOME = tempControlHome;
process.env.AG_ROOT = path.join(tempControlHome, ".gemini");
process.env.CLAUDE_CONFIG_DIR = path.join(tempControlHome, ".claude");
process.env.HERMES_HOME = path.join(tempControlHome, ".hermes");
process.env.NATIVE_CONTROL_STATE_PATH = tempControlStatePath;
process.env.NATIVE_CONTROL_SKIP_PROBES = "1";
process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";

const require = createRequire(import.meta.url);
require("../../custom-server.js");
const { DatabaseSync } = require("node:sqlite");

const { updateSettings } = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("../../src/lib/auth/dashboardSession.js");
const { resolveHarnessPaths } = await import("../../src/lib/paths/harnessPaths.js");
const { invalidateKnowledgeCache } = await import("../../src/lib/knowledge/knowledgeBroker.js");
const knowledgeRoute = await import("../../src/app/api/native-knowledge/route.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;

let strongHashValue;
let validSessionCookie;

function makeTrustedHttpsRequest(urlPath, { method = "GET", headers = {}, body } = {}) {
  const reqHeaders = new Headers({
    host: "router.lan:20128",
    "x-9r-proto": "https",
    "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
    "x-9r-real-ip": "192.168.1.50",
    "x-9r-via-proxy": "1",
    ...headers,
  });
  const init = { method, headers: reqHeaders };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`https://0.0.0.0:20128${urlPath}`, init);
}

function writeFixtures() {
  for (const sub of [".claude", ".gemini", ".hermes", ".9router"]) {
    fs.rmSync(path.join(tempControlHome, sub), { recursive: true, force: true });
  }
  for (const entry of fs.readdirSync(tempDataDir)) {
    if (entry.endsWith(".json") || entry.endsWith(".jsonl")) {
      fs.rmSync(path.join(tempDataDir, entry), { force: true });
    }
  }

  const geminiDir = path.join(tempControlHome, ".gemini");
  const claudeDir = path.join(tempControlHome, ".claude");
  const hermesDir = path.join(tempControlHome, ".hermes");
  const routerDir = path.join(tempControlHome, ".9router");
  const vaultDir = path.join(geminiDir, "memory", "vault");
  const staleSkillDir = path.join(geminiDir, "skills_pool", "stale-skill");
  const activeSkillDir = path.join(geminiDir, "skills_pool", "active-skill");
  const hermesMemDir = path.join(hermesDir, "memories");

  for (const dir of [claudeDir, vaultDir, staleSkillDir, activeSkillDir, hermesMemDir, routerDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(
    path.join(staleSkillDir, "SKILL.md"),
    "# Stale Skill\nOld skill for curator archive test.\n",
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(activeSkillDir, "SKILL.md"),
    "# Active Skill\nCurrent skill.\n",
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(hermesMemDir, "MEMORY.md"),
    "Initial memory entry",
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(hermesMemDir, "USER.md"),
    "Initial user preference",
    { mode: 0o600 }
  );

  const agDb = new DatabaseSync(path.join(vaultDir, "antigravity.db"));
  agDb.exec(`
    CREATE TABLE graph_nodes (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      file_path TEXT
    );
    CREATE TABLE graph_edges (
      source_id TEXT,
      target_id TEXT,
      relation_type TEXT,
      weight REAL DEFAULT 1.0,
      PRIMARY KEY (source_id, target_id, relation_type)
    );
    CREATE TABLE observations (id INTEGER PRIMARY KEY, project_id INTEGER, kind TEXT, title TEXT, narrative TEXT, facts TEXT, created_at TEXT);
    CREATE VIRTUAL TABLE observations_fts USING fts5(observation_id UNINDEXED, title, narrative);
    CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, project_id INTEGER, request TEXT, investigated TEXT, learned TEXT, completed TEXT, next_steps TEXT, created_at TEXT);
  `);

  const insNode = agDb.prepare("INSERT INTO graph_nodes (id, type, name, file_path) VALUES (?, ?, ?, ?)");
  insNode.run("node:hub", "module", "KnowledgeHub", "src/lib/knowledge/knowledgeBroker.js");
  for (let i = 1; i <= 65; i++) {
    insNode.run(`node:n${i}`, i % 2 === 0 ? "skill" : "rule", `GraphItem_${i}`, `docs/item_${i}.md`);
  }
  const insEdge = agDb.prepare("INSERT INTO graph_edges (source_id, target_id, relation_type, weight) VALUES (?, ?, ?, ?)");
  for (let i = 1; i <= 65; i++) {
    insEdge.run("node:hub", `node:n${i}`, "depends_on", 100 - i);
  }
  agDb
    .prepare("INSERT INTO session_summaries (id, project_id, request, investigated, learned, completed, next_steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(1, 1, "Graph explorer pagination", "Checked 50 edge cap", "Offset paging works", "Done", "Deploy", "2026-11-28T00:00:00Z");
  agDb.close();

  const compDb = new DatabaseSync(path.join(vaultDir, "compliance.db"));
  compDb.exec(`
    CREATE TABLE violations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scan_id TEXT NOT NULL,
      project TEXT,
      category TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warning',
      detail TEXT NOT NULL,
      matched_text TEXT,
      line_number INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE scans (
      id TEXT PRIMARY KEY,
      project TEXT,
      total_violations INTEGER NOT NULL DEFAULT 0,
      text_length INTEGER NOT NULL DEFAULT 0,
      categories TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
  `);
  compDb
    .prepare("INSERT INTO scans (id, project, total_violations, text_length, categories, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("scan-1", "9router-hub", 1, 1200, '{"secret":1}', 1700000000);
  compDb
    .prepare("INSERT INTO violations (scan_id, project, category, severity, detail, matched_text, line_number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run("scan-1", "9router-hub", "secret", "high", "Found token sk-secretComplianceToken12345", "sk-secretComplianceToken12345", 42, 1700000001);
  compDb.close();

  const tqDb = new DatabaseSync(path.join(vaultDir, "turn_queue.db"));
  tqDb.exec(`
    CREATE TABLE resource_leases (
      resource_id TEXT PRIMARY KEY,
      holder_agent_id TEXT NOT NULL,
      priority_tier INTEGER NOT NULL,
      fencing_token INTEGER NOT NULL,
      acquired_at REAL NOT NULL,
      expires_at REAL NOT NULL
    );
    CREATE TABLE wait_for_edges (
      waiter_agent_id TEXT NOT NULL,
      target_resource_id TEXT NOT NULL,
      requested_at REAL NOT NULL,
      PRIMARY KEY (waiter_agent_id, target_resource_id)
    );
    CREATE TABLE durable_batch_receipts (
      idempotency_key TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at REAL NOT NULL
    );
  `);
  tqDb
    .prepare("INSERT INTO resource_leases (resource_id, holder_agent_id, priority_tier, fencing_token, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("lease:db-vault", "agent-p2-3", 1, 7, 1700000100, 1700000400);
  tqDb.close();

  const hermesDb = new DatabaseSync(path.join(hermesDir, "state.db"));
  hermesDb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL);
    CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id');
    INSERT INTO sessions (id, title) VALUES ('hs-1', 'Curator rollback session');
    INSERT INTO messages (id, session_id, role, content, tool_name, timestamp) VALUES (1, 'hs-1', 'assistant', 'Verified graph explorer pagination and curator ledger rollback', '', 1700000200);
    INSERT INTO messages_fts (rowid, content) VALUES (1, 'Verified graph explorer pagination and curator ledger rollback');
  `);
  hermesDb.close();

  invalidateKnowledgeCache();
}

beforeAll(async () => {
  strongHashValue = await bcrypt.hash(STRONG_FIXTURE_INPUT, 10);
  validSessionCookie = await createDashboardAuthToken({ authenticated: true });
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    stopBackgroundTokenRefresh();
  } catch {}
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  fs.rmSync(tempControlHome, { recursive: true, force: true });
  fs.rmSync(tempOutsideDir, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env.DATA_DIR = tempDataDir;
  process.env.NATIVE_CONTROL_HOME = tempControlHome;
  process.env.NATIVE_PERMISSIONS_HOME = tempControlHome;
  process.env.NATIVE_HOOKS_HOME = tempControlHome;
  process.env.AG_ROOT = path.join(tempControlHome, ".gemini");
  process.env.CLAUDE_CONFIG_DIR = path.join(tempControlHome, ".claude");
  process.env.HERMES_HOME = path.join(tempControlHome, ".hermes");
  process.env.NATIVE_CONTROL_STATE_PATH = tempControlStatePath;
  process.env.NATIVE_CONTROL_SKIP_PROBES = "1";
  process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";
  process.env.NATIVE_CONTROL_ADMIN_ORIGIN = ADMIN_ORIGIN;
  delete process.env.COMPLIANCE_DB_PATH;
  delete process.env.TURN_QUEUE_DB_PATH;
  delete process.env.HERMES_STATE_DB_PATH;
  delete process.env.NATIVE_KNOWLEDGE_ADMIN_ORIGIN;
  delete process.env.ADMIN_ORIGIN;
  process.env.PORT = "20128";

  writeFixtures();

  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    tunnelDashboardAccess: false,
  });
});

describe("native-knowledge P2-3 hub endpoints", () => {
  it("1. harnessPaths resolves complianceDbPath, turnQueueDbPath, hermesStateDbPath and honors env overrides", () => {
    const defaults = resolveHarnessPaths(process.env);
    assert.equal(defaults.complianceDbPath, path.join(tempControlHome, ".gemini", "memory", "vault", "compliance.db"));
    assert.equal(defaults.turnQueueDbPath, path.join(tempControlHome, ".gemini", "memory", "vault", "turn_queue.db"));
    assert.equal(defaults.hermesStateDbPath, path.join(tempControlHome, ".hermes", "state.db"));

    const overridden = resolveHarnessPaths({
      ...process.env,
      COMPLIANCE_DB_PATH: "/tmp/custom-compliance.db",
      TURN_QUEUE_DB_PATH: "/tmp/custom-turn-queue.db",
      HERMES_STATE_DB_PATH: "/tmp/custom-hermes-state.db",
    });
    assert.equal(overridden.complianceDbPath, "/tmp/custom-compliance.db");
    assert.equal(overridden.turnQueueDbPath, "/tmp/custom-turn-queue.db");
    assert.equal(overridden.hermesStateDbPath, "/tmp/custom-hermes-state.db");
  });

  it("2. GET tab=graph caps edges at 50 per page, supports offset paging, nodeId, q, and handles missing DB", async () => {
    const page1Res = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=graph&nodeId=node:hub&limit=200&offset=0", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(page1Res.status, 200);
    const page1 = await page1Res.json();
    assert.equal(page1.tab, "graph");
    assert.equal(page1.limit, 50);
    assert.equal(page1.totalEdges, 65);
    assert.equal(page1.edges.length, 50);
    assert.equal(page1.focusNode?.id, "node:hub");

    const page2Res = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=graph&nodeId=node:hub&limit=50&offset=50", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(page2Res.status, 200);
    const page2 = await page2Res.json();
    assert.equal(page2.edges.length, 15);
    const p1Targets = new Set(page1.edges.map((e) => e.targetId));
    assert.equal(page2.edges.some((e) => p1Targets.has(e.targetId)), false);

    const searchRes = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=graph&q=GraphItem_10", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.equal(searchBody.nodes.some((n) => n.id === "node:n10"), true);
    assert.equal(searchBody.edges.some((e) => e.targetId === "node:n10"), true);

    fs.rmSync(path.join(tempControlHome, ".gemini", "memory", "vault", "antigravity.db"), { force: true });
    const missingRes = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=graph&q=anything", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(missingRes.status, 200);
    const missingBody = await missingRes.json();
    assert.deepEqual(missingBody.nodes, []);
    assert.deepEqual(missingBody.edges, []);
  });

  it("3. GET tab=db-health returns redacted compliance & turn_queue summaries and handles missing DBs", async () => {
    const res = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=db-health", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.tab, "db-health");
    assert.equal(body.compliance.exists, true);
    assert.equal(body.compliance.violationsCount, 1);
    assert.equal(body.compliance.scansCount, 1);
    assert.equal(body.compliance.violations[0].detail.includes("sk-secretComplianceToken12345"), false);
    assert.equal(body.compliance.violations[0].detail.includes("[REDACTED]"), true);
    assert.equal(body.turnQueue.exists, true);
    assert.equal(body.turnQueue.leasesCount, 1);
    assert.equal(body.turnQueue.resourceLeases[0].resourceId, "lease:db-vault");

    fs.rmSync(path.join(tempControlHome, ".gemini", "memory", "vault", "compliance.db"), { force: true });
    fs.rmSync(path.join(tempControlHome, ".gemini", "memory", "vault", "turn_queue.db"), { force: true });

    const missingRes = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=db-health", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(missingRes.status, 200);
    const missingBody = await missingRes.json();
    assert.equal(missingBody.compliance.exists, false);
    assert.equal(missingBody.compliance.violationsCount, 0);
    assert.equal(missingBody.turnQueue.exists, false);
    assert.equal(missingBody.turnQueue.leasesCount, 0);
  });

  it("4. GET tab=sessions and tab=curator return cross-harness search hits and curator lifecycle/ledger/pending", async () => {
    const sessRes = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=sessions&q=pagination", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(sessRes.status, 200);
    const sessBody = await sessRes.json();
    assert.equal(sessBody.tab, "sessions");
    assert.equal(sessBody.total >= 1, true);
    assert.equal(sessBody.hits.some((h) => h.harness === "hermes" || h.harness === "antigravity"), true);

    const curRes = await knowledgeRoute.GET(
      makeTrustedHttpsRequest("/api/native-knowledge?tab=curator", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(curRes.status, 200);
    const curBody = await curRes.json();
    assert.equal(curBody.tab, "curator");
    assert.equal(curBody.counts.total >= 2, true);
    assert.equal(Array.isArray(curBody.ledger), true);
    assert.equal(curBody.pendingMemory.count, 0);
    assert.equal(curBody.boundedMemory.files.memory.exists, true);
  });

  it("5. POST curator.* and memory.* enforce auth/validation and execute archive, rollback, approve, propose, listPending", async () => {
    const unauth = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, "content-type": "application/json" },
        body: { action: "memory.listPending" },
      })
    );
    assert.equal(unauth.status, 401);

    const badPayload = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "curator.approve", assetId: "active-skill", extra: true },
      })
    );
    assert.equal(badPayload.status, 400);

    const approveRes = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "curator.approve", assetId: "active-skill" },
      })
    );
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    assert.equal(approveBody.result.ok, true);
    assert.equal(approveBody.result.assetId, "active-skill");

    const staleSkillDir = path.join(tempControlHome, ".gemini", "skills_pool", "stale-skill");
    const outsideAttempt = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "curator.archive", assetId: "outside", srcPath: tempOutsideDir },
      })
    );
    assert.equal(outsideAttempt.status, 403);

    const archiveRes = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "curator.archive", assetId: "stale-skill", srcPath: staleSkillDir, reason: "unused 35d" },
      })
    );
    assert.equal(archiveRes.status, 200);
    const archiveBody = await archiveRes.json();
    assert.equal(archiveBody.result.ok, true);
    assert.equal(fs.existsSync(staleSkillDir), false);
    const opId = archiveBody.result.opId;

    const rollbackRes = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "curator.rollback", opId },
      })
    );
    assert.equal(rollbackRes.status, 200);
    const rollbackBody = await rollbackRes.json();
    assert.equal(rollbackBody.result.ok, true);
    assert.equal(fs.existsSync(staleSkillDir), true);

    const proposeRes = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "memory.propose", target: "MEMORY.md", operation: "add", content: "Use offset paging for graph" },
      })
    );
    assert.equal(proposeRes.status, 200);
    const proposeBody = await proposeRes.json();
    assert.equal(proposeBody.result.ok, true);
    assert.equal(proposeBody.pending.count, 1);

    const listPendingRes = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "memory.listPending" },
      })
    );
    assert.equal(listPendingRes.status, 200);
    const listPendingBody = await listPendingRes.json();
    assert.equal(listPendingBody.result.count, 1);

    const overCapRes = await knowledgeRoute.POST(
      makeTrustedHttpsRequest("/api/native-knowledge", {
        method: "POST",
        headers: { origin: ADMIN_ORIGIN, cookie: `auth_token=${validSessionCookie}`, "content-type": "application/json" },
        body: { action: "memory.propose", target: "USER.md", operation: "add", content: "x".repeat(2000) },
      })
    );
    assert.equal(overCapRes.status, 422);
  });
});
