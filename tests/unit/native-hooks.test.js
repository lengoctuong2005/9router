import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";

let testApi;
try {
  testApi = await import("vitest");
} catch (error) {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  testApi = await import("node:test");
}

const describe = testApi.describe;
const it = testApi.it ?? testApi.test;
const beforeAll = testApi.beforeAll ?? testApi.before;
const afterAll = testApi.afterAll ?? testApi.after;
const beforeEach = testApi.beforeEach;

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-hooks-db-"));
const tempHooksHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-hooks-home-"));
process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_HOOKS_HOME = tempHooksHome;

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

const { updateSettings } = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("../../src/lib/auth/dashboardSession.js");
const { GET, POST } = await import("../../src/app/api/native-hooks/route.js");
const { computeHookId } = await import("../../src/lib/hooks/hookRegistry.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const SECRET_ANTHROPIC_TOKEN = `sk-ant-fixture-${crypto.randomUUID()}`;
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;

let strongHashValue;
let validSessionCookie;
let existingScriptPath;
let missingScriptPath;
let claudeSettingsPath;
let antigravityHooksPath;
let geminiSettingsPath;
let disabledStorePath;

function writeHookFixtures() {
  const claudeDir = path.join(tempHooksHome, ".claude");
  const geminiConfigDir = path.join(tempHooksHome, ".gemini", "config");
  const geminiDir = path.join(tempHooksHome, ".gemini");
  const scriptsDir = path.join(tempHooksHome, "scripts");
  const routerDir = path.join(tempHooksHome, ".9router");

  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  const orcaScriptsDir = path.join(scriptsDir, "orca", "agent-hooks");
  fs.mkdirSync(orcaScriptsDir, { recursive: true });
  fs.rmSync(routerDir, { recursive: true, force: true });

  existingScriptPath = path.join(scriptsDir, "safety_guard.py");
  const orcaScriptPath = path.join(orcaScriptsDir, "status_ping.py");
  const memoryScriptPath = path.join(scriptsDir, "memory_primer.py");
  missingScriptPath = path.join(scriptsDir, "missing_hook.sh");
  fs.writeFileSync(existingScriptPath, "print('ok')\n", { mode: 0o755 });
  fs.writeFileSync(orcaScriptPath, "print('ok')\n", { mode: 0o755 });
  fs.writeFileSync(memoryScriptPath, "print('ok')\n", { mode: 0o755 });

  claudeSettingsPath = path.join(claudeDir, "settings.json");
  antigravityHooksPath = path.join(geminiConfigDir, "hooks.json");
  geminiSettingsPath = path.join(geminiDir, "settings.json");
  disabledStorePath = path.join(routerDir, "disabled-hooks.json");

  const claudeData = {
    env: {
      ANTHROPIC_AUTH_TOKEN: SECRET_ANTHROPIC_TOKEN,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:20128",
    },
    permissions: {
      allow: ["Read", "Edit"],
    },
    statusLine: {
      type: "command",
      command: "echo status",
    },
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `python3 ${existingScriptPath} --token=supersecret123`,
              timeout: 5000,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: "node /opt/hooks/notify_done.js",
            },
          ],
        },
      ],
    },
  };

  const antigravityData = {
    "orca-status": {
      PreToolUse: [
        {
          type: "command",
          command: `python3 ${orcaScriptPath}`,
          timeout: 3000,
        },
      ],
    },
    "antigravity-core": {
      SessionStart: [
        {
          matcher: "startup",
          hooks: [
            {
              type: "command",
              command: `python3 ${memoryScriptPath}`,
              timeout: 4000,
            },
          ],
        },
      ],
    },
  };

  const geminiData = {
    theme: "dark",
    hooks: {
      BeforeTool: [
        {
          matcher: "run_shell",
          command: `bash ${missingScriptPath}`,
          description: "Check shell command",
        },
      ],
    },
  };

  fs.writeFileSync(claudeSettingsPath, `${JSON.stringify(claudeData, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(antigravityHooksPath, `${JSON.stringify(antigravityData, null, 2)}\n`, { mode: 0o644 });
  fs.writeFileSync(geminiSettingsPath, `${JSON.stringify(geminiData, null, 2)}\n`, { mode: 0o644 });
}

function makeTrustedHttpsRequest(urlPath = "/api/native-hooks", { method = "GET", headers = {}, body } = {}) {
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
  fs.rmSync(tempHooksHome, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env.NATIVE_HOOKS_HOME = tempHooksHome;
  delete process.env.HERMES_HOME;
  process.env.NATIVE_HOOKS_ADMIN_ORIGIN = ADMIN_ORIGIN;
  delete process.env.NATIVE_MCP_ADMIN_ORIGIN;
  delete process.env.ADMIN_ORIGIN;
  delete process.env.BASE_URL;
  delete process.env.NEXT_PUBLIC_BASE_URL;
  process.env.PORT = "20128";

  writeHookFixtures();

  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
  });
});

describe("/api/native-hooks", () => {
  it("lists all hooks across all 3 sources, never leaks secrets, classifies categories, and computes summary", async () => {
    const res = await GET(
      makeTrustedHttpsRequest("/api/native-hooks", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const rawText = await res.text();
    assert.equal(rawText.includes(SECRET_ANTHROPIC_TOKEN), false);
    assert.equal(rawText.includes("ANTHROPIC_AUTH_TOKEN"), false);
    assert.equal(rawText.includes("supersecret123"), false);

    const body = JSON.parse(rawText);
    assert.equal(body.hooks.length, 5);
    assert.deepEqual(body.summary, {
      total: 5,
      enabled: 5,
      disabled: 0,
      securityEnabled: 1,
      missingTimeout: 2,
      missingScript: 1,
      dryRun: 0,
    });

    const secHook = body.hooks.find((h) => h.source === "claude" && h.event === "PreToolUse");
    assert.equal(secHook.category, "security");
    assert.equal(secHook.label, "safety_guard.py");
    assert.equal(secHook.scriptExists, true);
    assert.equal(secHook.timeout, 5000);
    assert.equal(secHook.commandPreview.includes("token=[REDACTED]"), true);

    const orcaHook = body.hooks.find((h) => h.groupKey === "antigravity:orca-status");
    assert.equal(orcaHook.category, "orca");
    assert.equal(orcaHook.label, "orca/status_ping.py");

    const memHook = body.hooks.find((h) => h.groupKey === "antigravity:antigravity-core");
    assert.equal(memHook.category, "memory");

    const autoHook = body.hooks.find((h) => h.source === "claude" && h.event === "Stop");
    assert.equal(autoHook.category, "automation");
    assert.equal(autoHook.scriptExists, null);
    assert.equal(autoHook.timeout, null);

    const geminiHook = body.hooks.find((h) => h.source === "gemini");
    assert.equal(geminiHook.scriptExists, false);
    assert.equal(geminiHook.timeout, null);
  });

  it("round-trips disable and re-enable for all 4 formats while preserving untouched keys", async () => {
    const listRes = await GET(
      makeTrustedHttpsRequest("/api/native-hooks", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    const { hooks } = await listRes.json();

    const claudeSec = hooks.find((h) => h.source === "claude" && h.event === "PreToolUse");
    const agFlat = hooks.find((h) => h.groupKey === "antigravity:orca-status");
    const agNested = hooks.find((h) => h.groupKey === "antigravity:antigravity-core");
    const geminiFlat = hooks.find((h) => h.source === "gemini");

    for (const target of [claudeSec, agFlat, agNested, geminiFlat]) {
      const disableRes = await POST(
        makeTrustedHttpsRequest("/api/native-hooks", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { id: target.id, enabled: false },
        })
      );
      assert.equal(disableRes.status, 200);
      const disabledBody = await disableRes.json();
      assert.equal(disabledBody.id, target.id);
      assert.equal(disabledBody.enabled, false);
      assert.equal(disabledBody.hook.enabled, false);
    }

    assert.equal(fs.statSync(disabledStorePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(claudeSettingsPath).mode & 0o777, 0o600);

    const claudeWhileDisabled = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    assert.equal(claudeWhileDisabled.env.ANTHROPIC_AUTH_TOKEN, SECRET_ANTHROPIC_TOKEN);
    assert.deepEqual(claudeWhileDisabled.permissions, { allow: ["Read", "Edit"] });
    assert.deepEqual(claudeWhileDisabled.statusLine, { type: "command", command: "echo status" });
    assert.equal(claudeWhileDisabled.hooks.PreToolUse, undefined);
    assert.equal(claudeWhileDisabled.hooks.Stop.length, 1);

    const agWhileDisabled = JSON.parse(fs.readFileSync(antigravityHooksPath, "utf8"));
    assert.deepEqual(agWhileDisabled["orca-status"], {});
    assert.deepEqual(agWhileDisabled["antigravity-core"], {});

    const geminiWhileDisabled = JSON.parse(fs.readFileSync(geminiSettingsPath, "utf8"));
    assert.equal(geminiWhileDisabled.theme, "dark");
    assert.deepEqual(geminiWhileDisabled.hooks, {});

    for (const target of [claudeSec, agFlat, agNested, geminiFlat]) {
      const enableRes = await POST(
        makeTrustedHttpsRequest("/api/native-hooks", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { id: target.id, enabled: true },
        })
      );
      assert.equal(enableRes.status, 200);
      const enabledBody = await enableRes.json();
      assert.equal(enabledBody.enabled, true);
    }

    const claudeRestored = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    assert.equal(claudeRestored.hooks.PreToolUse[0].matcher, "Bash");
    assert.equal(claudeRestored.hooks.PreToolUse[0].hooks[0].timeout, 5000);
    assert.equal(claudeRestored.env.ANTHROPIC_AUTH_TOKEN, SECRET_ANTHROPIC_TOKEN);

    const agRestored = JSON.parse(fs.readFileSync(antigravityHooksPath, "utf8"));
    assert.equal(agRestored["orca-status"].PreToolUse[0].type, "command");
    assert.equal(agRestored["antigravity-core"].SessionStart[0].matcher, "startup");
    assert.equal(agRestored["antigravity-core"].SessionStart[0].hooks[0].timeout, 4000);

    const geminiRestored = JSON.parse(fs.readFileSync(geminiSettingsPath, "utf8"));
    assert.equal(geminiRestored.hooks.BeforeTool[0].matcher, "run_shell");
    assert.equal(geminiRestored.hooks.BeforeTool[0].description, "Check shell command");
  });

  it("supports batch toggle across multiple hooks and returns 404 when no IDs exist", async () => {
    const listRes = await GET(
      makeTrustedHttpsRequest("/api/native-hooks", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    const { hooks } = await listRes.json();
    const targetIds = [hooks[0].id, hooks[1].id];
    const missingId = computeHookId("claude", "", "PreToolUse", "", "nonexistent");

    const batchDisable = await POST(
      makeTrustedHttpsRequest("/api/native-hooks", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { ids: [...targetIds, missingId], enabled: false },
      })
    );
    assert.equal(batchDisable.status, 200);
    const disableBody = await batchDisable.json();
    assert.equal(disableBody.enabled, false);
    assert.equal(disableBody.updated.length, 2);
    assert.deepEqual(disableBody.notFound, [missingId]);

    const batchEnable = await POST(
      makeTrustedHttpsRequest("/api/native-hooks", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { ids: targetIds, enabled: true },
      })
    );
    assert.equal(batchEnable.status, 200);
    const enableBody = await batchEnable.json();
    assert.equal(enableBody.enabled, true);
    assert.equal(enableBody.updated.length, 2);
    assert.deepEqual(enableBody.notFound, []);

    const allMissing = await POST(
      makeTrustedHttpsRequest("/api/native-hooks", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { ids: [missingId], enabled: false },
      })
    );
    assert.equal(allMissing.status, 404);
  });

  it("enforces origin, peer trust, auth session, Content-Type 415, and strict payload validation", async () => {
    const unauthRes = await GET(makeTrustedHttpsRequest("/api/native-hooks"));
    assert.equal(unauthRes.status, 401);

    const textPlainRes = await POST(
      makeTrustedHttpsRequest("/api/native-hooks", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ id: "0123456789abcdef", enabled: false }),
      })
    );
    assert.equal(textPlainRes.status, 415);

    for (const badPayload of [
      { id: "not-hex", enabled: false },
      { id: "0123456789abcdef", enabled: false, command: "rm -rf /" },
      { id: "0123456789abcdef", enabled: false, source: "claude" },
      { ids: [], enabled: false },
      { ids: ["0123456789abcdef", "0123456789abcdef"], enabled: false },
    ]) {
      const badRes = await POST(
        makeTrustedHttpsRequest("/api/native-hooks", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: badPayload,
        })
      );
      assert.equal(badRes.status, 400);
    }

    const crossOriginPost = await POST(
      makeTrustedHttpsRequest("/api/native-hooks", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { id: "0123456789abcdef", enabled: false },
      })
    );
    assert.equal(crossOriginPost.status, 403);

    const missingOriginPost = await POST(
      makeTrustedHttpsRequest("/api/native-hooks", {
        method: "POST",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { id: "0123456789abcdef", enabled: false },
      })
    );
    assert.equal(missingOriginPost.status, 403);

    delete process.env.NATIVE_HOOKS_ADMIN_ORIGIN;
    await updateSettings({ requireLogin: false });

    const localGetRes = await GET(
      new Request("http://localhost:20128/api/native-hooks", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
        },
      })
    );
    assert.equal(localGetRes.status, 200);

    const lanHttpRes = await GET(
      new Request("http://localhost:20128/api/native-hooks", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "192.168.1.50",
        },
      })
    );
    assert.equal(lanHttpRes.status, 403);

    const proxiedHttpRes = await GET(
      new Request("http://localhost:20128/api/native-hooks", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          "x-9r-via-proxy": "1",
        },
      })
    );
    assert.equal(proxiedHttpRes.status, 403);

    const crossSiteGetRes = await GET(
      new Request("http://localhost:20128/api/native-hooks", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "sec-fetch-site": "cross-site",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
        },
      })
    );
    assert.equal(crossSiteGetRes.status, 403);
  });

  it("lists Hermes shell and gateway hooks from HERMES_HOME and keeps them read-only", async () => {
    const tempHermesHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-hermes-hooks-"));
    try {
      process.env.HERMES_HOME = tempHermesHome;
      const hooksDir = path.join(tempHermesHome, "hooks");
      const gatewayHookDir = path.join(hooksDir, "long-task-alert");
      fs.mkdirSync(gatewayHookDir, { recursive: true });

      const secretGuardPath = path.join(hooksDir, "pre_tool_secret_guard.py");
      const syntaxCheckPath = path.join(hooksDir, "post_edit_syntax_check.py");
      const gatewayHandlerPath = path.join(gatewayHookDir, "handler.py");
      fs.writeFileSync(secretGuardPath, "print('ok')\n", { mode: 0o755 });
      fs.writeFileSync(gatewayHandlerPath, "def handle(e, ctx):\n  pass\n", { mode: 0o644 });

      const configYaml = [
        "model: gpt-4o",
        "hooks:",
        "  pre_tool_call:",
        "    - matcher: terminal",
        `      command: python3 ${secretGuardPath}`,
        "      timeout: 15",
        "      fail_closed: true",
        "  post_tool_call:",
        "    - matcher: write_file|patch",
        `      command: python3 ${syntaxCheckPath}`,
        "      timeout: 10",
        "      fail_closed: false",
        "",
      ].join("\n");
      const configPath = path.join(tempHermesHome, "config.yaml");
      fs.writeFileSync(configPath, configYaml, { mode: 0o600 });

      const hookYaml = [
        "name: long-task-alert",
        "description: Notify when long task ends",
        "events:",
        "  - agent:end",
        "",
      ].join("\n");
      const hookYamlPath = path.join(gatewayHookDir, "HOOK.yaml");
      fs.writeFileSync(hookYamlPath, hookYaml, { mode: 0o644 });

      const res = await GET(
        makeTrustedHttpsRequest("/api/native-hooks", {
          headers: { cookie: `auth_token=${validSessionCookie}` },
        })
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      const hermesHooks = body.hooks.filter((h) => h.source === "hermes");
      assert.equal(hermesHooks.length, 3);

      const shellGuard = hermesHooks.find((h) => h.profile === "shell" && h.event === "pre_tool_call");
      assert.equal(shellGuard.groupKey, "hermes:shell");
      assert.equal(shellGuard.failClosed, true);
      assert.equal(shellGuard.toggleable, false);
      assert.equal(shellGuard.scriptExists, true);
      assert.equal(shellGuard.category, "security");

      const shellSyntax = hermesHooks.find((h) => h.profile === "shell" && h.event === "post_tool_call");
      assert.equal(shellSyntax.failClosed, false);
      assert.equal(shellSyntax.toggleable, false);
      assert.equal(shellSyntax.scriptExists, false);

      const gatewayHook = hermesHooks.find((h) => h.profile === "gateway" && h.event === "agent:end");
      assert.equal(gatewayHook.groupKey, "hermes:gateway");
      assert.equal(gatewayHook.label, "long-task-alert");
      assert.equal(gatewayHook.failClosed, false);
      assert.equal(gatewayHook.toggleable, false);
      assert.equal(gatewayHook.scriptExists, true);

      const toggleRes = await POST(
        makeTrustedHttpsRequest("/api/native-hooks", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { id: shellGuard.id, enabled: false },
        })
      );
      assert.equal(toggleRes.status, 404);

      const dryRunSingleRes = await POST(
        makeTrustedHttpsRequest("/api/native-hooks", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { id: shellGuard.id, dryRun: true },
        })
      );
      assert.equal(dryRunSingleRes.status, 404);

      const claudeHook = body.hooks.find((h) => h.source === "claude" && h.toggleable !== false);
      const dryRunBatchRes = await POST(
        makeTrustedHttpsRequest("/api/native-hooks", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { ids: [claudeHook.id, shellGuard.id, gatewayHook.id], dryRun: true },
        })
      );
      assert.equal(dryRunBatchRes.status, 200);
      const dryRunBatchBody = await dryRunBatchRes.json();
      assert.equal(dryRunBatchBody.updated.length, 1);
      assert.equal(dryRunBatchBody.updated[0].id, claudeHook.id);
      assert.deepEqual(dryRunBatchBody.notFound, [shellGuard.id, gatewayHook.id]);

      const afterRes = await GET(
        makeTrustedHttpsRequest("/api/native-hooks", {
          headers: { cookie: `auth_token=${validSessionCookie}` },
        })
      );
      const afterBody = await afterRes.json();
      assert.equal(afterBody.summary.dryRun, 1);
      assert.equal(afterBody.hooks.find((h) => h.id === shellGuard.id).dryRun, false);

      assert.equal(fs.readFileSync(configPath, "utf8"), configYaml);
      assert.equal(fs.readFileSync(hookYamlPath, "utf8"), hookYaml);
    } finally {
      delete process.env.HERMES_HOME;
      fs.rmSync(tempHermesHome, { recursive: true, force: true });
    }
  });
});
