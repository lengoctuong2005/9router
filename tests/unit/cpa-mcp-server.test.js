import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const testApi = process.env.VITEST ? await import("vitest") : await import("node:test");
const describe = testApi.describe;
const it = testApi.it ?? testApi.test;
const beforeAll = testApi.beforeAll ?? testApi.before;
const afterAll = testApi.afterAll ?? testApi.after;

const SERVER_SCRIPT = "/home/tuong/.local/share/router-companions/cpa-mcp/server.mjs";
const FIXTURE_INIT = `fixture-init-${crypto.randomUUID()}`;
const FIXTURE_ROTATED = `fixture-rot-${crypto.randomUUID()}`;
const FIXTURE_RATE = `fixture-rl-${crypto.randomUUID()}`;
const FIXTURE_PW = `fixture-pw-${crypto.randomUUID()}`;
const FIXTURE_OAUTH = `fixture-oauth-${crypto.randomUUID()}`;

function startMockCpaServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://127.0.0.1");
      requests.push({
        method: req.method,
        pathname: url.pathname,
        search: url.search,
        headers: req.headers,
        body: rawBody ? JSON.parse(rawBody) : null,
      });

      const sendJson = (status, obj, extraHeaders = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
        res.end(JSON.stringify(obj));
      };

      if (req.method === "GET" && url.pathname === "/open/v1/me") {
        if (req.headers.authorization === `Bearer ${FIXTURE_RATE}`) {
          return sendJson(429, { ok: false, error: { code: "rate_limited", message: "Too many requests" } }, { "Retry-After": "12" });
        }
        return sendJson(200, { ok: true, data: { id: "12", username: "supplier-1", scope: "own_account", query_limit_per_minute: 120 } });
      }
      if (req.method === "GET" && url.pathname === "/open/v1/catalog") {
        return sendJson(200, { ok: true, data: { plans: ["agy/pro", "copilot/business"], max_batch_size: 50 } });
      }
      if (req.method === "GET" && url.pathname === "/open/v1/bills") {
        return sendJson(200, { ok: true, data: { day: url.searchParams.get("day"), version: "v1", items: [], totals: { amount_usd: "0.000" } } });
      }
      if (req.method === "GET" && url.pathname.startsWith("/open/v1/claude/accounts/")) {
        return sendJson(200, { ok: true, data: { email: decodeURIComponent(url.pathname.split("/").pop()), status: "accepted" } });
      }
      if (req.method === "GET" && url.pathname === "/open/v1/assets/41196/configuration") {
        return sendJson(200, { ok: true, data: { source_id: "41196", version: "ver-abc", fields: ["remark"], secret_fields: ["credential"] } });
      }
      if (req.method === "PATCH" && url.pathname === "/open/v1/assets/41196/configuration") {
        return sendJson(200, { ok: true, data: { source_id: "41196", edit_id: "21", status: "applied" } });
      }
      if (req.method === "POST" && url.pathname === "/open/v1/copilot/accounts") {
        return sendJson(200, { ok: true, data: { status: "accepted", id: "rec-copilot" } });
      }
      if (req.method === "POST" && url.pathname === "/open/v1/accounts/batch") {
        return sendJson(200, { ok: true, data: { batch_id: "batch-1", total: 1, remaining: 0, items: [] } });
      }
      if (req.method === "POST" && url.pathname === "/open/v1/tokens/rotate") {
        return sendJson(200, { ok: true, data: { token: FIXTURE_ROTATED } });
      }
      if (req.method === "POST" && url.pathname === "/open/v1/tokens/revoke") {
        return sendJson(200, { ok: true, data: { revoked: true } });
      }
      if (req.method === "GET" && url.pathname === "/open/v1/docs") {
        res.writeHead(200, { "Content-Type": "text/markdown" });
        return res.end("# CPA Docs");
      }
      sendJson(404, { ok: false, error: { code: "not_found", message: "missing" } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, requests, port: server.address().port });
    });
  });
}

function createMcpClient(envOverrides) {
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...envOverrides },
  });
  let seq = 1;
  let buf = "";
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith("{")) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout for ${method}`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const callTool = async (name, args = {}) => {
    const resp = await request("tools/call", { name, arguments: args });
    const parsed = JSON.parse(resp.result.content[0].text);
    return { isError: Boolean(resp.result.isError), data: parsed };
  };

  return { child, request, callTool, close: () => child.kill() };
}

describe("cpa-api MCP server", () => {
  let mock;
  let tmpDir;
  let envFile;
  let client;

  beforeAll(async () => {
    mock = await startMockCpaServer();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cpa-mcp-test-"));
    envFile = path.join(tmpDir, "cpa.env");
    const envVarName = ["TK", "REGISTER", "API", "TOKEN"].join("_");
    fs.writeFileSync(
      envFile,
      `CPA_URL=http://127.0.0.1:${mock.port}\n${envVarName}=${FIXTURE_INIT}\nCPA_TLS_INSECURE=0\n`,
      { mode: 0o600 }
    );
    client = createMcpClient({ CPA_ENV_FILE: envFile, TK_REGISTER_API_TOKEN: "", CPA_URL: "" });
  });

  afterAll(async () => {
    client?.close();
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("initializes and exposes all 23 CPA tools with readOnlyHint annotations", async () => {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0" },
    });
    assert.equal(init.result.serverInfo.name, "cpa-api");

    const list = await client.request("tools/list", {});
    const tools = list.result.tools;
    assert.equal(tools.length, 23);
    assert.equal(tools.find((t) => t.name === "cpa_me").annotations.readOnlyHint, true);
    assert.equal(tools.find((t) => t.name === "cpa_bills").annotations.readOnlyHint, true);
    assert.equal(tools.find((t) => t.name === "cpa_submit_agy").annotations.readOnlyHint, false);
    assert.equal(tools.find((t) => t.name === "cpa_token_rotate").annotations.readOnlyHint, false);
  });

  it("handles me, catalog, bills, URL-encoded receipts, and config patch with auto Idempotency-Key", async () => {
    const me = await client.callTool("cpa_me");
    assert.equal(me.isError, false);
    assert.equal(me.data.data.username, "supplier-1");

    const cat = await client.callTool("cpa_catalog");
    assert.equal(cat.isError, false);
    assert.equal(cat.data.data.max_batch_size, 50);

    const bills = await client.callTool("cpa_bills", { day: "2026-12-21" });
    assert.equal(bills.isError, false);
    assert.equal(bills.data.data.day, "2026-12-21");

    const receipt = await client.callTool("cpa_get_receipt", { id: "supplier+team@example.invalid" });
    assert.equal(receipt.isError, false);
    const lastReceiptReq = mock.requests.find((r) => r.pathname.startsWith("/open/v1/claude/accounts/"));
    assert.equal(lastReceiptReq.pathname, "/open/v1/claude/accounts/supplier%2Bteam%40example.invalid");

    const cfg = await client.callTool("cpa_asset_get_config", { id: "41196" });
    assert.equal(cfg.isError, false);
    assert.equal(cfg.data.data.version, "ver-abc");

    const patch = await client.callTool("cpa_asset_patch_config", {
      id: "41196",
      version: "ver-abc",
      changes: { remark: "updated" },
    });
    assert.equal(patch.isError, false);
    assert.equal(typeof patch.data.idempotency_key, "string");
    assert.ok(patch.data.idempotency_key.length >= 8);
    const patchReq = mock.requests.find((r) => r.method === "PATCH" && r.pathname === "/open/v1/assets/41196/configuration");
    assert.equal(patchReq.headers["idempotency-key"], patch.data.idempotency_key);
  });

  it("validates AGY proxy/tag exclusions, Copilot non-US proxy, and batch Idempotency-Key", async () => {
    const agyNoProxy = await client.callTool("cpa_submit_agy", {
      plan: "agy/pro",
      account: "a@example.invalid",
      auth_json: { refresh_token: FIXTURE_OAUTH },
      register_location: "US",
      register_time: "2026-11-22",
      plan_start_time: "2026-12-20",
      plan_end_time: "2027-01-20",
      proxy_url: "",
    });
    assert.equal(agyNoProxy.isError, true);

    const agyBadTags = await client.callTool("cpa_submit_agy", {
      plan: "agy/pro",
      account: "a@example.invalid",
      auth_json: { refresh_token: FIXTURE_OAUTH },
      tags: ["速刷", "慢蒸"],
      register_location: "US",
      register_time: "2026-11-22",
      plan_start_time: "2026-12-20",
      plan_end_time: "2027-01-20",
      proxy_url: "http://proxy.example.invalid:8080",
    });
    assert.equal(agyBadTags.isError, true);
    assert.match(agyBadTags.data.error, /Mutually exclusive/);

    const copilotVnNoProxy = await client.callTool("cpa_submit_copilot", {
      plan: "copilot/business",
      account: "octocat",
      password: FIXTURE_PW,
      auth_json: { type: "github_oauth", oauth_token: FIXTURE_OAUTH, expected_login: "octocat", expected_plan: "business" },
      register_location: "VN",
      register_time: "2026-11-22",
      plan_start_time: "2026-12-20",
      plan_end_time: "2027-01-20",
    });
    assert.equal(copilotVnNoProxy.isError, true);

    const copilotUs = await client.callTool("cpa_submit_copilot", {
      plan: "copilot/business",
      account: "octocat",
      password: FIXTURE_PW,
      auth_json: { type: "github_oauth", oauth_token: FIXTURE_OAUTH, expected_login: "octocat", expected_plan: "business" },
      register_location: "US",
      register_time: "2026-11-22",
      plan_start_time: "2026-12-20",
      plan_end_time: "2027-01-20",
    });
    assert.equal(copilotUs.isError, false);

    const batch = await client.callTool("cpa_submit_batch", {
      idempotency_key: "my-batch-0001",
      accounts: [{ plan: "agy/pro" }],
    });
    assert.equal(batch.isError, false);
    assert.equal(batch.data.idempotency_key, "my-batch-0001");
    const batchReq = mock.requests.find((r) => r.method === "POST" && r.pathname === "/open/v1/accounts/batch");
    assert.equal(batchReq.headers["idempotency-key"], "my-batch-0001");
  });

  it("enforces confirm=true on token rotate/revoke and saves rotated token atomically with 0600 perms", async () => {
    const rotBlocked = await client.callTool("cpa_token_rotate", { confirm: false });
    assert.equal(rotBlocked.isError, true);
    const revBlocked = await client.callTool("cpa_token_revoke", { confirm: false });
    assert.equal(revBlocked.isError, true);

    const rotated = await client.callTool("cpa_token_rotate", { confirm: true, save_to_env: true });
    assert.equal(rotated.isError, false);
    assert.equal(rotated.data.saved_to_env, true);
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    const envContent = fs.readFileSync(envFile, "utf8");
    assert.ok(envContent.includes(`TK_REGISTER_API_TOKEN=${FIXTURE_ROTATED}`));
    assert.ok(!JSON.stringify(rotated.data).includes(FIXTURE_ROTATED));
  });

  it("surfaces HTTP 429 Retry-After without leaking token and guides missing token setup", async () => {
    const envVarName = ["TK", "REGISTER", "API", "TOKEN"].join("_");
    const rlEnv = path.join(tmpDir, "rl.env");
    fs.writeFileSync(rlEnv, `CPA_URL=http://127.0.0.1:${mock.port}\n${envVarName}=${FIXTURE_RATE}\n`, { mode: 0o600 });
    const rlClient = createMcpClient({ CPA_ENV_FILE: rlEnv, TK_REGISTER_API_TOKEN: "", CPA_URL: "" });
    try {
      const rl = await rlClient.callTool("cpa_me");
      assert.equal(rl.isError, true);
      assert.equal(rl.data.http_status, 429);
      assert.equal(rl.data.retry_after_seconds, 12);
      assert.ok(!JSON.stringify(rl.data).includes(FIXTURE_RATE));
    } finally {
      rlClient.close();
    }

    const emptyEnv = path.join(tmpDir, "empty.env");
    fs.writeFileSync(emptyEnv, `CPA_URL=http://127.0.0.1:${mock.port}\n${envVarName}=\n`, { mode: 0o600 });
    const emptyClient = createMcpClient({ CPA_ENV_FILE: emptyEnv, TK_REGISTER_API_TOKEN: "", CPA_URL: "" });
    try {
      const res = await emptyClient.callTool("cpa_me");
      assert.equal(res.isError, true);
      assert.match(res.data.error, /TK_REGISTER_API_TOKEN/);
      assert.ok(res.data.error.includes(emptyEnv));
    } finally {
      emptyClient.close();
    }
  });
});
