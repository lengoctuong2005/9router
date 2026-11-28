import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";

const testApi = process.env.VITEST ? await import("vitest") : await import("node:test");

const describe = testApi.describe;
const it = testApi.it ?? testApi.test;
const beforeAll = testApi.beforeAll ?? testApi.before;
const afterAll = testApi.afterAll ?? testApi.after;
const beforeEach = testApi.beforeEach;

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-kvt-db-"));
const tempControlHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-kvt-home-"));
const tempControlStatePath = path.join(tempControlHome, ".9router", "control-state.json");

process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_CONTROL_HOME = tempControlHome;
process.env.NATIVE_PERMISSIONS_HOME = tempControlHome;
process.env.NATIVE_HOOKS_HOME = tempControlHome;
process.env.AG_ROOT = path.join(tempControlHome, ".gemini");
process.env.CLAUDE_CONFIG_DIR = path.join(tempControlHome, ".claude");
process.env.NATIVE_CONTROL_STATE_PATH = tempControlStatePath;
process.env.NATIVE_CONTROL_SKIP_PROBES = "1";
process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";

if (!process.env.VITEST) {
  const srcRootUrl = `${pathToFileURL(path.resolve(import.meta.dirname, "../../src")).href}/`;
  const openSseRootUrl = `${pathToFileURL(path.resolve(import.meta.dirname, "../../open-sse")).href}/`;
  const loaderCode = `
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const rootUrl = ${JSON.stringify(srcRootUrl)};
const openSseRootUrl = ${JSON.stringify(openSseRootUrl)};
function resolveCandidate(baseUrl) {
  for (const suffix of ["", ".js", "/index.js"]) {
    const candidate = new URL(baseUrl.href + suffix);
    try {
      if (fs.statSync(fileURLToPath(candidate)).isFile()) return candidate.href;
    } catch {}
  }
  return null;
}
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") {
    return nextResolve("next/dist/server/web/exports/index.js", context);
  }
  if (specifier === "next/headers") {
    return nextResolve("next/headers.js", context);
  }
  if (specifier.startsWith("open-sse/")) {
    const hit = resolveCandidate(new URL(specifier.slice(9), openSseRootUrl));
    if (hit) return { url: hit, shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    const hit = resolveCandidate(new URL(specifier.slice(2), rootUrl));
    if (hit) return { url: hit, shortCircuit: true };
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL) {
    const hit = resolveCandidate(new URL(specifier, context.parentURL));
    if (hit) return { url: hit, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
  register(`data:text/javascript,${encodeURIComponent(loaderCode)}`);
}

const require = createRequire(import.meta.url);
require("../../custom-server.js");
const { DatabaseSync } = require("node:sqlite");

const {
  createCombo,
  createProviderConnection,
  updateSettings,
} = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("../../src/lib/auth/dashboardSession.js");
const knowledgeBroker = await import("../../src/lib/knowledge/knowledgeBroker.js");
const {
  getFullTopologyGraph,
  getKnowledgeOverview,
  listKnowledgeItems,
  readAssetContent,
  routePromptContext,
  toggleAssetPin,
} = knowledgeBroker;
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;

let strongHashValue;
let validSessionCookie;

function writeFixtures() {
  for (const sub of [".claude", ".gemini", ".hermes", ".9router", ".config"]) {
    fs.rmSync(path.join(tempControlHome, sub), { recursive: true, force: true });
  }

  const geminiDir = path.join(tempControlHome, ".gemini");
  const claudeDir = path.join(tempControlHome, ".claude");
  const routerDir = path.join(tempControlHome, ".9router");
  const skillsPool = path.join(geminiDir, "skills_pool");
  const geminiRulesDir = path.join(geminiDir, "rules");
  const flawRulesDir = path.join(geminiRulesDir, "flaws");
  const claudeRulesDir = path.join(claudeDir, "rules");
  const claudeAgentsActive = path.join(claudeDir, "agents_active");
  const vaultDir = path.join(geminiDir, "memory", "vault");

  for (const dir of [
    skillsPool,
    geminiRulesDir,
    flawRulesDir,
    claudeRulesDir,
    claudeAgentsActive,
    vaultDir,
    path.join(geminiDir, "agents"),
    path.join(geminiDir, "config"),
    path.join(geminiDir, "antigravity"),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(routerDir, { recursive: true, mode: 0o700 });

  const skillFixtures = {
    "skill-pipe": "---\nname: skill-pipe\ndescription: |\n  First pipe line.\n  Second pipe line.\n---\n# Skill Pipe\nBody.\n",
    "skill-fold-strip": "---\nname: skill-fold-strip\ndescription: >-\n  Folded strip summary\n  continues here.\n---\n# Fold Strip\n",
    "skill-fold": "---\nname: skill-fold\ndescription: >\n  Folded summary line.\n---\n# Fold\n",
    "skill-pipe-strip": "---\nname: skill-pipe-strip\ndescription: |-\n  Pipe strip summary for kicad pcb schematic.\n---\n# Pipe Strip\n",
    "skill-quoted": "---\nname: skill-quoted\ndescription: \"Quoted single line description\"\n---\n# Quoted\n",
    "skill-no-fm": "# Plain Heading\nPlain body prose.\n",
  };
  for (const [slug, body] of Object.entries(skillFixtures)) {
    const dir = path.join(skillsPool, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), body, { mode: 0o600 });
  }

  fs.writeFileSync(
    path.join(flawRulesDir, "D999_test.md"),
    "# D999 Test Flaw\nNever skip validation.\n",
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(claudeRulesDir, "shared.md"),
    "# Shared Rule\nCLAUDE_SHARED_CONTENT\n",
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(geminiRulesDir, "shared.md"),
    "# Shared Rule\nGEMINI_SHARED_CONTENT\n",
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(claudeAgentsActive, "custom-agent.md"),
    "---\nname: custom-agent\n---\nRegular file agent body.\n",
    { mode: 0o600 }
  );

  const agDb = new DatabaseSync(path.join(vaultDir, "antigravity.db"));
  agDb.exec(`
    CREATE TABLE observations (id INTEGER PRIMARY KEY, project_id INTEGER, kind TEXT, title TEXT, narrative TEXT, facts TEXT, created_at TEXT);
    CREATE VIRTUAL TABLE observations_fts USING fts5(observation_id UNINDEXED, title, narrative);
    CREATE TABLE knowledge_base (id INTEGER PRIMARY KEY, name TEXT, type TEXT, description TEXT, content TEXT, created_at TEXT);
    CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, project_id INTEGER, request TEXT, learned TEXT, completed TEXT, next_steps TEXT, created_at TEXT);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT, root_path TEXT, updated_at TEXT);
    CREATE TABLE memory_relations (id INTEGER PRIMARY KEY, source_id INTEGER, target_id INTEGER, relation_type TEXT);
    CREATE TABLE preferences (id INTEGER PRIMARY KEY, scope TEXT, category TEXT, key TEXT, value TEXT, source TEXT);
    CREATE TABLE user_directives (id INTEGER PRIMARY KEY, scope TEXT, category TEXT, polarity TEXT, directive_text TEXT, mention_count INTEGER);
  `);
  agDb.prepare(`INSERT INTO projects (id, name, root_path, updated_at) VALUES (1, '9router-test', '/tmp/proj', '2026-11-27')`).run();
  agDb.close();

  const phDb = new DatabaseSync(path.join(vaultDir, "prompt_hub.db"));
  phDb.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, act TEXT, category TEXT, type TEXT, tags TEXT, word_count INTEGER, prompt TEXT);
    CREATE VIRTUAL TABLE prompts_fts USING fts5(id UNINDEXED, act, prompt);
  `);
  const insP = phDb.prepare(`INSERT INTO prompts (id, act, category, type, tags, word_count, prompt) VALUES (?, ?, 'dev', 'system', 'test', 5, ?)`);
  const insPFts = phDb.prepare(`INSERT INTO prompts_fts (id, act, prompt) VALUES (?, ?, ?)`);
  for (let i = 1; i <= 215; i++) {
    const act = `Prompt-${String(i).padStart(3, "0")}`;
    const text = `Prompt body number ${i}`;
    insP.run(i, act, text);
    insPFts.run(i, act, text);
  }
  phDb.close();

  const flawsDb = new DatabaseSync(path.join(vaultDir, "ai_flaws.db"));
  flawsDb.exec(`
    CREATE TABLE facets (id INTEGER PRIMARY KEY, code TEXT, domain_title TEXT, problem TEXT, mitigation TEXT);
    CREATE VIRTUAL TABLE facets_fts USING fts5(id UNINDEXED, code, domain_title, problem, mitigation);
    CREATE TABLE deep_cases (case_num INTEGER PRIMARY KEY, title TEXT, content TEXT);
  `);
  flawsDb.prepare(`INSERT INTO facets (id, code, domain_title, problem, mitigation) VALUES (1, 'F001', 'Hallucination', 'Fabricates APIs', 'Verify with tools')`).run();
  flawsDb.prepare(`INSERT INTO facets_fts (id, code, domain_title, problem, mitigation) VALUES (1, 'F001', 'Hallucination', 'Fabricates APIs', 'Verify with tools')`).run();
  flawsDb.close();
}

function makeTrustedHttpsRequest(urlPath, { method = "GET", headers = {}, body, signal } = {}) {
  const reqHeaders = new Headers({
    host: "router.lan:20128",
    "x-9r-proto": "https",
    "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
    "x-9r-real-ip": "192.168.1.50",
    "x-9r-via-proxy": "1",
    ...headers,
  });
  const init = { method, headers: reqHeaders };
  if (signal) init.signal = signal;
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request(`https://0.0.0.0:20128${urlPath}`, init);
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
});

beforeEach(async () => {
  process.env.DATA_DIR = tempDataDir;
  process.env.NATIVE_CONTROL_HOME = tempControlHome;
  process.env.NATIVE_PERMISSIONS_HOME = tempControlHome;
  process.env.NATIVE_HOOKS_HOME = tempControlHome;
  process.env.AG_ROOT = path.join(tempControlHome, ".gemini");
  process.env.CLAUDE_CONFIG_DIR = path.join(tempControlHome, ".claude");
  process.env.NATIVE_CONTROL_STATE_PATH = tempControlStatePath;
  process.env.NATIVE_CONTROL_SKIP_PROBES = "1";
  process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";
  process.env.NATIVE_CONTROL_ADMIN_ORIGIN = ADMIN_ORIGIN;
  process.env.PORT = "20128";

  writeFixtures();

  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    tunnelDashboardAccess: false,
    rtkEnabled: true,
    ponytailEnabled: false,
    cavemanEnabled: false,
    antigravityFilterBypassEnabled: true,
  });
});

describe("knowledge vault & topology regressions", () => {
  it("1. strips YAML block-scalar markers from skill frontmatter and routePromptContext", () => {
    const res = listKnowledgeItems({ tab: "skills", limit: 50, env: process.env });
    assert.equal(res.items.length >= 6, true);
    const yamlMarkerRe = /^(?:\|-?|>-?|\|\+)$/;

    for (const item of res.items) {
      assert.equal(yamlMarkerRe.test(String(item.title || "").trim()), false);
      assert.equal(yamlMarkerRe.test(String(item.subtitle || "").trim()), false);
    }

    const pipeItem = res.items.find((s) => s.name === "skill-pipe");
    assert.equal(Boolean(pipeItem), true);
    assert.equal(pipeItem.subtitle.includes("First pipe line."), true);
    assert.equal(pipeItem.subtitle.includes("Second pipe line."), true);

    const foldStrip = res.items.find((s) => s.name === "skill-fold-strip");
    assert.equal(foldStrip.subtitle.includes("Folded strip summary"), true);

    const quoted = res.items.find((s) => s.name === "skill-quoted");
    assert.equal(quoted.subtitle.includes("Quoted single line description"), true);

    const routed = routePromptContext({
      sessionId: `s-yaml-${crypto.randomUUID()}`,
      prompt: "design kicad pcb schematic with pipe strip",
      env: process.env,
    });
    assert.equal(routed.skipped, false);
    assert.equal(routed.injected.includes("|-"), false);
    assert.equal(routed.injected.includes(">-"), false);
  });

  it("2. paginates prompts past 200 rows and inspects memory proj:<id>", () => {
    const page5 = listKnowledgeItems({ tab: "prompts", limit: 50, offset: 200, env: process.env });
    assert.equal(page5.total, 215);
    assert.equal(page5.filtered, 215);
    assert.equal(page5.items.length, 15);

    const projAsset = readAssetContent("memory", "proj:1", process.env);
    assert.equal(projAsset.id, "proj:1");
    assert.equal(projAsset.content.includes("9router-test"), true);
  });

  it("3. includes flaw rule files in AI Flaws overview, list, and readAssetContent", () => {
    const overview = getKnowledgeOverview(process.env);
    const list = listKnowledgeItems({ tab: "flaws", limit: 50, env: process.env });
    assert.equal(overview.flaws.total, 2);
    assert.equal(list.total, 2);

    const flawDoc = readAssetContent("flaw", "flaws/D999_test.md", process.env);
    assert.equal(flawDoc.content.includes("D999 Test Flaw"), true);
  });

  it("4. unpins and re-pins regular-file agents cleanly", () => {
    const activePath = path.join(tempControlHome, ".claude", "agents_active", "custom-agent.md");
    assert.equal(fs.existsSync(activePath), true);

    toggleAssetPin("agent", "custom-agent", false, process.env);
    assert.equal(fs.existsSync(activePath), false);

    const pooledList = listKnowledgeItems({ tab: "agents", limit: 50, env: process.env });
    const parked = pooledList.items.find((a) => a.name === "custom-agent");
    assert.equal(Boolean(parked), true);
    assert.equal(parked.status, "pooled");

    toggleAssetPin("agent", "custom-agent", true, process.env);
    assert.equal(fs.existsSync(activePath), true);
  });

  it("5. resolves rule IDs by exact match priority across harnesses", () => {
    const geminiRule = readAssetContent("rule", "gemini/shared.md", process.env);
    assert.equal(geminiRule.content.includes("GEMINI_SHARED_CONTENT"), true);
    assert.equal(geminiRule.content.includes("CLAUDE_SHARED_CONTENT"), false);
  });

  it("6. builds full topology graph without 12-provider cap and redacts emitMeshSignal", async () => {
    for (let i = 1; i <= 14; i++) {
      await createProviderConnection({
        provider: `prov-${String(i).padStart(2, "0")}`,
        authType: "apikey",
        name: `key-${i}`,
        apiKey: `sk-provider-secret-${i}-12345678`,
        isActive: true,
      });
    }
    await createCombo({
      name: "combo-alpha",
      models: [{ model: "prov-01/model-a" }, { model: "prov-02/model-b" }],
    });
    await createCombo({
      name: "combo-beta",
      models: ["prov-03/model-c"],
    });

    const graph = await getFullTopologyGraph(process.env);
    const providerNodes = graph.nodes.filter((n) => n.kind === "provider");
    assert.equal(providerNodes.length, 14);
    assert.equal(graph.summary.totalProviders, 14);

    const comboProvEdges = graph.edges.filter(
      (e) => e.source.startsWith("combo:") && e.target.startsWith("prov:")
    );
    assert.equal(comboProvEdges.length >= 2, true);

    assert.equal(graph.nodes.some((n) => n.id === "gov:permissions"), true);
    assert.equal(graph.nodes.some((n) => n.id === "gov:tokensaver"), true);

    for (const node of graph.nodes) {
      if (node.href) {
        assert.equal(node.href.includes("/dashboard/control"), false);
        assert.equal(node.href.includes("/dashboard/knowledge"), false);
      }
    }

    const { emitMeshSignal, guideTelemetryEmitter } = knowledgeBroker;
    assert.equal(typeof emitMeshSignal, "function");
    assert.equal(Boolean(guideTelemetryEmitter), true);

    let captured = null;
    const onSignal = (ev) => {
      captured = ev;
    };
    guideTelemetryEmitter.on("signal", onSignal);
    try {
      emitMeshSignal({ type: "test", detail: "leaked sk-secretToken1234567890" });
      assert.equal(Boolean(captured), true);
      const serialized = JSON.stringify(captured);
      assert.equal(serialized.includes("sk-secretToken1234567890"), false);
      assert.equal(serialized.includes("[REDACTED]"), true);
    } finally {
      guideTelemetryEmitter.off("signal", onSignal);
    }
  });

  it("7. enforces auth on /api/native-topology/stream and streams snapshot SSE", async () => {
    const streamRoute = await import("../../src/app/api/native-topology/stream/route.js");
    const unauth = await streamRoute.GET(makeTrustedHttpsRequest("/api/native-topology/stream"));
    assert.equal(unauth.status, 401);

    const ac = new AbortController();
    const res = await streamRoute.GET(
      makeTrustedHttpsRequest("/api/native-topology/stream", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
        signal: ac.signal,
      })
    );
    assert.equal(res.status, 200);

    const reader = res.body.getReader();
    const { value } = await reader.read();
    const chunkText = new TextDecoder().decode(value);
    assert.equal(chunkText.includes("event: snapshot"), true);

    ac.abort();
    await reader.cancel().catch(() => {});
  });

  it("8. preserves emitMeshSignal kind over payload kind, keeps harness:hermes active, and leaks zero SSE listeners on abort", async () => {
    const { emitMeshSignal, guideTelemetryEmitter } = knowledgeBroker;
    const { statsEmitter } = await import("../../src/lib/usageDb.js");

    const sig = emitMeshSignal("vault-mutate", { kind: "skill", id: "foo" });
    assert.equal(sig.kind, "vault-mutate");
    assert.equal(sig.entityKind, "skill");

    const graph = await getFullTopologyGraph(process.env);
    const hermesNode = graph.nodes.find((n) => n.id === "harness:hermes");
    assert.equal(Boolean(hermesNode), true);
    assert.equal(hermesNode.status, "active");
    assert.equal(typeof hermesNode.metrics?.approvalsMode, "string");
    assert.equal(hermesNode.subtitle.includes(hermesNode.metrics.approvalsMode), true);

    const beforeStatsUpdate = statsEmitter.listenerCount("update");
    const beforeStatsPending = statsEmitter.listenerCount("pending");
    const beforeGuideSignal = guideTelemetryEmitter.listenerCount("signal");

    const streamRoute = await import("../../src/app/api/native-topology/stream/route.js");
    const ac = new AbortController();
    ac.abort();
    const res = await streamRoute.GET(
      makeTrustedHttpsRequest("/api/native-topology/stream", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
        signal: ac.signal,
      })
    );
    assert.equal(res.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await res.body.cancel().catch(() => {});

    assert.equal(statsEmitter.listenerCount("update"), beforeStatsUpdate);
    assert.equal(statsEmitter.listenerCount("pending"), beforeStatsPending);
    assert.equal(guideTelemetryEmitter.listenerCount("signal"), beforeGuideSignal);
  });
});
