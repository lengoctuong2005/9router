import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { SignJWT } from "jose";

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

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-guard-home-"));
const tempDataDir = path.join(tempHome, ".9router");
fs.mkdirSync(tempDataDir, { recursive: true });
process.env.HOME = tempHome;
process.env.DATA_DIR = tempDataDir;
process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = crypto.randomBytes(16).toString("hex");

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
  return nextResolve(specifier, context);
}
`;
  register(`data:text/javascript,${encodeURIComponent(loaderCode)}`);
}

const { proxy } = await import("@/dashboardGuard.js");
const { GET: getStats } = await import("@/app/api/usage/stats/route.js");
const { GET: getRequestLogs } = await import("@/app/api/usage/request-logs/route.js");
const { updateSettings, createProviderConnection } = await import("@/lib/localDb");
const { saveRequestUsage, trackPendingRequest } = await import("@/lib/usageDb");

async function mintAuthToken() {
  return await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
}

function makeRequest(pathname, { method = "GET", headers = {}, authToken = null } = {}) {
  const merged = new Headers(headers);
  if (authToken) merged.set("cookie", `auth_token=${authToken}`);
  const fullUrl = `http://127.0.0.1:20128${pathname}`;
  const urlObj = new URL(fullUrl);
  return {
    method,
    url: fullUrl,
    nextUrl: { pathname: urlObj.pathname, searchParams: urlObj.searchParams },
    headers: merged,
    cookies: {
      get: (name) => (name === "auth_token" && authToken ? { value: authToken } : undefined),
    },
  };
}

function localHeaders(extra = {}) {
  return {
    host: "127.0.0.1:20128",
    "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
    "x-9r-real-ip": "127.0.0.1",
    ...extra,
  };
}

describe("local read-only usage guard and redaction", () => {
  let validToken;
  let connId;
  const fixtureApiKey = `fixture-${crypto.randomBytes(16).toString("hex")}`;

  beforeAll(async () => {
    await updateSettings({ requireLogin: true });
    validToken = await mintAuthToken();
    const conn = await createProviderConnection({
      provider: "agy",
      authType: "oauth",
      email: "owner@private.example",
      name: "owner@private.example",
      isActive: true,
    });
    connId = conn.id;
    const baseMs = Date.now();
    for (let i = 0; i < 25; i += 1) {
      await saveRequestUsage({
        timestamp: new Date(baseMs - i * 1000).toISOString(),
        provider: "agy",
        model: "gemini-4-neon",
        connectionId: conn.id,
        apiKey: fixtureApiKey,
        tokens: { prompt_tokens: 100, completion_tokens: 50, cached_tokens: 10 },
        status: "ok",
      });
    }
  });

  afterAll(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("allows unauthenticated local non-browser GET on /api/usage/stats and /api/usage/request-logs", async () => {
    const r1 = await proxy(makeRequest("/api/usage/stats?period=today", { headers: localHeaders() }));
    const r2 = await proxy(makeRequest("/api/usage/request-logs?limit=8", { headers: localHeaders() }));
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
  });

  it("blocks non-GET, other usage paths, remote IP, proxy hops, DNS rebinding, and browser headers when unauthenticated", async () => {
    const cases = [
      makeRequest("/api/usage/stats", { method: "POST", headers: localHeaders() }),
      makeRequest("/api/usage/history", { headers: localHeaders() }),
      makeRequest("/api/usage/call-logs", { headers: localHeaders() }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ "x-9r-real-ip": "192.168.1.50" }) }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ "x-9r-via-proxy": "1" }) }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ host: "evil.example:20128" }) }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ origin: "https://evil.example" }) }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ origin: "http://localhost:3000" }) }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ "sec-fetch-site": "cross-site" }) }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ "sec-fetch-site": "same-origin" }) }),
      makeRequest("/api/usage/stats", { headers: localHeaders({ referer: "https://evil.example/" }) }),
    ];

    for (const req of cases) {
      const res = await proxy(req);
      assert.equal(res.status, 401);
    }
  });

  it("allows authenticated browser requests with Origin and Sec-Fetch-Site", async () => {
    const req = makeRequest("/api/usage/stats?period=today", {
      headers: localHeaders({ origin: "http://127.0.0.1:20128", "sec-fetch-site": "same-origin" }),
      authToken: validToken,
    });
    const res = await proxy(req);
    assert.equal(res.status, 200);
  });

  it("strips byApiKey, byAccount, pending.byAccount, and active request email domain for unauthenticated /api/usage/stats", async () => {
    trackPendingRequest("gemini-4-neon", "agy", connId, true);
    try {
      const unauthRes = await getStats(makeRequest("/api/usage/stats?period=today", { headers: localHeaders() }));
      assert.equal(unauthRes.status, 200);
      assert.equal(unauthRes.headers.get("cache-control"), "no-store");
      const unauthBody = await unauthRes.json();
      assert.deepEqual(unauthBody.byApiKey, {});
      assert.deepEqual(unauthBody.byAccount, {});
      assert.deepEqual(unauthBody.pending.byAccount, {});
      assert.equal(unauthBody.activeRequests[0]?.account, "owner");
      assert.ok(unauthBody.totalRequests >= 25);
      assert.ok(!JSON.stringify(unauthBody).includes(fixtureApiKey));
      assert.ok(!JSON.stringify(unauthBody).includes("private.example"));

      const authRes = await getStats(makeRequest("/api/usage/stats?period=today", {
        headers: localHeaders(),
        authToken: validToken,
      }));
      assert.equal(authRes.status, 200);
      const authBody = await authRes.json();
      assert.ok(Object.keys(authBody.byApiKey).length > 0);
      assert.ok(Object.keys(authBody.byAccount).length > 0);
      assert.equal(authBody.activeRequests[0]?.account, "owner@private.example");
    } finally {
      trackPendingRequest("gemini-4-neon", "agy", connId, false);
    }
  });

  it("caps limit and strips email domains on unauthenticated /api/usage/request-logs", async () => {
    const unauthRes = await getRequestLogs(makeRequest("/api/usage/request-logs?limit=99", { headers: localHeaders() }));
    assert.equal(unauthRes.status, 200);
    const unauthLogs = await unauthRes.json();
    assert.ok(Array.isArray(unauthLogs));
    assert.equal(unauthLogs.length, 20);
    assert.ok(unauthLogs.every((line) => !line.includes("private.example")));
    assert.ok(unauthLogs[0].includes("| owner |"));

    const defaultLimitRes = await getRequestLogs(makeRequest("/api/usage/request-logs", { headers: localHeaders() }));
    const defaultLogs = await defaultLimitRes.json();
    assert.equal(defaultLogs.length, 8);

    const authRes = await getRequestLogs(makeRequest("/api/usage/request-logs?limit=8", {
      headers: localHeaders(),
      authToken: validToken,
    }));
    const authLogs = await authRes.json();
    assert.equal(authLogs.length, 25);
    assert.ok(authLogs[0].includes("owner@private.example"));
  });
});
