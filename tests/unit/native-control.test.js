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

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-control-db-"));
const tempControlHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-control-home-"));
const tempControlStatePath = path.join(tempControlHome, ".9router", "control-state.json");

process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_CONTROL_HOME = tempControlHome;
process.env.NATIVE_PERMISSIONS_HOME = tempControlHome;
process.env.NATIVE_HOOKS_HOME = tempControlHome;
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

const { getSettings, updateSettings } = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("../../src/lib/auth/dashboardSession.js");
const { GET, POST } = await import("../../src/app/api/native-control/route.js");
const {
  SMART_MODES,
  applySmartMode,
  buildMcpFilterResult,
  detectSmartMode,
  getControlState,
  summarizeMcpCatalog,
} = await import("../../src/lib/control/controlRegistry.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;
const DIALECTIC_CONTENT = "# Dialectic Review\nVerify assumptions and edge cases.\n";
const DIALECTIC_BYTES = Buffer.byteLength(DIALECTIC_CONTENT, "utf8");

let strongHashValue;
let validSessionCookie;
let claudeSettingsPath;
let hermesConfigPath;

function writeControlFixtures() {
  fs.rmSync(path.join(tempControlHome, ".claude"), { recursive: true, force: true });
  fs.rmSync(path.join(tempControlHome, ".gemini"), { recursive: true, force: true });
  fs.rmSync(path.join(tempControlHome, ".hermes"), { recursive: true, force: true });
  fs.rmSync(path.join(tempControlHome, ".9router"), { recursive: true, force: true });

  const claudeDir = path.join(tempControlHome, ".claude");
  const claudeRulesDir = path.join(claudeDir, "rules");
  const geminiDir = path.join(tempControlHome, ".gemini");
  const geminiRulesDir = path.join(geminiDir, "rules");
  const geminiConfigRulesDir = path.join(geminiDir, "config", "rules");
  const hermesDir = path.join(tempControlHome, ".hermes");
  const routerDir = path.join(tempControlHome, ".9router");

  fs.mkdirSync(claudeRulesDir, { recursive: true });
  fs.mkdirSync(geminiRulesDir, { recursive: true });
  fs.mkdirSync(geminiConfigRulesDir, { recursive: true });
  fs.mkdirSync(hermesDir, { recursive: true });
  fs.mkdirSync(routerDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(routerDir, 0o700);

  for (const name of ["ponytail.md", "human-identity.md", "user-favorites.md", "intent-lock.md"]) {
    fs.writeFileSync(path.join(claudeRulesDir, name), `# ${name}\n`, { mode: 0o600 });
  }

  for (const name of ["00_CORE_OS.md", "MASTER_ROUTER.md", "PRECEDENCE.md", "user-favorites.md", "hardware-pcb.md"]) {
    fs.writeFileSync(path.join(geminiRulesDir, name), `# ${name}\n`, { mode: 0o600 });
  }

  const dialecticTargetPath = path.join(geminiConfigRulesDir, "dialectic-review.md");
  fs.writeFileSync(dialecticTargetPath, DIALECTIC_CONTENT, { mode: 0o600 });
  fs.symlinkSync("../config/rules/dialectic-review.md", path.join(geminiRulesDir, "dialectic-review.md"));

  claudeSettingsPath = path.join(claudeDir, "settings.json");
  fs.writeFileSync(
    claudeSettingsPath,
    `${JSON.stringify({
      permissions: {
        defaultMode: "default",
        allow: ["Read", "Edit"],
        deny: [],
      },
    }, null, 2)}\n`,
    { mode: 0o600 }
  );
  fs.chmodSync(claudeSettingsPath, 0o600);

  hermesConfigPath = path.join(hermesDir, "config.yaml");
  fs.writeFileSync(
    hermesConfigPath,
    [
      "model: gpt-5",
      "approvals:",
      "  mode: manual",
      "tool_loop_guardrails:",
      "  hard_stop_enabled: false",
      "security:",
      "  redact_secrets: true",
      "  protected_instruction_files: true",
      "",
    ].join("\n"),
    { mode: 0o600 }
  );
  fs.chmodSync(hermesConfigPath, 0o600);
}

function makeTrustedHttpsRequest(urlPath = "/api/native-control", { method = "GET", headers = {}, body } = {}) {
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

function postControl(body, extraHeaders = {}) {
  return POST(
    makeTrustedHttpsRequest("/api/native-control", {
      method: "POST",
      headers: {
        origin: ADMIN_ORIGIN,
        cookie: `auth_token=${validSessionCookie}`,
        "content-type": "application/json",
        ...extraHeaders,
      },
      body,
    })
  );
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
  process.env.NATIVE_CONTROL_HOME = tempControlHome;
  process.env.NATIVE_PERMISSIONS_HOME = tempControlHome;
  process.env.NATIVE_HOOKS_HOME = tempControlHome;
  process.env.NATIVE_CONTROL_STATE_PATH = tempControlStatePath;
  process.env.NATIVE_CONTROL_SKIP_PROBES = "1";
  process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";
  process.env.NATIVE_CONTROL_ADMIN_ORIGIN = ADMIN_ORIGIN;
  delete process.env.NATIVE_PERMISSIONS_ADMIN_ORIGIN;
  delete process.env.ADMIN_ORIGIN;
  delete process.env.BASE_URL;
  delete process.env.NEXT_PUBLIC_BASE_URL;
  process.env.PORT = "20128";

  writeControlFixtures();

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

describe("/api/native-control", () => {
  it("enforces auth 401, origin 403, content-type 415, strict payload 400, and protected rule guards", async () => {
    const unauthGet = await GET(makeTrustedHttpsRequest("/api/native-control"));
    assert.equal(unauthGet.status, 401);

    const unauthPost = await POST(
      makeTrustedHttpsRequest("/api/native-control", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          "content-type": "application/json",
        },
        body: { action: "ops.optimizeNow" },
      })
    );
    assert.equal(unauthPost.status, 401);

    const missingOriginPost = await POST(
      makeTrustedHttpsRequest("/api/native-control", {
        method: "POST",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "ops.optimizeNow" },
      })
    );
    assert.equal(missingOriginPost.status, 403);

    const nonJsonPost = await POST(
      makeTrustedHttpsRequest("/api/native-control", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ action: "ops.optimizeNow" }),
      })
    );
    assert.equal(nonJsonPost.status, 415);

    for (const badPayload of [
      { action: "ops.optimizeNow", extra: 1 },
      { action: "mode.apply", modeId: "eco", extra: true },
      { action: "mode.apply", modeId: "nonexistent" },
      { action: "rule.toggle", harness: "gemini", name: "../secret.md", enabled: false },
      { action: "rule.toggle", harness: "gemini", name: "00_CORE_OS.md", enabled: false },
      { action: "rule.toggle", harness: "claude", name: "user-favorites.md", enabled: false },
      { action: "rule.toggle", harness: "gemini", name: "user-favorites.md", enabled: false },
    ]) {
      const res = await postControl(badPayload);
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(badPayload)}`);
    }
  });

  it("moves relative symlink dialectic-review.md to disabled-rules/gemini and restores it intact", async () => {
    const activeLinkPath = path.join(tempControlHome, ".gemini", "rules", "dialectic-review.md");
    const disabledLinkPath = path.join(tempControlHome, ".9router", "disabled-rules", "gemini", "dialectic-review.md");

    const disableRes = await postControl({
      action: "rule.toggle",
      harness: "gemini",
      name: "dialectic-review.md",
      enabled: false,
    });
    assert.equal(disableRes.status, 200);
    const disableBody = await disableRes.json();

    assert.equal(fs.existsSync(activeLinkPath), false);
    const disabledLstat = fs.lstatSync(disabledLinkPath);
    assert.equal(disabledLstat.isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(disabledLinkPath), "../config/rules/dialectic-review.md");

    const disabledRule = disableBody.rules.gemini.find((r) => r.name === "dialectic-review.md");
    assert.equal(disabledRule.enabled, false);
    assert.equal(disabledRule.isSymlink, true);
    assert.equal(disabledRule.bytes, DIALECTIC_BYTES);

    const enableRes = await postControl({
      action: "rule.toggle",
      harness: "gemini",
      name: "dialectic-review.md",
      enabled: true,
    });
    assert.equal(enableRes.status, 200);
    const enableBody = await enableRes.json();

    assert.equal(fs.existsSync(disabledLinkPath), false);
    const activeLstat = fs.lstatSync(activeLinkPath);
    assert.equal(activeLstat.isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(activeLinkPath), "../config/rules/dialectic-review.md");

    const restoredRule = enableBody.rules.gemini.find((r) => r.name === "dialectic-review.md");
    assert.equal(restoredRule.enabled, true);
    assert.equal(restoredRule.isSymlink, true);
    assert.equal(restoredRule.bytes, DIALECTIC_BYTES);
  });

  it("applies eco and code smart modes across rules, tokenSaver, permissions, and 0600 control-state.json", async () => {
    const ecoRes = await postControl({ action: "mode.apply", modeId: "eco" });
    assert.equal(ecoRes.status, 200);
    const ecoBody = await ecoRes.json();

    assert.equal(ecoBody.modes.length, 6);
    assert.equal(ecoBody.modes.some((m) => m.id === "web"), true);
    assert.equal(ecoBody.activeMode, "eco");
    assert.equal(ecoBody.rules.claude.find((r) => r.name === "intent-lock.md")?.enabled, false);
    assert.equal(ecoBody.rules.claude.find((r) => r.name === "ponytail.md")?.enabled, true);
    assert.equal(ecoBody.rules.claude.find((r) => r.name === "user-favorites.md")?.enabled, true);
    assert.equal(ecoBody.rules.gemini.find((r) => r.name === "hardware-pcb.md")?.enabled, false);
    assert.equal(ecoBody.rules.gemini.find((r) => r.name === "user-favorites.md")?.enabled, true);

    assert.equal(ecoBody.tokenSaver.rtkEnabled, true);
    assert.equal(ecoBody.tokenSaver.ponytailEnabled, true);
    const ecoSettings = await getSettings();
    assert.equal(ecoSettings.rtkEnabled, true);
    assert.equal(ecoSettings.ponytailEnabled, true);

    assert.equal(ecoBody.permissions.claude.defaultMode, "bypassPermissions");
    assert.equal(ecoBody.permissions.summary.activeDenyPresets, 4);
    assert.equal(
      ecoBody.permissions.claude.denyPresets.find((p) => p.id === "block-env-files")?.enabled,
      false
    );
    assert.equal(ecoBody.permissions.hermes.approvals.mode, "off");
    assert.equal(ecoBody.permissions.hermes.tool_loop_guardrails.hard_stop_enabled, true);

    assert.equal(fs.statSync(tempControlStatePath).mode & 0o777, 0o600);
    const savedState = JSON.parse(fs.readFileSync(tempControlStatePath, "utf8"));
    assert.equal(savedState.activeMode, "eco");

    const codeRes = await postControl({ action: "mode.apply", modeId: "code" });
    assert.equal(codeRes.status, 200);
    const codeBody = await codeRes.json();

    assert.equal(codeBody.activeMode, "code");
    assert.equal(codeBody.rules.claude.find((r) => r.name === "intent-lock.md")?.enabled, true);
    assert.equal(codeBody.rules.gemini.find((r) => r.name === "dialectic-review.md")?.enabled, true);
    assert.equal(codeBody.rules.gemini.find((r) => r.name === "hardware-pcb.md")?.enabled, false);
    assert.equal(codeBody.permissions.claude.defaultMode, "bypassPermissions");
    assert.equal(codeBody.permissions.hermes.approvals.mode, "off");
  });

  it("updates tokenSaver.toggle, permissions.quick, and ops.optimizeNow cleanly", async () => {
    const res1 = await postControl({
      action: "tokenSaver.toggle",
      field: "ponytailEnabled",
      enabled: true,
    });
    assert.equal(res1.status, 200);
    assert.equal((await res1.json()).tokenSaver.ponytailEnabled, true);

    const res2 = await postControl({
      action: "tokenSaver.toggle",
      field: "cavemanEnabled",
      enabled: true,
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.tokenSaver.cavemanEnabled, true);

    const res3 = await postControl({
      action: "permissions.quick",
      target: "claude.defaultMode",
      value: "plan",
    });
    assert.equal(res3.status, 200);
    assert.equal((await res3.json()).permissions.claude.defaultMode, "plan");

    const res4 = await postControl({
      action: "permissions.quick",
      target: "hermes.approvals.mode",
      value: "smart",
    });
    assert.equal(res4.status, 200);
    assert.equal((await res4.json()).permissions.hermes.approvals.mode, "smart");

    const res5 = await postControl({ action: "ops.optimizeNow" });
    assert.equal(res5.status, 200);
    const body5 = await res5.json();
    assert.equal(body5.actionResult.reap.skipped, true);
    assert.equal(body5.stackHealth.bridge.status, "skipped");
  });

  it("detects hardware, web, multi-domain, and workspace smart modes with sticky rule", async () => {
    const hwDirect = detectSmartMode({ prompt: "vẽ PCB KiCad STM32" });
    assert.equal(hwDirect.recommendedMode, "hardware");
    assert.equal(hwDirect.confidence, "high");
    assert.equal(hwDirect.matchedSignals.some((s) => s.startsWith("prompt:hardware:")), true);

    const hwRes = await postControl({
      action: "auto.detect",
      prompt: "vẽ PCB KiCad STM32",
      trigger: "prompt",
    });
    assert.equal(hwRes.status, 200);
    const hwBody = await hwRes.json();
    assert.equal(hwBody.actionResult.detection.recommendedMode, "hardware");
    assert.equal(hwBody.actionResult.detection.confidence, "high");
    assert.equal(
      hwBody.actionResult.detection.matchedSignals.some((s) => s.startsWith("prompt:hardware:")),
      true
    );

    const webRes = await postControl({
      action: "auto.detect",
      prompt: "kiểm tra Gmail và Canva",
      trigger: "prompt",
    });
    assert.equal(webRes.status, 200);
    const webBody = await webRes.json();
    assert.equal(webBody.actionResult.detection.recommendedMode, "web");

    const fullRes = await postControl({
      action: "auto.detect",
      prompt: "KiCad PCB và gửi qua Gmail",
      trigger: "prompt",
    });
    assert.equal(fullRes.status, 200);
    const fullBody = await fullRes.json();
    assert.equal(fullBody.actionResult.detection.recommendedMode, "full");

    const codeWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ws-code-"));
    const hwWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ws-hw-"));
    try {
      fs.writeFileSync(path.join(codeWorkspace, "package.json"), "{}\n");
      fs.writeFileSync(path.join(hwWorkspace, "board.kicad_pro"), "{}\n");

      const wsCodeRes = await postControl({
        action: "auto.detect",
        cwd: codeWorkspace,
        trigger: "session",
      });
      assert.equal(wsCodeRes.status, 200);
      assert.equal((await wsCodeRes.json()).actionResult.detection.recommendedMode, "code");

      const wsHwRes = await postControl({
        action: "auto.detect",
        cwd: hwWorkspace,
        trigger: "session",
      });
      assert.equal(wsHwRes.status, 200);
      assert.equal((await wsHwRes.json()).actionResult.detection.recommendedMode, "hardware");
    } finally {
      fs.rmSync(codeWorkspace, { recursive: true, force: true });
      fs.rmSync(hwWorkspace, { recursive: true, force: true });
    }

    const applyHwRes = await postControl({ action: "mode.apply", modeId: "hardware" });
    assert.equal(applyHwRes.status, 200);

    const stickyRes = await postControl({
      action: "auto.detect",
      prompt: "ok tiếp tục đi",
      trigger: "prompt",
    });
    assert.equal(stickyRes.status, 200);
    const stickyBody = await stickyRes.json();
    assert.equal(stickyBody.actionResult.detection.recommendedMode, "hardware");
    assert.equal(stickyBody.actionResult.detection.confidence, "sticky");
    assert.equal(stickyBody.activeMode, "hardware");
  });

  it("enforces modeLocked guard, omits raw prompts from control-state.json, and validates auto payloads", async () => {
    const cfgRes = await postControl({
      action: "auto.setConfig",
      autoSwitchEnabled: true,
      modeLocked: true,
      autoReapOnSwitch: true,
    });
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.auto.modeLocked, true);

    const rawPrompt = "vẽ KiCad secret-prompt-token-check";
    const detectRes = await postControl({
      action: "auto.detect",
      prompt: rawPrompt,
      apply: true,
    });
    assert.equal(detectRes.status, 200);
    const detectBody = await detectRes.json();
    assert.equal(detectBody.actionResult.applied, false);
    assert.equal(detectBody.actionResult.skippedReason, "mode_locked");

    const savedRaw = fs.readFileSync(tempControlStatePath, "utf8");
    const savedState = JSON.parse(savedRaw);
    assert.equal(savedRaw.includes(rawPrompt), false);
    assert.equal(Object.prototype.hasOwnProperty.call(savedState.lastAutoDetect, "prompt"), false);

    for (const badPayload of [
      {
        action: "auto.setConfig",
        autoSwitchEnabled: true,
        modeLocked: false,
        autoReapOnSwitch: true,
        extra: 1,
      },
      { action: "auto.detect", prompt: "vẽ KiCad", extra: 1 },
      { action: "auto.detect", prompt: "vẽ KiCad", trigger: "invalid" },
    ]) {
      const res = await postControl(badPayload);
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(badPayload)}`);
    }
  });

  it("filters MCP catalog by readOnlyHint in read-only modes, failing closed on unannotated tools, and reporting token savings", () => {
    const ecoMode = SMART_MODES.find((m) => m.id === "eco");
    const codeMode = SMART_MODES.find((m) => m.id === "code");
    assert.equal(buildMcpFilterResult(ecoMode).readOnlyFiltered, true);
    assert.equal(buildMcpFilterResult({ id: "ask", mcpServers: ["git"] }).readOnlyFiltered, true);
    assert.equal(buildMcpFilterResult({ id: "plan", mcpServers: ["git"] }).readOnlyFiltered, true);
    assert.equal(buildMcpFilterResult(codeMode).readOnlyFiltered, false);

    const sampleTools = [
      {
        id: "git:status",
        enabled: true,
        server: "git",
        raw: {
          name: "git_status",
          description: "Read repository status",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
      },
      {
        id: "git:commit",
        enabled: true,
        server: "git",
        raw: {
          name: "git_commit",
          description: "Create a git commit with staged changes and commit message",
          inputSchema: { type: "object", properties: { message: { type: "string" } } },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
      },
      {
        id: "git:reset",
        enabled: true,
        server: "git",
        raw: {
          name: "git_reset_hard",
          description: "Reset working tree and discard all uncommitted modifications",
          inputSchema: { type: "object", properties: { ref: { type: "string" } } },
          annotations: { destructiveHint: true },
        },
      },
      {
        id: "memory:search",
        enabled: true,
        server: "memory",
        raw: {
          name: "memory_search",
          description: "Search knowledge graph nodes",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
        },
      },
      {
        id: "time:now",
        enabled: true,
        server: "time",
        raw: {
          name: "time_now",
          description: "Get current time",
          inputSchema: { type: "object", properties: {} },
          annotations: {},
        },
      },
    ];

    const ecoSummary = summarizeMcpCatalog(sampleTools, {
      activeMode: "eco",
      activeMcpServers: ["git", "memory", "time"],
    });
    assert.equal(ecoSummary.readOnlyFiltered, true);
    assert.equal(ecoSummary.totalTools, 5);
    assert.equal(ecoSummary.enabledTools, 1);
    assert.equal(ecoSummary.unannotatedTools, 2);
    assert.equal(ecoSummary.estSchemaTokens, ecoSummary.estSchemaTokensAfter);
    assert.equal(ecoSummary.estSchemaTokensBefore > ecoSummary.estSchemaTokensAfter, true);
    assert.equal(
      ecoSummary.savedSchemaTokens,
      ecoSummary.estSchemaTokensBefore - ecoSummary.estSchemaTokensAfter
    );

    const researchSummary = summarizeMcpCatalog(sampleTools, {
      activeMode: "research",
      activeMcpServers: ["git", "memory", "time"],
    });
    assert.equal(researchSummary.readOnlyFiltered, true);
    assert.equal(researchSummary.enabledTools, 1);
    assert.equal(researchSummary.unannotatedTools, 2);

    const codeSummary = summarizeMcpCatalog(sampleTools, {
      activeMode: "code",
      activeMcpServers: ["git", "memory", "time"],
    });
    assert.equal(codeSummary.readOnlyFiltered, false);
    assert.equal(codeSummary.enabledTools, 5);
    assert.equal(codeSummary.unannotatedTools, 0);
    assert.equal(codeSummary.estSchemaTokensBefore, codeSummary.estSchemaTokensAfter);
    assert.equal(codeSummary.savedSchemaTokens, 0);
  });

  it("preserves prefix cache by recording effectiveRuleMap without moving files by default, and moves files when preservePrefixCache is false", async () => {
    const activeClaudeIntent = path.join(tempControlHome, ".claude", "rules", "intent-lock.md");
    const disabledClaudeIntent = path.join(tempControlHome, ".9router", "disabled-rules", "claude", "intent-lock.md");
    const activeGeminiHw = path.join(tempControlHome, ".gemini", "rules", "hardware-pcb.md");
    const disabledGeminiHw = path.join(tempControlHome, ".9router", "disabled-rules", "gemini", "hardware-pcb.md");

    const preservedRes = await applySmartMode("eco");
    assert.equal(preservedRes.rules.preservedPrefixCache, true);
    assert.equal(fs.existsSync(activeClaudeIntent), true);
    assert.equal(fs.existsSync(disabledClaudeIntent), false);
    assert.equal(fs.existsSync(activeGeminiHw), true);
    assert.equal(fs.existsSync(disabledGeminiHw), false);

    const savedPreserved = JSON.parse(fs.readFileSync(tempControlStatePath, "utf8"));
    assert.equal(savedPreserved.effectiveRuleMap.claude["intent-lock.md"], false);
    assert.equal(savedPreserved.effectiveRuleMap.claude["ponytail.md"], true);
    assert.equal(savedPreserved.effectiveRuleMap.gemini["hardware-pcb.md"], false);
    assert.equal(savedPreserved.effectiveRuleMap.gemini["user-favorites.md"], true);

    const stateAfterPreserved = await getControlState();
    assert.equal(stateAfterPreserved.rules.claude.find((r) => r.name === "intent-lock.md")?.enabled, false);
    assert.equal(stateAfterPreserved.rules.gemini.find((r) => r.name === "hardware-pcb.md")?.enabled, false);

    const physicalRes = await applySmartMode("eco", { preservePrefixCache: false });
    assert.equal(physicalRes.rules.preservedPrefixCache, false);
    assert.equal(fs.existsSync(activeClaudeIntent), false);
    assert.equal(fs.existsSync(disabledClaudeIntent), true);
    assert.equal(fs.existsSync(activeGeminiHw), false);
    assert.equal(fs.existsSync(disabledGeminiHw), true);

    const savedPhysical = JSON.parse(fs.readFileSync(tempControlStatePath, "utf8"));
    assert.equal(savedPhysical.effectiveRuleMap, null);
  });

  it("passes ultraLeanMcp code-mode options in applySmartMode and preserves toolsRev when bumping modeRev", async () => {
    const revPath = path.join(tempControlHome, ".9router", "mcp-tools.rev");
    fs.mkdirSync(path.dirname(revPath), { recursive: true });
    fs.writeFileSync(
      revPath,
      JSON.stringify({
        toolsRev: 12345,
        modeRev: 0,
        rev: 12345,
        event: "notifications/tools/list_changed",
        server: "git",
        updatedAt: "2026-12-03T00:00:00.000Z",
      }) + "\n",
      { mode: 0o600 }
    );

    const { applySmartMode } = await import("../../src/lib/control/controlRegistry.js");
    const existingState = fs.existsSync(tempControlStatePath)
      ? JSON.parse(fs.readFileSync(tempControlStatePath, "utf8"))
      : {};
    existingState.ultraLeanMcp = true;
    existingState.codeModeHarnesses = ["opencode"];
    fs.writeFileSync(tempControlStatePath, JSON.stringify(existingState, null, 2), { mode: 0o600 });

    const res = await applySmartMode("eco", {
      tools: [
        {
          name: "git_status",
          server: "git",
          enabled: true,
          annotations: { readOnlyHint: true },
          description: "status",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "secret_unannotated",
          server: "git",
          enabled: true,
          description: "unannotated",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });

    assert.equal(res.mcp.strategy, "code-mode");
    assert.equal(res.mcp.harness, "opencode");
    assert.deepEqual(
      res.mcp.tools.map((t) => t.name),
      ["mcp_discover", "mcp_execute"]
    );
    assert.equal(res.mcp.index.length, 1);
    assert.equal(res.mcp.index[0].qualifiedName, "git:git_status");

    const revAfter = JSON.parse(fs.readFileSync(revPath, "utf8").trim());
    assert.equal(revAfter.toolsRev, 12345);
    assert.ok(revAfter.modeRev > 0);
    assert.ok(revAfter.rev > 12345);
    assert.equal(revAfter.event, "mode/changed");
  });

  it("maps all live ContextForge servers into SMART_MODES and detects CAD, telegram, and science prompts", () => {
    const codeMode = SMART_MODES.find((m) => m.id === "code");
    const researchMode = SMART_MODES.find((m) => m.id === "research");
    const webMode = SMART_MODES.find((m) => m.id === "web");
    for (const srv of ["agent-board", "cloudflare", "docker", "playwright"]) {
      assert.equal(codeMode.mcpServers.includes(srv), true, `code missing ${srv}`);
    }
    assert.equal(researchMode.mcpServers.includes("colab-mcp"), true);
    for (const srv of ["cpa-api", "playwright", "telegram", "local-room-mcp"]) {
      assert.equal(webMode.mcpServers.includes(srv), true, `web missing ${srv}`);
    }
    assert.equal(detectSmartMode({ prompt: "Open SolidWorks CAD assembly and export STEP" }).recommendedMode, "hardware");
    assert.equal(detectSmartMode({ prompt: "Send a Telegram bot message to channel" }).recommendedMode, "web");
    assert.equal(detectSmartMode({ prompt: "Query ChEMBL dataset in Colab notebook" }).recommendedMode, "research");
  });
});
