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

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-perms-db-"));
const tempPermsHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-perms-home-"));
process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_PERMISSIONS_HOME = tempPermsHome;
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
const { GET, POST } = await import("../../src/app/api/native-permissions/route.js");
const {
  getWorkspacePermissionProfile,
  setWorkspacePermissionProfile,
  evaluateOrderedPermissions,
} = await import("../../src/lib/permissions/permissionsRegistry.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const SECRET_ANTHROPIC_TOKEN = `sk-ant-fixture-${crypto.randomUUID()}`;
const SECRET_JWT_CONTENT = `jwt-fixture-${crypto.randomUUID()}`;
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;

let strongHashValue;
let validSessionCookie;
let claudeSettingsPath;
let hermesConfigPath;
let jwtSecretPath;
let routerDirPath;

function writePermissionFixtures() {
  const claudeDir = path.join(tempPermsHome, ".claude");
  const geminiDir = path.join(tempPermsHome, ".gemini");
  const agDir = path.join(geminiDir, "antigravity");
  const claudeDesktopDir = path.join(tempPermsHome, ".config", "Claude");
  const hermesDir = path.join(tempPermsHome, ".hermes");
  routerDirPath = path.join(tempPermsHome, ".9router");

  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });
  fs.mkdirSync(claudeDesktopDir, { recursive: true });
  fs.mkdirSync(hermesDir, { recursive: true });
  fs.mkdirSync(routerDirPath, { recursive: true });
  fs.chmodSync(routerDirPath, 0o755);

  claudeSettingsPath = path.join(claudeDir, "settings.json");
  hermesConfigPath = path.join(hermesDir, "config.yaml");
  jwtSecretPath = path.join(routerDirPath, "jwt-secret");

  fs.writeFileSync(jwtSecretPath, `${SECRET_JWT_CONTENT}\n`, { mode: 0o644 });
  fs.chmodSync(jwtSecretPath, 0o644);

  const claudeData = {
    env: {
      ANTHROPIC_AUTH_TOKEN: SECRET_ANTHROPIC_TOKEN,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:20128",
    },
    permissions: {
      defaultMode: "acceptEdits",
      allow: ["Read", "Edit"],
      deny: ["Bash(rm -rf /*)"],
    },
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "echo ok" }],
        },
      ],
    },
  };
  fs.writeFileSync(claudeSettingsPath, `${JSON.stringify(claudeData, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(claudeSettingsPath, 0o600);

  fs.writeFileSync(
    path.join(claudeDir, "settings.local.json"),
    `${JSON.stringify({ permissions: { allow: ["Bash(git status)"], deny: [] } }, null, 2)}\n`,
    { mode: 0o600 }
  );

  fs.writeFileSync(
    path.join(tempPermsHome, ".claude.json"),
    `${JSON.stringify({ mcpServers: { "9router-mcp": { command: "npx" } } }, null, 2)}\n`,
    { mode: 0o600 }
  );

  fs.writeFileSync(
    path.join(claudeDesktopDir, "claude_desktop_config.json"),
    `${JSON.stringify({ mcpServers: { "9router-mcp": { url: "http://localhost:20128/mcp" }, legacySrv: { command: "node" } } }, null, 2)}\n`,
    { mode: 0o600 }
  );

  fs.writeFileSync(
    path.join(agDir, "mcp_config.json"),
    `${JSON.stringify({ mcpServers: { "9router-mcp": { serverUrl: "http://localhost:20128/mcp" } } }, null, 2)}\n`,
    { mode: 0o600 }
  );

  fs.writeFileSync(
    path.join(geminiDir, "settings.json"),
    `${JSON.stringify({
      security: { auth: { selectedType: "oauth-personal" } },
      mcpServers: { "9router-mcp": { httpUrl: "http://localhost:20128/mcp" } },
    }, null, 2)}\n`,
    { mode: 0o600 }
  );
  fs.chmodSync(path.join(geminiDir, "settings.json"), 0o600);

  const hermesYaml = [
    "model: gpt-5",
    "approvals:",
    "  mode: manual",
    "  destructive_slash_confirm: true",
    "tool_loop_guardrails:",
    "  hard_stop_enabled: false",
    "security:",
    "  redact_secrets: true",
    "  protected_instruction_files: true",
    "mcp_servers:",
    "  9router-mcp:",
    "    url: http://127.0.0.1:20128/mcp",
    "  old-filesystem:",
    "    command: npx",
    "",
  ].join("\n");
  fs.writeFileSync(hermesConfigPath, hermesYaml, { mode: 0o600 });
  fs.chmodSync(hermesConfigPath, 0o600);
}

function makeTrustedHttpsRequest(urlPath = "/api/native-permissions", { method = "GET", headers = {}, body } = {}) {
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
  fs.rmSync(tempPermsHome, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env.NATIVE_PERMISSIONS_HOME = tempPermsHome;
  process.env.NATIVE_PERMISSIONS_SKIP_PROBES = "1";
  process.env.NATIVE_PERMISSIONS_ADMIN_ORIGIN = ADMIN_ORIGIN;
  delete process.env.NATIVE_HOOKS_ADMIN_ORIGIN;
  delete process.env.NATIVE_MCP_ADMIN_ORIGIN;
  delete process.env.ADMIN_ORIGIN;
  delete process.env.BASE_URL;
  delete process.env.NEXT_PUBLIC_BASE_URL;
  process.env.PORT = "20128";

  writePermissionFixtures();

  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    tunnelDashboardAccess: false,
  });
});

describe("/api/native-permissions", () => {
  it("returns permissions, deny presets, loose file audit, and MCP client sync without leaking secrets", async () => {
    const res = await GET(
      makeTrustedHttpsRequest("/api/native-permissions", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const rawText = await res.text();
    assert.equal(rawText.includes(SECRET_ANTHROPIC_TOKEN), false);
    assert.equal(rawText.includes("ANTHROPIC_AUTH_TOKEN"), false);
    assert.equal(rawText.includes(SECRET_JWT_CONTENT), false);

    const body = JSON.parse(rawText);
    assert.equal(body.claude.defaultMode, "acceptEdits");
    assert.equal(body.claude.local.allowCount, 1);
    assert.equal(body.claude.denyPresets.find((p) => p.id === "block-rm-rf")?.enabled, true);
    assert.equal(body.claude.denyPresets.find((p) => p.id === "block-pipe-shell")?.enabled, false);

    assert.equal(body.hermes.approvals.mode, "manual");
    assert.equal(body.hermes.approvals.destructive_slash_confirm, true);
    assert.equal(body.hermes.tool_loop_guardrails.hard_stop_enabled, false);
    assert.equal(body.hermes.security.redact_secrets, true);
    assert.equal(body.hermes.security.protected_instruction_files, true);

    assert.equal(body.gemini.authSelectedType, "oauth-personal");
    assert.equal(body.router.requireLogin, true);
    assert.equal(body.router.tunnelDashboardAccess, false);

    const jwtAudit = body.filePermissions.find((f) => f.relPath === ".9router/jwt-secret");
    assert.equal(jwtAudit.exists, true);
    assert.equal(jwtAudit.actualMode, "644");
    assert.equal(jwtAudit.ok, false);

    const dirAudit = body.filePermissions.find((f) => f.relPath === ".9router");
    assert.equal(dirAudit.actualMode, "755");
    assert.equal(dirAudit.ok, false);

    const claudeCodeSync = body.mcpClients.find((c) => c.id === "claude-code");
    assert.equal(claudeCodeSync.synced, true);
    const claudeDesktopSync = body.mcpClients.find((c) => c.id === "claude-desktop");
    assert.equal(claudeDesktopSync.synced, false);
    assert.deepEqual(claudeDesktopSync.legacyNames, ["legacySrv"]);
    const hermesSync = body.mcpClients.find((c) => c.id === "hermes");
    assert.equal(hermesSync.usesHub, true);
    assert.deepEqual(hermesSync.legacyNames, ["old-filesystem"]);

    assert.equal(body.summary.looseFiles, 2);
    assert.equal(body.summary.syncedClients, 3);
    assert.equal(body.summary.existingClients, 5);
    assert.equal(body.summary.activeDenyPresets, 1);
    assert.equal(body.summary.totalDenyPresets, 5);

    assert.equal(body.stackHealth.router.ok, true);
    assert.equal(body.stackHealth.router.status, "running");
    assert.equal(body.stackHealth.bridge.ok, true);
    assert.equal(body.stackHealth.bridge.status, "skipped");
    assert.equal(body.stackHealth.contextforge.ok, true);
    assert.equal(body.stackHealth.contextforge.status, "skipped");
  });

  it("handles ops.restartMcpBridge with strict payload validation", async () => {
    const okRes = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "ops.restartMcpBridge" },
      })
    );
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.stackHealth.router.ok, true);
    assert.equal(okBody.stackHealth.bridge.status, "skipped");

    const badRes = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "ops.restartMcpBridge", cmd: "evil" },
      })
    );
    assert.equal(badRes.status, 400);
  });

  it("handles ops.reapMcpChildren with strict payload validation", async () => {
    const okRes = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "ops.reapMcpChildren" },
      })
    );
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.stackHealth.bridge.status, "skipped");
    assert.equal(okBody.stackHealth.bridge.activeCount, 0);
    assert.equal(okBody.stackHealth.bridge.totalChildRssMb, 0);
    assert.deepEqual(okBody.stackHealth.bridge.activeChildren, []);

    const badRes = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "ops.reapMcpChildren", force: true },
      })
    );
    assert.equal(badRes.status, 400);
  });

  it("authenticates bridge reap and fails when termination is incomplete", async () => {
    const { reapMcpChildren } = await import("../../src/lib/permissions/permissionsRegistry.js");
    const oldToken = process.env.MCP_BRIDGE_TOKEN;
    const oldSkip = process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
    const originalFetch = globalThis.fetch;
    const token = crypto.randomUUID();
    try {
      delete process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
      process.env.MCP_BRIDGE_TOKEN = token;
      let ok = true;
      globalThis.fetch = async (url, options) => {
        assert.equal(url, "http://127.0.0.1:14445/reap");
        assert.equal(options.method, "POST");
        assert.ok(options.headers.Authorization === `Bearer ${token}`);
        assert.equal(options.redirect, "error");
        return Response.json({ ok, reapedCount: 1 });
      };
      assert.equal((await reapMcpChildren()).reapedCount, 1);
      ok = false;
      await assert.rejects(reapMcpChildren(), /Not all idle MCP processes exited/);
    } finally {
      globalThis.fetch = originalFetch;
      if (oldToken === undefined) delete process.env.MCP_BRIDGE_TOKEN;
      else process.env.MCP_BRIDGE_TOKEN = oldToken;
      if (oldSkip === undefined) delete process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
      else process.env.NATIVE_PERMISSIONS_SKIP_PROBES = oldSkip;
    }
  });

  it("updates claude.setMode while preserving env and hooks untouched", async () => {
    const res = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "claude.setMode", defaultMode: "bypassPermissions" },
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.claude.defaultMode, "bypassPermissions");
    assert.equal(body.claude.skipDangerousModePermissionPrompt, true);

    const onDisk = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    assert.equal(onDisk.env.ANTHROPIC_AUTH_TOKEN, SECRET_ANTHROPIC_TOKEN);
    assert.equal(onDisk.hooks.PreToolUse[0].matcher, "Bash");
    assert.equal(fs.statSync(claudeSettingsPath).mode & 0o777, 0o600);
  });

  it("adds and removes a claude deny preset cleanly", async () => {
    const addRes = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "claude.toggleDenyPreset", presetId: "block-env-files", enabled: true },
      })
    );
    assert.equal(addRes.status, 200);
    const addBody = await addRes.json();
    assert.equal(addBody.claude.deny.includes("Read(**/.env)"), true);
    assert.equal(addBody.summary.activeDenyPresets, 2);

    const removeRes = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "claude.toggleDenyPreset", presetId: "block-env-files", enabled: false },
      })
    );
    assert.equal(removeRes.status, 200);
    const removeBody = await removeRes.json();
    assert.equal(removeBody.claude.deny.includes("Read(**/.env)"), false);
    assert.equal(removeBody.summary.activeDenyPresets, 1);
  });

  it("updates hermes.setPolicy without mangling other YAML keys", async () => {
    const res1 = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "hermes.setPolicy", field: "approvals.mode", value: "smart" },
      })
    );
    assert.equal(res1.status, 200);

    const res2 = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: {
          action: "hermes.setPolicy",
          field: "tool_loop_guardrails.hard_stop_enabled",
          value: true,
        },
      })
    );
    assert.equal(res2.status, 200);
    const body = await res2.json();
    assert.equal(body.hermes.approvals.mode, "smart");
    assert.equal(body.hermes.tool_loop_guardrails.hard_stop_enabled, true);
    assert.equal(body.hermes.security.redact_secrets, true);

    const rawYaml = fs.readFileSync(hermesConfigPath, "utf8");
    assert.equal(rawYaml.includes("model: gpt-5"), true);
    assert.equal(rawYaml.includes("9router-mcp:"), true);
    assert.equal(rawYaml.includes("old-filesystem:"), true);
    assert.equal(fs.statSync(hermesConfigPath).mode & 0o777, 0o600);
  });

  it("toggles router.setTunnelDashboardAccess in temp SQLite DB", async () => {
    const res = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "router.setTunnelDashboardAccess", enabled: true },
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.router.tunnelDashboardAccess, true);

    const saved = await getSettings();
    assert.equal(saved.tunnelDashboardAccess, true);
  });

  it("hardens loose file and directory permissions to 600 and 700", async () => {
    const res = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "files.hardenPermissions" },
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.summary.looseFiles, 0);
    assert.equal(fs.statSync(jwtSecretPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(routerDirPath).mode & 0o777, 0o700);
  });

  it("enforces origin, peer trust, auth session, Content-Type 415, and strict payload validation", async () => {
    const unauthRes = await GET(makeTrustedHttpsRequest("/api/native-permissions"));
    assert.equal(unauthRes.status, 401);

    const textPlainRes = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ action: "files.hardenPermissions" }),
      })
    );
    assert.equal(textPlainRes.status, 415);

    for (const badPayload of [
      { action: "unknown.action" },
      { action: "claude.setMode", defaultMode: "admin" },
      { action: "claude.setMode", defaultMode: "default", extra: 1 },
      { action: "claude.toggleDenyPreset", presetId: "arbitrary-rule", enabled: true },
      { action: "claude.toggleDenyPreset", presetId: "block-rm-rf", enabled: "yes" },
      { action: "hermes.setPolicy", field: "security.protected_instruction_files", value: false },
      { action: "hermes.setPolicy", field: "approvals.mode", value: "yolo" },
      { action: "router.setTunnelDashboardAccess", enabled: true, extra: "nope" },
      { action: "files.hardenPermissions", target: "/etc/passwd" },
    ]) {
      const badRes = await POST(
        makeTrustedHttpsRequest("/api/native-permissions", {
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
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "files.hardenPermissions" },
      })
    );
    assert.equal(crossOriginPost.status, 403);

    const missingOriginPost = await POST(
      makeTrustedHttpsRequest("/api/native-permissions", {
        method: "POST",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "files.hardenPermissions" },
      })
    );
    assert.equal(missingOriginPost.status, 403);

    delete process.env.NATIVE_PERMISSIONS_ADMIN_ORIGIN;
    await updateSettings({ requireLogin: false });

    const localGetRes = await GET(
      new Request("http://localhost:20128/api/native-permissions", {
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
      new Request("http://localhost:20128/api/native-permissions", {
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
      new Request("http://localhost:20128/api/native-permissions", {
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
  });

  it("matches every Hermes toggle field in native-permissions UI with backend POST contract", async () => {
    const pagePath = path.resolve(
      import.meta.dirname,
      "../../src/app/(dashboard)/dashboard/native-permissions/page.js"
    );
    const uiSource = fs.readFileSync(pagePath, "utf8");
    const fields = [...uiSource.matchAll(/field:\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(fields.length >= 4);

    for (const field of fields) {
      const value = field === "approvals.mode" ? "smart" : true;
      const res = await POST(
        makeTrustedHttpsRequest("/api/native-permissions", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { action: "hermes.setPolicy", field, value },
        })
      );
      assert.equal(res.status, 200, `Expected 200 for UI field ${field}`);
    }
  });
});

describe("Workspace permission overrides & ordered evaluation", () => {
  it("hashes realpath(cwd) to sha256[:16] and reads/writes atomic 0600 permissions.json", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ws-home-"));
    const workspaceBase = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ws-cwd-"));
    const realDir = path.join(workspaceBase, "repo");
    const linkDir = path.join(workspaceBase, "repo-link");
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir);

    const env = { NATIVE_CONTROL_HOME: isolatedHome };
    try {
      const emptyProfile = getWorkspacePermissionProfile(linkDir, env);
      assert.equal(emptyProfile.exists, false);
      assert.equal(emptyProfile.cwd, fs.realpathSync(realDir));
      assert.deepEqual(emptyProfile.rules, []);
      assert.equal(emptyProfile.updatedAt, null);

      const expectedHash = crypto
        .createHash("sha256")
        .update(fs.realpathSync(realDir))
        .digest("hex")
        .slice(0, 16);
      assert.equal(emptyProfile.hash, expectedHash);

      const rules = [
        { resource: "src/**", action: "allow" },
        { resource: "**/.env", action: "deny" },
      ];
      const saved = await setWorkspacePermissionProfile(linkDir, rules, env);
      assert.equal(saved.hash, expectedHash);
      assert.equal(saved.cwd, fs.realpathSync(realDir));
      assert.deepEqual(saved.rules, rules);
      assert.ok(typeof saved.updatedAt === "string" && saved.updatedAt.length > 0);

      const expectedFile = path.join(
        isolatedHome,
        ".9router",
        "workspace-roots",
        expectedHash,
        "permissions.json"
      );
      const stat = fs.statSync(expectedFile);
      assert.equal(stat.mode & 0o777, 0o600);

      const persisted = JSON.parse(fs.readFileSync(expectedFile, "utf8"));
      assert.deepEqual(Object.keys(persisted).sort(), ["cwd", "rules", "updatedAt"]);
      assert.deepEqual(persisted.rules, rules);

      const loadedFromReal = getWorkspacePermissionProfile(realDir, env);
      assert.equal(loadedFromReal.exists, true);
      assert.deepEqual(loadedFromReal.rules, rules);
      assert.equal(loadedFromReal.updatedAt, saved.updatedAt);
    } finally {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
      fs.rmSync(workspaceBase, { recursive: true, force: true });
    }
  });

  it("validates workspace rules shape, resource length <= 256, action enum, and max 200 rules", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ws-val-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ws-val-cwd-"));
    const env = { NATIVE_PERMISSIONS_HOME: isolatedHome };

    try {
      await assert.rejects(() => setWorkspacePermissionProfile("", [], env), /Invalid workspace cwd/);
      await assert.rejects(() => setWorkspacePermissionProfile(cwd, "not-array", env), /array/);
      await assert.rejects(
        () => setWorkspacePermissionProfile(cwd, [{ resource: "", action: "allow" }], env),
        /resource/
      );
      await assert.rejects(
        () => setWorkspacePermissionProfile(cwd, [{ resource: "a".repeat(257), action: "allow" }], env),
        /resource/
      );
      await assert.rejects(
        () => setWorkspacePermissionProfile(cwd, [{ resource: "src/*", action: "sudo" }], env),
        /action/
      );

      const overLimit = Array.from({ length: 201 }, (_, idx) => ({
        resource: `file-${idx}.txt`,
        action: "allow",
      }));
      await assert.rejects(() => setWorkspacePermissionProfile(cwd, overLimit, env), /200/);

      const atLimit = overLimit.slice(0, 200);
      const saved = await setWorkspacePermissionProfile(cwd, atLimit, env);
      assert.equal(saved.rules.length, 200);
    } finally {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("evaluates ordered permissions with last-match-wins per resource and deny > ask > allow across resources", () => {
    assert.equal(evaluateOrderedPermissions([], ["src/app.js"]), "ask");
    assert.equal(evaluateOrderedPermissions([{ resource: "**", action: "allow" }], []), "ask");

    const orderedRules = [
      { resource: "src/**", action: "allow" },
      { resource: "src/*.secret.js", action: "deny" },
      { resource: "src/public.secret.js", action: "allow" },
      { resource: "**/.env", action: "deny" },
      { resource: "docs/*", action: "ask" },
    ];

    assert.equal(evaluateOrderedPermissions(orderedRules, ["src/index.js"]), "allow");
    assert.equal(evaluateOrderedPermissions(orderedRules, ["src/nested/deep.js"]), "allow");
    assert.equal(evaluateOrderedPermissions(orderedRules, ["src/app.secret.js"]), "deny");
    assert.equal(evaluateOrderedPermissions(orderedRules, ["src/public.secret.js"]), "allow");
    assert.equal(evaluateOrderedPermissions(orderedRules, ["config/.env"]), "deny");
    assert.equal(evaluateOrderedPermissions(orderedRules, [".env"]), "deny");
    assert.equal(evaluateOrderedPermissions(orderedRules, ["docs/guide.md"]), "ask");
    assert.equal(evaluateOrderedPermissions(orderedRules, ["docs/sub/guide.md"]), "ask");
    assert.equal(evaluateOrderedPermissions(orderedRules, ["unknown/file.txt"]), "ask");

    assert.equal(
      evaluateOrderedPermissions(orderedRules, ["src/index.js", "docs/guide.md"]),
      "ask"
    );
    assert.equal(
      evaluateOrderedPermissions(orderedRules, ["src/index.js", "docs/guide.md", "config/.env"]),
      "deny"
    );
    assert.equal(
      evaluateOrderedPermissions(orderedRules, ["src/index.js", "src/public.secret.js"]),
      "allow"
    );
  });

  it("exposes workspace.getProfile/setProfile behind admin auth and enforces workspace deny in dryRun and conflict.check", async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ws-api-"));
    try {
      const unauthSet = await POST(
        makeTrustedHttpsRequest("/api/native-permissions", {
          method: "POST",
          headers: { origin: ADMIN_ORIGIN, "content-type": "application/json" },
          body: { action: "workspace.setProfile", cwd: workspaceDir, rules: [{ resource: "**/.env", action: "deny" }] },
        })
      );
      assert.equal(unauthSet.status, 401);

      const setRes = await POST(
        makeTrustedHttpsRequest("/api/native-permissions", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: {
            action: "workspace.setProfile",
            cwd: workspaceDir,
            rules: [
              { resource: "src/**", action: "allow" },
              { resource: "**/.env", action: "deny" },
            ],
          },
        })
      );
      assert.equal(setRes.status, 200);
      const setData = await setRes.json();
      assert.equal(setData.workspaceProfile.rules.length, 2);

      const getRes = await POST(
        makeTrustedHttpsRequest("/api/native-permissions", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { action: "workspace.getProfile", cwd: workspaceDir },
        })
      );
      assert.equal(getRes.status, 200);
      const getData = await getRes.json();
      assert.equal(getData.workspaceProfile.exists, true);
      assert.equal(getData.workspaceProfile.rules.length, 2);

      const dryDenyRes = await POST(
        makeTrustedHttpsRequest("/api/native-permissions", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: { action: "dryRun.evaluate", cwd: workspaceDir, targetPath: "config/.env" },
        })
      );
      assert.equal(dryDenyRes.status, 200);
      const dryDenyData = await dryDenyRes.json();
      assert.equal(dryDenyData.dryRunResult.verdict, "deny");
      assert.equal(dryDenyData.dryRunResult.workspaceDecision, "deny");

      const prevAgentsOrigin = process.env.NATIVE_AGENTS_ADMIN_ORIGIN;
      process.env.NATIVE_AGENTS_ADMIN_ORIGIN = ADMIN_ORIGIN;
      try {
        const { POST: agentsPOST } = await import("../../src/app/api/native-agents/route.js");
        const conflictRes = await agentsPOST(
          makeTrustedHttpsRequest("/api/native-agents", {
            method: "POST",
            headers: {
              origin: ADMIN_ORIGIN,
              cookie: `auth_token=${validSessionCookie}`,
              "content-type": "application/json",
            },
            body: {
              action: "conflict.check",
              cwd: workspaceDir,
              paths: ["config/.env"],
            },
          })
        );
        assert.equal(conflictRes.status, 200);
        const conflictData = await conflictRes.json();
        assert.equal(conflictData.policy, "block");
        assert.equal(conflictData.workspaceDenied, true);
        assert.equal(conflictData.conflicts.some((c) => c.reason === "workspace_permission_deny"), true);
      } finally {
        if (prevAgentsOrigin === undefined) {
          delete process.env.NATIVE_AGENTS_ADMIN_ORIGIN;
        } else {
          process.env.NATIVE_AGENTS_ADMIN_ORIGIN = prevAgentsOrigin;
        }
      }
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

