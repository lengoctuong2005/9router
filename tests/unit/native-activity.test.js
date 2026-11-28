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

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-activity-db-"));
const tempActivityDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-native-activity-log-"));
const tempActivityPath = path.join(tempActivityDir, "activity.jsonl");
process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_ACTIVITY_PATH = tempActivityPath;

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
const { GET, POST } = await import("../../src/app/api/native-activity/route.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;
const SECRET_SK = `sk-test-${crypto.randomUUID().replace(/-/g, "")}`;
const SECRET_GHP = `ghp_${crypto.randomUUID().replace(/-/g, "")}`;
const SECRET_GH_PAT = `github_pat_${crypto.randomUUID().replace(/-/g, "")}`;
const SECRET_JWT = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from("payload-fixture").toString("base64url")}.sig12345`;
const SECRET_BEARER = `Bearer ${crypto.randomUUID()}`;
const SECRET_PASSWORD = `pass-${crypto.randomUUID()}`;

let strongHashValue;
let validSessionCookie;

function writeActivityFixtures(lines) {
  fs.writeFileSync(tempActivityPath, `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`, {
    mode: 0o644,
  });
}

function makeTrustedHttpsRequest(urlPath = "/api/native-activity", { method = "GET", headers = {}, body } = {}) {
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

function makeLanProxyHttpRequest(urlPath = "/api/native-activity", { method = "GET", headers = {} } = {}) {
  const reqHeaders = new Headers({
    host: "192.168.1.10:20128",
    "x-9r-proto": "http",
    "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
    "x-9r-real-ip": "192.168.1.50",
    "x-9r-via-proxy": "1",
    ...headers,
  });
  return new Request(`http://192.168.1.10:20128${urlPath}`, { method, headers: reqHeaders });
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
  fs.rmSync(tempActivityDir, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env.NATIVE_ACTIVITY_PATH = tempActivityPath;
  process.env.NATIVE_ACTIVITY_ADMIN_ORIGIN = ADMIN_ORIGIN;
  delete process.env.ADMIN_ORIGIN;
  delete process.env.BASE_URL;
  delete process.env.NEXT_PUBLIC_BASE_URL;
  process.env.PORT = "20128";

  writeActivityFixtures([
    {
      id: "evt-1",
      ts: "2026-11-27T10:00:00.000Z",
      kind: "cmd",
      source: "claude",
      name: "Bash",
      server: "",
      status: "ok",
      durationMs: 120,
      detail: `git status with ${SECRET_SK} and ${SECRET_GHP}`,
    },
    {
      id: "evt-2",
      ts: "2026-11-27T10:01:00.000Z",
      kind: "mcp",
      source: "hermes",
      name: "kicad_drc",
      server: "kicad-mcp",
      status: "blocked",
      durationMs: 40,
      detail: `kicad board check blocked ${SECRET_GH_PAT} ${SECRET_JWT}`,
    },
    {
      id: "evt-3",
      ts: "2026-11-27T10:02:00.000Z",
      kind: "mcp",
      source: "claude",
      name: "kicad_erc",
      server: "kicad-mcp",
      status: "blocked",
      durationMs: 60,
      detail: `kicad schematic check ${SECRET_BEARER} password=${SECRET_PASSWORD}`,
    },
    "{malformed-json-line",
    {
      id: "evt-4",
      ts: "2026-11-27T10:03:00.000Z",
      kind: "mcp",
      source: "claude",
      name: "kicad_erc",
      server: "kicad-mcp",
      status: "blocked",
      durationMs: 80,
      detail: "kicad second erc check",
    },
    {
      id: "evt-5",
      ts: "2026-11-27T10:04:00.000Z",
      kind: "edit",
      source: "codex",
      name: "Edit",
      server: "",
      status: "error",
      durationMs: 200,
      detail: "failed write api_key=supersecretvalue123",
    },
  ]);

  await updateSettings({
    requireLogin: true,
    authMode: "password",
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
  });
});

describe("/api/native-activity", () => {
  it("returns summary, topTools, bySource, newest-first events, and redacts secrets in detail", async () => {
    const res = await GET(
      makeTrustedHttpsRequest("/api/native-activity", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const rawText = await res.text();
    assert.equal(rawText.includes(SECRET_SK), false);
    assert.equal(rawText.includes(SECRET_GHP), false);
    assert.equal(rawText.includes(SECRET_GH_PAT), false);
    assert.equal(rawText.includes(SECRET_JWT), false);
    assert.equal(rawText.includes(SECRET_BEARER), false);
    assert.equal(rawText.includes(SECRET_PASSWORD), false);
    assert.equal(rawText.includes("supersecretvalue123"), false);

    const body = JSON.parse(rawText);
    assert.equal(body.totalMatched, 5);
    assert.deepEqual(
      body.events.map((e) => e.id),
      ["evt-5", "evt-4", "evt-3", "evt-2", "evt-1"]
    );
    assert.deepEqual(body.summary, {
      total: 5,
      mcp: 3,
      cmd: 1,
      edit: 1,
      guard: 0,
      ok: 1,
      error: 1,
      blocked: 3,
      avgDurationMs: 100,
    });
    assert.equal(body.topTools[0].name, "kicad_erc");
    assert.equal(body.topTools[0].count, 2);
    assert.equal(body.bySource[0].source, "claude");
    assert.equal(body.bySource[0].count, 3);
  });

  it("filters events accurately while preserving global summary", async () => {
    const res = await GET(
      makeTrustedHttpsRequest("/api/native-activity?kind=mcp&status=blocked&q=kicad&limit=2", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.totalMatched, 3);
    assert.equal(body.events.length, 2);
    assert.deepEqual(
      body.events.map((e) => e.id),
      ["evt-4", "evt-3"]
    );
    assert.equal(body.summary.total, 5);
    assert.equal(body.summary.blocked, 3);
  });

  it("clears activity file on POST activity.clear and preserves 0600 mode", async () => {
    const res = await POST(
      makeTrustedHttpsRequest("/api/native-activity", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "activity.clear" },
      })
    );

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.events.length, 0);
    assert.equal(body.totalMatched, 0);
    assert.equal(body.summary.total, 0);
    assert.equal(fs.readFileSync(tempActivityPath, "utf8"), "");
    assert.equal(fs.statSync(tempActivityPath).mode & 0o777, 0o600);
  });

  it("enforces auth, origin, content-type, and strict payload boundaries", async () => {
    const unauthRes = await GET(makeTrustedHttpsRequest("/api/native-activity"));
    assert.equal(unauthRes.status, 401);

    delete process.env.NATIVE_ACTIVITY_ADMIN_ORIGIN;
    const lanRes = await GET(
      makeLanProxyHttpRequest("/api/native-activity", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(lanRes.status, 403);

    process.env.NATIVE_ACTIVITY_ADMIN_ORIGIN = ADMIN_ORIGIN;

    const missingOriginRes = await POST(
      makeTrustedHttpsRequest("/api/native-activity", {
        method: "POST",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "activity.clear" },
      })
    );
    assert.equal(missingOriginRes.status, 403);

    const badOriginRes = await POST(
      makeTrustedHttpsRequest("/api/native-activity", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "activity.clear" },
      })
    );
    assert.equal(badOriginRes.status, 403);

    const wrongTypeRes = await POST(
      makeTrustedHttpsRequest("/api/native-activity", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ action: "activity.clear" }),
      })
    );
    assert.equal(wrongTypeRes.status, 415);

    const extraKeyRes = await POST(
      makeTrustedHttpsRequest("/api/native-activity", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "activity.clear", extra: true },
      })
    );
    assert.equal(extraKeyRes.status, 400);

    const unknownActionRes = await POST(
      makeTrustedHttpsRequest("/api/native-activity", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { action: "activity.drop" },
      })
    );
    assert.equal(unknownActionRes.status, 400);
  });
});
