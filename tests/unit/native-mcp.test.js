import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { Agent, MockAgent } from "undici";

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
const afterEach = testApi.afterEach;

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-mcp-test-"));
process.env.DATA_DIR = tempDataDir;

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

const { NextRequestAdapter } = await import(
  "next/dist/server/web/spec-extension/adapters/next-request.js"
);
const { NodeNextRequest } = await import(
  "next/dist/server/base-http/node.js"
);
const { addRequestMeta } = await import(
  "next/dist/server/request-meta.js"
);
const { updateSettings } = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  WEAK_SECRETS,
  createDashboardAuthToken,
  shouldUseSecureCookie,
} = await import("../../src/lib/auth/dashboardSession.js");
const { GET, POST } = await import("../../src/app/api/native-mcp/route.js");
const { PATCH: patchSettings } = await import("../../src/app/api/settings/route.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const UPSTREAM_CREDENTIAL = `fixture-${crypto.randomUUID()}`;
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;
const OIDC_FIXTURE_VALUE = `fixture-${crypto.randomUUID()}`;
const JWT_ENV_KEY = ["JWT", "SECRET"].join("_");

const originalAgentDispatch = Agent.prototype.dispatch;
let mockAgent;
let mockPool;
let strongHashValue;
let defaultHashValue;
let weakLongHashValue;
let validSessionCookie;
let fixtureState;
let recordedUpstreamRequests = [];

function resetFixtureState() {
  recordedUpstreamRequests = [];
  fixtureState = {
    mode: "normal",
    tools: [
      {
        id: "tool-alpha",
        name: "Alpha Search",
        enabled: true,
        reachable: true,
        owner_email: "internal@example.com",
      },
      {
        id: "tool-beta",
        name: "Beta Fetch",
        enabled: false,
        reachable: false,
        owner_email: "internal@example.com",
      },
    ],
  };
}

function makeHeaderMap(rawHeaders) {
  const result = {};
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i < rawHeaders.length; i += 2) {
      result[String(rawHeaders[i]).toLowerCase()] = String(rawHeaders[i + 1]);
    }
    return result;
  }
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      result[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
    }
  }
  return result;
}

function makeTrustedRequest(urlPath = "/api/native-mcp", { method = "GET", headers = {}, body, proto = "https", host = "router.lan:20128" } = {}) {
  const reqHeaders = new Headers({
    host,
    "x-9r-proto": proto,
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

function setupMockPool() {
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  mockPool = mockAgent.get("http://127.0.0.1:14444");

  mockPool.intercept({ path: /.*/, method: "GET" }).reply((opts) => {
    const parsedUrl = new URL(opts.path, "http://127.0.0.1:14444");
    const hdrs = makeHeaderMap(opts.headers);
    recordedUpstreamRequests.push({
      method: "GET",
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      authorization: hdrs.authorization || "",
    });

    if (hdrs.authorization !== `Bearer ${UPSTREAM_CREDENTIAL}`) {
      return {
        statusCode: 401,
        data: JSON.stringify({ detail: `Unauthorized ${UPSTREAM_CREDENTIAL}` }),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    }

    if (fixtureState.mode === "redirect") {
      return {
        statusCode: 302,
        data: "",
        responseOptions: { headers: { location: "http://169.254.169.254/latest/meta-data/" } },
      };
    }

    if (fixtureState.mode === "error500") {
      return {
        statusCode: 500,
        data: JSON.stringify({ detail: `Database failure with ${UPSTREAM_CREDENTIAL}` }),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    }

    if (fixtureState.mode === "invalidPayload") {
      return {
        statusCode: 200,
        data: JSON.stringify([{ id: "tool-alpha", name: "Alpha Search", enabled: "not-boolean" }]),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    }

    if (parsedUrl.pathname === "/tools") {
      const includeInactive = parsedUrl.searchParams.get("include_inactive") === "true";
      const limitParam = parsedUrl.searchParams.get("limit");
      let list = includeInactive
        ? fixtureState.tools
        : fixtureState.tools.filter((item) => item.enabled);
      if (limitParam !== "0") {
        const limit = Number(limitParam || 50);
        list = list.slice(0, Number.isFinite(limit) ? limit : 50);
      }
      return {
        statusCode: 200,
        data: JSON.stringify(list),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    }

    return {
      statusCode: 404,
      data: JSON.stringify({ detail: "Not found" }),
      responseOptions: { headers: { "content-type": "application/json" } },
    };
  }).persist();

  mockPool.intercept({ path: /.*/, method: "POST" }).reply((opts) => {
    const parsedUrl = new URL(opts.path, "http://127.0.0.1:14444");
    const hdrs = makeHeaderMap(opts.headers);
    recordedUpstreamRequests.push({
      method: "POST",
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      authorization: hdrs.authorization || "",
    });

    if (hdrs.authorization !== `Bearer ${UPSTREAM_CREDENTIAL}`) {
      return {
        statusCode: 401,
        data: JSON.stringify({ detail: `Unauthorized ${UPSTREAM_CREDENTIAL}` }),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    }

    if (fixtureState.mode === "redirect") {
      return {
        statusCode: 302,
        data: "",
        responseOptions: { headers: { location: "http://169.254.169.254/latest/meta-data/" } },
      };
    }

    if (fixtureState.mode === "error500") {
      return {
        statusCode: 500,
        data: JSON.stringify({ detail: `Database failure with ${UPSTREAM_CREDENTIAL}` }),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    }

    const stateMatch = parsedUrl.pathname.match(/^\/tools\/([^/]+)\/state$/);
    if (stateMatch) {
      const toolId = decodeURIComponent(stateMatch[1]);
      const activateParam = parsedUrl.searchParams.get("activate");
      if (activateParam !== "true" && activateParam !== "false") {
        return {
          statusCode: 422,
          data: JSON.stringify({ detail: "Invalid activate parameter" }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      }
      const tool = fixtureState.tools.find((item) => item.id === toolId);
      if (!tool) {
        return {
          statusCode: 404,
          data: JSON.stringify({ detail: "Tool not found" }),
          responseOptions: { headers: { "content-type": "application/json" } },
        };
      }
      tool.enabled = activateParam === "true";
      tool.reachable = tool.enabled;
      return {
        statusCode: 200,
        data: JSON.stringify({
          status: "success",
          message: `Tool ${toolId} ${tool.enabled ? "activated" : "deactivated"}`,
          tool,
        }),
        responseOptions: { headers: { "content-type": "application/json" } },
      };
    }

    return {
      statusCode: 404,
      data: JSON.stringify({ detail: "Not found" }),
      responseOptions: { headers: { "content-type": "application/json" } },
    };
  }).persist();
}

beforeAll(async () => {
  const longestWeakSample = [...WEAK_SECRETS].sort((a, b) => b.length - a.length)[0];
  strongHashValue = await bcrypt.hash(STRONG_FIXTURE_INPUT, 10);
  defaultHashValue = await bcrypt.hash("123456", 10);
  weakLongHashValue = await bcrypt.hash(longestWeakSample, 10);
  validSessionCookie = await createDashboardAuthToken({ authenticated: true });
  resetFixtureState();
});

afterAll(async () => {
  Agent.prototype.dispatch = originalAgentDispatch;
  if (mockAgent) await mockAgent.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    stopBackgroundTokenRefresh();
  } catch {}
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  resetFixtureState();
  setupMockPool();
  Agent.prototype.dispatch = function dispatchThroughMock(opts, handler) {
    if (String(opts?.origin || "") === "http://127.0.0.1:14444") {
      return mockPool.dispatch(opts, handler);
    }
    return originalAgentDispatch.call(this, opts, handler);
  };

  process.env.NATIVE_MCP_ADMIN_ORIGIN = ADMIN_ORIGIN;
  delete process.env.ADMIN_ORIGIN;
  delete process.env.BASE_URL;
  delete process.env.NEXT_PUBLIC_BASE_URL;
  process.env.CONTEXTFORGE_TOKEN = UPSTREAM_CREDENTIAL;
  delete process.env.NEXT_PUBLIC_CONTEXTFORGE_TOKEN;
  delete process.env.INITIAL_PASSWORD;
  delete process.env[JWT_ENV_KEY];
  delete process.env.AUTH_COOKIE_SECURE;
  process.env.NATIVE_CONTROL_HOME = path.join(tempDataDir, "home");
  fs.rmSync(process.env.NATIVE_CONTROL_HOME, { recursive: true, force: true });
  delete process.env.NATIVE_CONTROL_STATE_PATH;
  process.env.MCP_TOOLS_REV_FILE = path.join(tempDataDir, "mcp-tools.rev");
  fs.rmSync(process.env.MCP_TOOLS_REV_FILE, { force: true });
  process.env.MCP_PRESETS_PATH = path.join(tempDataDir, "mcp-presets.json");
  fs.rmSync(process.env.MCP_PRESETS_PATH, { force: true });

  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    oidcIssuerUrl: null,
    oidcClientId: null,
    oidcClientSecret: null,
    samlEntryPoint: null,
    samlCert: null,
  });
});

afterEach(async () => {
  Agent.prototype.dispatch = originalAgentDispatch;
  if (mockAgent) {
    await mockAgent.close();
    mockAgent = null;
  }
});

describe("/api/native-mcp security and ContextForge integration", () => {
  it("lists all >50 active and inactive ContextForge tools with limit=0 and exact projection", async () => {
    fixtureState.tools = Array.from({ length: 65 }, (_, i) => ({
      id: `tool-${i + 1}`,
      name: `Tool ${i + 1}`,
      enabled: i % 2 === 0,
      owner_email: "internal@example.com",
    }));

    const res = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.tools.length, 65);
    assert.deepEqual(body.tools[0], {
      id: "tool-1",
      name: "Tool 1",
      enabled: true,
      server: "other",
      description: "",
    });
    assert.deepEqual(body.tools[1], {
      id: "tool-2",
      name: "Tool 2",
      enabled: false,
      server: "other",
      description: "",
    });
    assert.equal(recordedUpstreamRequests.length, 1);
    assert.equal(recordedUpstreamRequests[0].pathname, "/tools");
    assert.equal(recordedUpstreamRequests[0].search, "?include_inactive=true&limit=0");
  });

  it("toggles tool state via POST /tools/{id}/state?activate=... and confirms via GET", async () => {
    const res = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: { id: "tool-alpha", enabled: false },
      })
    );

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.id, "tool-alpha");
    assert.equal(body.enabled, false);
    assert.deepEqual(body.tool, {
      id: "tool-alpha",
      name: "Alpha Search",
      enabled: false,
      server: "other",
      description: "",
    });

    const confirmRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    const confirmBody = await confirmRes.json();
    assert.equal(confirmBody.tools.find((t) => t.id === "tool-alpha").enabled, false);
  });

  it("works behind custom-server.js + NextRequestAdapter listener origin with spoofed proxy isolation", async () => {
    let seenServerHeaders;
    const realServer = http.createServer(async (req, res) => {
      seenServerHeaders = req.headers;
      const proto = req.headers["x-forwarded-proto"]?.includes("https") ? "https" : "http";
      const nodeReq = new NodeNextRequest(req);
      addRequestMeta(nodeReq, "initURL", `${proto}://0.0.0.0:20128${req.url}`);
      const nextReq = NextRequestAdapter.fromNodeNextRequest(nodeReq, new AbortController().signal);
      const routeRes = await GET(nextReq);
      res.statusCode = routeRes.status;
      res.end(await routeRes.text());
    });
    await new Promise((resolve) => realServer.listen(0, "127.0.0.1", resolve));
    const port = realServer.address().port;

    let proxyHitCount = 0;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => {
        proxyHitCount += 1;
        throw new Error("globalThis.fetch proxy hook must not be used");
      };

      const proxiedRes = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            agent: false,
            host: "127.0.0.1",
            port,
            path: "/api/native-mcp",
            method: "GET",
            headers: {
              Host: "router.lan:20128",
              "X-Forwarded-Proto": "https",
              "X-Forwarded-For": "192.168.1.77",
              Cookie: `auth_token=${validSessionCookie}`,
            },
          },
          (res) => {
            let data = "";
            res.on("data", (chunk) => {
              data += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on("error", reject);
        req.end();
      });

      assert.equal(proxiedRes.status, 200);
      assert.equal(proxiedRes.body.tools.length, 2);
      assert.equal(proxyHitCount, 0);
      assert.equal(seenServerHeaders["x-9r-proto"], "https");

      const badProtoRes = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            agent: false,
            host: "127.0.0.1",
            port,
            path: "/api/native-mcp",
            method: "GET",
            headers: {
              Host: "router.lan:20128",
              "X-Forwarded-Proto": "http, https",
              "X-Forwarded-For": "192.168.1.77",
              Cookie: `auth_token=${validSessionCookie}`,
            },
          },
          (res) => {
            let data = "";
            res.on("data", (chunk) => {
              data += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
          }
        );
        req.on("error", reject);
        req.end();
      });

      assert.equal(badProtoRes.status, 403);
    } finally {
      globalThis.fetch = prevFetch;
      realServer.closeAllConnections?.();
      await new Promise((resolve) => realServer.close(resolve));
    }
  });

  it("denies plaintext requests, missing/bad peer trust tokens, and cross-origin writes", async () => {
    const plainRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        proto: "http",
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(plainRes.status, 403);

    const noPeerRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: {
          "x-9r-peer-token": "wrong",
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );
    assert.equal(noPeerRes.status, 403);

    const crossOriginPost = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: "https://evil.lan",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { id: "tool-alpha", enabled: false },
      })
    );
    assert.equal(crossOriginPost.status, 403);

    const missingOriginPost = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { id: "tool-alpha", enabled: false },
      })
    );
    assert.equal(missingOriginPost.status, 403);
    assert.equal(recordedUpstreamRequests.length, 0);
  });

  it("supports explicit :443, BASE_URL http fallback to NEXT_PUBLIC_BASE_URL, and empty Referer/Origin on GET", async () => {
    process.env.NATIVE_MCP_ADMIN_ORIGIN = "https://router.lan:443";
    const explicit443Res = await GET(
      makeTrustedRequest("/api/native-mcp", {
        host: "router.lan:443",
        headers: {
          referer: "",
          origin: "",
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );
    assert.equal(explicit443Res.status, 200);

    const nullOriginGet = await GET(
      makeTrustedRequest("/api/native-mcp", {
        host: "router.lan:443",
        headers: {
          origin: "null",
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );
    assert.equal(nullOriginGet.status, 403);

    delete process.env.NATIVE_MCP_ADMIN_ORIGIN;
    process.env.BASE_URL = "http://localhost:20128";
    process.env.NEXT_PUBLIC_BASE_URL = "https://router.lan";

    const fallbackRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        host: "router.lan",
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(fallbackRes.status, 200);

    process.env.NATIVE_MCP_ADMIN_ORIGIN = "http://router.lan:20128";
    const failClosedDedicatedRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        host: "router.lan",
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(failClosedDedicatedRes.status, 403);
  });

  it("rejects weak login settings, unmarked hashes, authMode=both bypass, and weak JWT env", async () => {
    process.env[JWT_ENV_KEY] = "";
    const emptyJwtRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(emptyJwtRes.status, 200);

    process.env[JWT_ENV_KEY] = ["short", "val"].join("-");
    const weakJwtRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(weakJwtRes.status, 401);
    delete process.env[JWT_ENV_KEY];

    await updateSettings({
      requireLogin: false,
      password: strongHashValue,
      passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    });
    assert.equal(
      (await GET(makeTrustedRequest("/api/native-mcp", { headers: { cookie: `auth_token=${validSessionCookie}` } }))).status,
      403
    );

    await updateSettings({
      requireLogin: true,
      authMode: "password",
      password: strongHashValue,
      passwordPolicyVersion: null,
    });
    assert.equal(
      (await GET(makeTrustedRequest("/api/native-mcp", { headers: { cookie: `auth_token=${validSessionCookie}` } }))).status,
      403
    );

    await updateSettings({
      requireLogin: true,
      authMode: "both",
      password: defaultHashValue,
      passwordPolicyVersion: PASSWORD_POLICY_VERSION,
      oidcIssuerUrl: "https://idp.example.com",
      oidcClientId: "client-1",
      oidcClientSecret: OIDC_FIXTURE_VALUE,
    });
    assert.equal(
      (await GET(makeTrustedRequest("/api/native-mcp", { headers: { cookie: `auth_token=${validSessionCookie}` } }))).status,
      403
    );

    await updateSettings({
      requireLogin: true,
      authMode: "password",
      password: weakLongHashValue,
      passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    });
    assert.equal(
      (await GET(makeTrustedRequest("/api/native-mcp", { headers: { cookie: `auth_token=${validSessionCookie}` } }))).status,
      403
    );

    await updateSettings({
      requireLogin: true,
      authMode: "password",
      password: strongHashValue,
      passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    });
    const weakPatchRes = await patchSettings(
      new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword: STRONG_FIXTURE_INPUT, newPassword: "short" }),
      })
    );
    assert.equal(weakPatchRes.status, 400);
  });

  it("enforces Content-Type 415, rejects dot-segment IDs, and prevents path traversal", async () => {
    const textPlainRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ id: "tool-alpha", enabled: false }),
      })
    );
    assert.equal(textPlainRes.status, 415);

    for (const badPayload of [
      { id: ".", enabled: true },
      { id: "..", enabled: true },
      { id: "tool-alpha/../../admin", enabled: true },
      { id: "tool-alpha", enabled: "true" },
      { id: "tool-alpha", enabled: false, extra: 1 },
    ]) {
      const badRes = await POST(
        makeTrustedRequest("/api/native-mcp", {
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
    assert.equal(recordedUpstreamRequests.length, 0);
  });

  it("rejects upstream redirects, sanitizes upstream 500 leaks, and returns 504 on TimeoutError", async () => {
    fixtureState.mode = "redirect";
    const redirRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(redirRes.status, 502);

    fixtureState.mode = "error500";
    const errRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(errRes.status, 502);
    const errText = await errRes.text();
    assert.equal(errText.includes(UPSTREAM_CREDENTIAL), false);

    Agent.prototype.dispatch = function timeoutDispatch(_opts, handler) {
      const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      handler.onError?.(err);
      return false;
    };
    const timeoutRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(timeoutRes.status, 504);
  });

  it("uses trusted peer proto for Secure cookies and rejects spoofed X-Forwarded-Proto", async () => {
    const trustedHttpsReq = new Request("http://0.0.0.0:20128/login", {
      headers: {
        "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
        "x-9r-proto": "https",
      },
    });
    assert.equal(shouldUseSecureCookie(trustedHttpsReq), true);

    const spoofedNoPeerReq = new Request("http://0.0.0.0:20128/login", {
      headers: {
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(shouldUseSecureCookie(spoofedNoPeerReq), false);
  });

  it("allows direct loopback HTTP when no HTTPS origin is configured and blocks LAN/proxied HTTP", async () => {
    delete process.env.NATIVE_MCP_ADMIN_ORIGIN;
    delete process.env.ADMIN_ORIGIN;
    process.env.BASE_URL = "http://localhost:20128";
    process.env.PORT = "20128";

    const localGetRes = await GET(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "::ffff:127.0.0.1",
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );
    assert.equal(localGetRes.status, 200);

    const localPostRes = await POST(
      new Request("http://127.0.0.1:20128/api/native-mcp", {
        method: "POST",
        headers: {
          host: "127.0.0.1:20128",
          origin: "http://127.0.0.1:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "tool-alpha", enabled: false }),
      })
    );
    assert.equal(localPostRes.status, 200);

    const lanHttpRes = await GET(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "192.168.1.50",
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );
    assert.equal(lanHttpRes.status, 403);

    const proxiedHttpRes = await GET(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          "x-9r-via-proxy": "1",
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );
    assert.equal(proxiedHttpRes.status, 403);

    const crossPortPostRes = await POST(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "POST",
        headers: {
          host: "localhost:20128",
          origin: "http://localhost:3000",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "tool-alpha", enabled: true }),
      })
    );
    assert.equal(crossPortPostRes.status, 403);
  });

  it("allows unauthenticated direct loopback HTTP when requireLogin=false while still blocking LAN, proxy, and CSRF", async () => {
    delete process.env.NATIVE_MCP_ADMIN_ORIGIN;
    delete process.env.ADMIN_ORIGIN;
    delete process.env.BASE_URL;
    delete process.env.NEXT_PUBLIC_BASE_URL;
    process.env.PORT = "20128";
    await updateSettings({ requireLogin: false });

    const localGetRes = await GET(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          "sec-fetch-site": "same-origin",
        },
      })
    );
    assert.equal(localGetRes.status, 200);

    const localPostRes = await POST(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "POST",
        headers: {
          host: "localhost:20128",
          origin: "http://localhost:20128",
          "sec-fetch-site": "same-origin",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "tool-alpha", enabled: false }),
      })
    );
    assert.equal(localPostRes.status, 200);

    const lanRes = await GET(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "GET",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "192.168.100.25",
        },
      })
    );
    assert.equal(lanRes.status, 403);

    const proxiedRes = await GET(
      new Request("http://localhost:20128/api/native-mcp", {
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
    assert.equal(proxiedRes.status, 403);

    const crossSiteGetRes = await GET(
      new Request("http://localhost:20128/api/native-mcp", {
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

    const missingOriginPostRes = await POST(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "POST",
        headers: {
          host: "localhost:20128",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "tool-alpha", enabled: true }),
      })
    );
    assert.equal(missingOriginPostRes.status, 403);

    const evilOriginPostRes = await POST(
      new Request("http://localhost:20128/api/native-mcp", {
        method: "POST",
        headers: {
          host: "localhost:20128",
          origin: "https://evil.example",
          "x-9r-proto": "http",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
          "x-9r-real-ip": "127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "tool-alpha", enabled: true }),
      })
    );
    assert.equal(evilOriginPostRes.status, 403);
  });

  it("normalizes server and truncated description fields from upstream tool metadata", async () => {
    const longDesc = "x".repeat(220);
    fixtureState.tools = [
      {
        id: "tool-1",
        name: "Tool 1",
        enabled: true,
        gatewaySlug: " GitHub-MCP ",
        description: `  ${longDesc}  `,
      },
      {
        id: "tool-2",
        name: "Tool 2",
        enabled: false,
        gatewayName: "Filesystem",
        originalDescription: "  Read local files  ",
      },
      {
        id: "tool-3",
        name: "Tool 3",
        enabled: true,
        federationSource: "ContextForge-Peer",
      },
    ];

    const res = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.tools[0].server, "github-mcp");
    assert.equal(body.tools[0].description.length, 180);
    assert.equal(body.tools[1].server, "filesystem");
    assert.equal(body.tools[1].description, "Read local files");
    assert.equal(body.tools[2].server, "contextforge-peer");
    assert.equal(body.tools[2].description, "");
  });

  it("toggles multiple tools in a batch POST and validates batch payload constraints", async () => {
    fixtureState.tools = Array.from({ length: 12 }, (_, i) => ({
      id: `batch-tool-${i + 1}`,
      name: `Batch Tool ${i + 1}`,
      enabled: false,
      gatewaySlug: "batch-srv",
    }));

    const batchIds = fixtureState.tools.map((t) => t.id);
    const batchRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { ids: batchIds, enabled: true },
      })
    );

    assert.equal(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.equal(batchBody.enabled, true);
    assert.equal(batchBody.updated.length, 12);
    assert.deepEqual(batchBody.failed, []);
    assert.equal(batchBody.updated.every((t) => t.enabled === true && t.server === "batch-srv"), true);

    const tooManyIds = Array.from({ length: 251 }, (_, i) => `tool-${i + 1}`);
    for (const badBatch of [
      { ids: [], enabled: true },
      { ids: tooManyIds, enabled: true },
      { ids: ["batch-tool-1", ".."], enabled: true },
      { ids: ["batch-tool-1", "batch-tool-2/../../admin"], enabled: true },
      { ids: ["batch-tool-1", "batch-tool-1"], enabled: true },
      { ids: ["batch-tool-1"], enabled: true, extra: "nope" },
    ]) {
      const badRes = await POST(
        makeTrustedRequest("/api/native-mcp", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: badBatch,
        })
      );
      assert.equal(badRes.status, 400);
    }

    const crossOriginBatchRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: "https://evil.lan",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { ids: ["batch-tool-1"], enabled: false },
      })
    );
    assert.equal(crossOriginBatchRes.status, 403);

    const allFailRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { ids: ["missing-tool-1", "missing-tool-2"], enabled: true },
      })
    );
    assert.equal(allFailRes.status, 502);
  });

  it("updates MCP_TOOLS_REV_FILE on successful single and batch POSTs and ignores GET or rejected POSTs", async () => {
    const revFile = process.env.MCP_TOOLS_REV_FILE;
    assert.equal(fs.existsSync(revFile), false);

    const getRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(getRes.status, 200);
    assert.equal(fs.existsSync(revFile), false);

    const forbiddenPost = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: "https://evil.lan",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { id: "tool-alpha", enabled: false },
      })
    );
    assert.equal(forbiddenPost.status, 403);
    assert.equal(fs.existsSync(revFile), false);

    const badPayloadPost = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { id: "tool-alpha", enabled: "false" },
      })
    );
    assert.equal(badPayloadPost.status, 400);
    assert.equal(fs.existsSync(revFile), false);

    const singleRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { id: "tool-alpha", enabled: false },
      })
    );
    assert.equal(singleRes.status, 200);
    assert.equal(fs.existsSync(revFile), true);
    const firstRevRaw = fs.readFileSync(revFile, "utf8");
    const firstRevLines = firstRevRaw.trim().split("\n");
    assert.equal(firstRevLines.length, 1);
    const firstRev = JSON.parse(firstRevLines[0]);
    assert.ok(firstRev.toolsRev > 0);
    assert.equal(firstRev.modeRev, 0);
    assert.equal(firstRev.rev, firstRev.toolsRev);
    assert.equal(firstRev.event, "notifications/tools/list_changed");

    await new Promise((resolve) => setTimeout(resolve, 5));

    const batchRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { ids: ["tool-alpha", "tool-beta"], enabled: true },
      })
    );
    assert.equal(batchRes.status, 200);
    const secondRevRaw = fs.readFileSync(revFile, "utf8");
    const secondRevLines = secondRevRaw.trim().split("\n");
    assert.equal(secondRevLines.length, 1);
    const secondRev = JSON.parse(secondRevLines[0]);
    assert.ok(secondRev.toolsRev > firstRev.toolsRev);
    assert.ok(secondRev.rev > firstRev.rev);
  });

  it("saves, lists, validates, and deletes custom MCP presets with 0600 file mode", async () => {
    const emptyGet = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(emptyGet.status, 200);
    const emptyBody = await emptyGet.json();
    assert.deepEqual(emptyBody.customPresets, []);

    const saveRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: {
          action: "preset.save",
          name: "My Dev Stack",
          servers: ["github-mcp", "filesystem"],
        },
      })
    );
    assert.equal(saveRes.status, 200);
    const saveBody = await saveRes.json();
    assert.deepEqual(saveBody.customPresets, [
      {
        id: "my-dev-stack",
        label: "My Dev Stack",
        servers: ["github-mcp", "filesystem"],
      },
    ]);

    const stat = fs.statSync(process.env.MCP_PRESETS_PATH);
    assert.equal(stat.mode & 0o777, 0o600);

    const getWithPreset = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(getWithPreset.status, 200);
    const getWithPresetBody = await getWithPreset.json();
    assert.deepEqual(getWithPresetBody.customPresets, saveBody.customPresets);

    for (const reservedName of ["all", "Code", "hardware", "research", "web", "minimal"]) {
      const reservedRes = await POST(
        makeTrustedRequest("/api/native-mcp", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: {
            action: "preset.save",
            name: reservedName,
            servers: ["github-mcp"],
          },
        })
      );
      assert.equal(reservedRes.status, 400);
    }

    for (const extraPayload of [
      { action: "preset.save", name: "Valid Name", servers: ["github-mcp"], extra: true },
      { action: "preset.delete", id: "my-dev-stack", extra: true },
      { action: "preset.unknown", id: "my-dev-stack" },
    ]) {
      const extraRes = await POST(
        makeTrustedRequest("/api/native-mcp", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: extraPayload,
        })
      );
      assert.equal(extraRes.status, 400);
    }

    const delRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: {
          action: "preset.delete",
          id: "my-dev-stack",
        },
      })
    );
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.deepEqual(delBody.customPresets, []);

    const repeatDelRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: {
          action: "preset.delete",
          id: "my-dev-stack",
        },
      })
    );
    assert.equal(repeatDelRes.status, 404);
  });

  it("reads localRegistry with redacted args and envKeys only, and toggles server with .bak, 0600, control-state, and rev event", async () => {
    const homeDir = process.env.NATIVE_CONTROL_HOME;
    const routerDir = path.join(homeDir, ".9router");
    const geminiConfigDir = path.join(homeDir, ".gemini", "config");
    fs.mkdirSync(routerDir, { recursive: true });
    fs.mkdirSync(geminiConfigDir, { recursive: true });

    const serversPath = path.join(routerDir, "mcp-servers.json");
    const profilesPath = path.join(geminiConfigDir, "mcp.profiles.json");
    const controlStatePath = path.join(routerDir, "control-state.json");
    const secretArgToken = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
    const secretEnvVal = `fixture-env-${crypto.randomUUID()}`;

    fs.writeFileSync(
      serversPath,
      JSON.stringify({
        version: 1,
        servers: {
          obsidian: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "obsidian-mcp", `--token=${secretArgToken}`],
            env: {
              OBSIDIAN_API_KEY: secretEnvVal,
              NODE_OPTIONS: "--max-old-space-size=512",
            },
          },
          context7: {
            transport: "http",
            url: "https://mcp.context7.com/mcp",
            disabled: true,
          },
        },
      }, null, 2),
      { mode: 0o600 }
    );

    fs.writeFileSync(
      profilesPath,
      JSON.stringify({
        schema: "v1",
        profiles: {
          core: ["obsidian"],
          full: "*",
        },
      }, null, 2)
    );

    fs.writeFileSync(
      controlStatePath,
      JSON.stringify({
        activeMode: "code",
        activeMcpServers: ["obsidian", "context7"],
      }, null, 2),
      { mode: 0o600 }
    );

    const getRes = await GET(
      makeTrustedRequest("/api/native-mcp", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(getRes.status, 200);
    const getText = await getRes.text();
    assert.equal(getText.includes(secretArgToken), false);
    assert.equal(getText.includes(secretEnvVal), false);

    const getBody = JSON.parse(getText);
    assert.deepEqual(getBody.localRegistry.profiles, {
      core: ["obsidian"],
      full: "*",
    });
    const obsidianEntry = getBody.localRegistry.servers.find((s) => s.name === "obsidian");
    assert.ok(obsidianEntry);
    assert.equal(obsidianEntry.command, "npx");
    assert.equal(obsidianEntry.enabled, true);
    assert.deepEqual(obsidianEntry.envKeys, ["OBSIDIAN_API_KEY", "NODE_OPTIONS"]);
    assert.equal(obsidianEntry.args[2].includes(secretArgToken), false);

    const context7Entry = getBody.localRegistry.servers.find((s) => s.name === "context7");
    assert.ok(context7Entry);
    assert.equal(context7Entry.command, "");
    assert.deepEqual(context7Entry.args, []);
    assert.equal(context7Entry.enabled, false);
    assert.deepEqual(context7Entry.envKeys, []);

    const forbiddenToggle = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: "https://evil.lan",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "registry.toggleServer", serverName: "obsidian", enabled: false },
      })
    );
    assert.equal(forbiddenToggle.status, 403);

    for (const badToggle of [
      { action: "registry.toggleServer", serverName: "../etc/passwd", enabled: false },
      { action: "registry.toggleServer", serverName: "obsidian", enabled: "false" },
      { action: "registry.toggleServer", serverName: "obsidian", enabled: false, extra: 1 },
    ]) {
      const badRes = await POST(
        makeTrustedRequest("/api/native-mcp", {
          method: "POST",
          headers: {
            origin: ADMIN_ORIGIN,
            cookie: `auth_token=${validSessionCookie}`,
            "content-type": "application/json",
          },
          body: badToggle,
        })
      );
      assert.equal(badRes.status, 400);
    }

    const missingRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "registry.toggleServer", serverName: "nonexistent-srv", enabled: false },
      })
    );
    assert.equal(missingRes.status, 404);

    const disableRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "registry.toggleServer", serverName: "obsidian", enabled: false },
      })
    );
    assert.equal(disableRes.status, 200);
    const disableBody = await disableRes.json();
    assert.equal(disableBody.serverName, "obsidian");
    assert.equal(disableBody.enabled, false);
    assert.equal(disableBody.localRegistry.servers.find((s) => s.name === "obsidian").enabled, false);

    assert.equal(fs.existsSync(`${serversPath}.bak`), true);
    assert.equal(fs.statSync(serversPath).mode & 0o777, 0o600);
    const updatedServers = JSON.parse(fs.readFileSync(serversPath, "utf8"));
    assert.equal(updatedServers.servers.obsidian.disabled, true);

    const updatedControl = JSON.parse(fs.readFileSync(controlStatePath, "utf8"));
    assert.deepEqual(updatedControl.activeMcpServers, ["context7"]);

    const revLinesAfterDisable = fs.readFileSync(process.env.MCP_TOOLS_REV_FILE, "utf8").trim().split("\n");
    assert.equal(revLinesAfterDisable.length, 1);
    const revEvent1 = JSON.parse(revLinesAfterDisable[0]);
    assert.equal(revEvent1.event, "notifications/tools/list_changed");
    assert.equal(revEvent1.server, "obsidian");
    assert.equal(typeof revEvent1.rev, "number");

    const enableRes = await POST(
      makeTrustedRequest("/api/native-mcp", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "registry.toggleServer", serverName: "obsidian", enabled: true },
      })
    );
    assert.equal(enableRes.status, 200);
    const reenabledServers = JSON.parse(fs.readFileSync(serversPath, "utf8"));
    assert.equal(reenabledServers.servers.obsidian.disabled, false);
    const reenabledControl = JSON.parse(fs.readFileSync(controlStatePath, "utf8"));
    assert.deepEqual(reenabledControl.activeMcpServers, ["context7", "obsidian"]);

    const revLinesAfterEnable = fs.readFileSync(process.env.MCP_TOOLS_REV_FILE, "utf8").trim().split("\n");
    assert.equal(revLinesAfterEnable.length, 1);
    const revEvent2 = JSON.parse(revLinesAfterEnable[0]);
    assert.equal(revEvent2.event, "notifications/tools/list_changed");
    assert.equal(revEvent2.server, "obsidian");
    assert.ok(revEvent2.toolsRev > revEvent1.toolsRev);
    assert.ok(revEvent2.rev > revEvent1.rev);
  });
});
