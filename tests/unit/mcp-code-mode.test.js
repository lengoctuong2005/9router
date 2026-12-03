import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testApi = process.env.VITEST ? await import("vitest") : await import("node:test");
const describe = testApi.describe;
const it = testApi.it ?? testApi.test;
const afterAll = testApi.afterAll ?? testApi.after;
const beforeEach = testApi.beforeEach;

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-code-mode-db-"));
const tempControlHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-code-mode-home-"));
const tempControlStatePath = path.join(tempControlHome, ".9router", "control-state.json");

process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_CONTROL_HOME = tempControlHome;
process.env.NATIVE_PERMISSIONS_HOME = tempControlHome;
process.env.NATIVE_HOOKS_HOME = tempControlHome;
process.env.NATIVE_CONTROL_STATE_PATH = tempControlStatePath;
process.env.NATIVE_CONTROL_SKIP_PROBES = "1";
process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";

const {
  CODE_MODE_META_TOOLS,
  SMART_MODES,
  buildMcpFilterResult,
  getControlState,
  setAutoConfig,
} = await import("../../src/lib/control/controlRegistry.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

function makeSampleTools(count = 12) {
  const tools = [];
  for (let i = 0; i < count; i += 1) {
    tools.push({
      id: `git:tool_${i}`,
      enabled: true,
      server: "git",
      raw: {
        name: `git_tool_${i}`,
        description: `Execute git operation number ${i}\nwith detailed multi-line instructions that exceed one hundred and twenty characters in total length for testing truncation.`,
        inputSchema: {
          type: "object",
          properties: {
            repoPath: { type: "string", description: "Absolute repository path on disk" },
            branch: { type: "string", description: "Target branch reference" },
            dryRun: { type: "boolean", description: "Preview without mutating working tree" },
          },
          required: ["repoPath"],
        },
        annotations: { readOnlyHint: true },
      },
    });
  }
  tools.push({
    id: "git:commit",
    enabled: true,
    server: "git",
    raw: {
      name: "git_commit",
      description: "Create a commit",
      inputSchema: { type: "object", properties: { message: { type: "string" } } },
      annotations: { readOnlyHint: false },
    },
  });
  tools.push({
    id: "memory:search",
    enabled: true,
    server: "memory",
    raw: {
      name: "memory_search",
      description: "Search memory graph",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
    },
  });
  tools.push({
    id: "github:create_issue",
    enabled: true,
    server: "github",
    raw: {
      name: "github_create_issue",
      description: "Create GitHub issue",
      inputSchema: { type: "object", properties: { title: { type: "string" } } },
    },
  });
  return tools;
}

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  try {
    stopBackgroundTokenRefresh();
  } catch {}
  fs.rmSync(tempDataDir, { recursive: true, force: true });
  fs.rmSync(tempControlHome, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(tempControlStatePath, { force: true });
  process.env.NATIVE_CONTROL_HOME = tempControlHome;
  process.env.NATIVE_CONTROL_STATE_PATH = tempControlStatePath;
});

describe("buildMcpFilterResult code-mode", () => {
  it("keeps hub-filter strategy by default when ultraLeanMcp is false", async () => {
    const codeMode = SMART_MODES.find((m) => m.id === "code");
    const state = await getControlState();
    assert.equal(state.auto.ultraLeanMcp, false);
    assert.deepEqual(state.auto.codeModeHarnesses, ["opencode"]);

    const res = buildMcpFilterResult(codeMode, {
      harness: "opencode",
      tools: makeSampleTools(),
    });
    assert.equal(res.strategy, "hub-filter");
    assert.equal(res.tools, undefined);
    assert.equal(res.index, undefined);
  });

  it("keeps hub-filter strategy when ultraLeanMcp is true but harness is not in codeModeHarnesses", () => {
    const codeMode = SMART_MODES.find((m) => m.id === "code");
    const tools = makeSampleTools();

    const claudeRes = buildMcpFilterResult(codeMode, {
      state: { ultraLeanMcp: true },
      harness: "claude",
      tools,
    });
    assert.equal(claudeRes.strategy, "hub-filter");
    assert.equal(claudeRes.tools, undefined);

    const noHarnessRes = buildMcpFilterResult(codeMode, {
      state: { ultraLeanMcp: true },
      tools,
    });
    assert.equal(noHarnessRes.strategy, "hub-filter");
  });

  it("returns code-mode meta tools, <=120-char single-line compact index, and schema token savings for opencode", () => {
    const ecoMode = SMART_MODES.find((m) => m.id === "eco");
    const tools = makeSampleTools(15);

    const res = buildMcpFilterResult(ecoMode, {
      state: { ultraLeanMcp: true },
      harness: "OpenCode",
      tools,
    });

    assert.equal(res.synced, true);
    assert.equal(res.strategy, "code-mode");
    assert.equal(res.harness, "opencode");
    assert.equal(res.readOnlyFiltered, true);

    assert.equal(Array.isArray(res.tools), true);
    assert.equal(res.tools.length, 2);
    assert.deepEqual(
      res.tools.map((t) => t.name),
      ["mcp_discover", "mcp_execute"]
    );
    assert.deepEqual(Object.keys(res.tools[0].inputSchema.properties), ["query", "limit"]);
    assert.deepEqual(Object.keys(res.tools[1].inputSchema.properties), ["server", "tool", "arguments"]);
    assert.deepEqual(res.tools, CODE_MODE_META_TOOLS);

    assert.equal(res.index.some((entry) => entry.qualifiedName === "git:git_commit"), false);
    assert.equal(res.index.some((entry) => entry.qualifiedName === "github:github_create_issue"), false);
    assert.equal(res.index.some((entry) => entry.qualifiedName === "memory:memory_search"), false);
    assert.equal(res.index.length, 15);

    for (const entry of res.index) {
      assert.equal(typeof entry.qualifiedName, "string");
      assert.equal(entry.qualifiedName.length > 0, true);
      assert.equal(entry.summary.length <= 120, true);
      assert.equal(/[\r\n]/.test(entry.summary), false);
    }

    assert.equal(typeof res.estSchemaTokens, "number");
    assert.equal(res.estSchemaTokens > 0, true);
    assert.equal(res.estSchemaTokensBefore > res.estSchemaTokens, true);
    assert.equal(res.savedSchemaTokens, res.estSchemaTokensBefore - res.estSchemaTokens);
    assert.equal(res.savedSchemaTokens > 0, true);
  });

  it("supports custom codeModeHarnesses persisted via setAutoConfig", async () => {
    const updated = await setAutoConfig({
      autoSwitchEnabled: true,
      modeLocked: false,
      autoReapOnSwitch: true,
      ultraLeanMcp: true,
      codeModeHarnesses: ["opencode", "Claude"],
    });
    assert.deepEqual(updated.codeModeHarnesses, ["opencode", "claude"]);

    const codeMode = SMART_MODES.find((m) => m.id === "code");
    const res = buildMcpFilterResult(codeMode, {
      harness: "claude",
      tools: makeSampleTools(10),
    });
    assert.equal(res.strategy, "code-mode");
    assert.equal(res.harness, "claude");
    assert.equal(res.tools.length, 2);
  });
});
