import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-measure-db-"));
const tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-measure-home-"));
const tempMeasurementsPath = path.join(tempHomeDir, ".9router", "token-measurements.jsonl");

const ADMIN_ORIGIN = "https://router.lan:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;

process.env.DATA_DIR = tempDataDir;
process.env.NATIVE_CONTROL_HOME = tempHomeDir;
process.env.TOKEN_MEASUREMENTS_PATH = tempMeasurementsPath;
process.env.JWT_SECRET = `jwt-secret-${crypto.randomUUID()}-strong-key`;
process.env.ADMIN_ORIGIN = ADMIN_ORIGIN;
process.env.PORT = "20128";

const require = createRequire(import.meta.url);
require("../../custom-server.js");

const { updateSettings } = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("../../src/lib/auth/dashboardSession.js");
const { GET } = await import("../../src/app/api/native-activity/measurements/route.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");

const {
  FIXED_PROMPTS,
  appendMeasurementRecord,
  estTokensFromBytes,
  estTokensFromText,
  measureClaudeStatic,
  measureGeminiStatic,
  measureStaticTokens,
  parseCliArgs,
  parseFrontmatter,
  probeNativeGuidePrompts,
  runMeasurement,
} = await import("../../scripts/measure-hub-tokens.mjs");

let strongHashValue;
let validSessionCookie;

function makeTrustedHttpsRequest(urlPath = "/api/native-activity/measurements", { headers = {} } = {}) {
  const reqHeaders = new Headers({
    host: "router.lan:20128",
    "x-9r-proto": "https",
    "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
    "x-9r-real-ip": "192.168.1.50",
    "x-9r-via-proxy": "1",
    ...headers,
  });
  return new Request(`https://0.0.0.0:20128${urlPath}`, { method: "GET", headers: reqHeaders });
}

function writeFixtureFile(baseDir, relPath, content) {
  const fullPath = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  return Buffer.byteLength(content, "utf8");
}

describe("measure-hub-tokens", () => {
  let fixtureHome;

  beforeAll(async () => {
    strongHashValue = await bcrypt.hash(STRONG_FIXTURE_INPUT, 10);
    await updateSettings({
      requireLogin: true,
      authMode: "password",
      password: strongHashValue,
      passwordPolicyVersion: PASSWORD_POLICY_VERSION,
    });
    const token = await createDashboardAuthToken({ authenticated: true });
    validSessionCookie = `auth_token=${token}`;

    fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-measure-fixture-"));
    writeFixtureFile(fixtureHome, ".claude/CLAUDE.md", "Always read FAVORITES.md before coding.\n");
    writeFixtureFile(fixtureHome, ".claude/FAVORITES.md", "prefer_esm=true\n");
    writeFixtureFile(fixtureHome, ".claude/rules/core.md", "Rule content 12345678");
    writeFixtureFile(
      fixtureHome,
      ".claude/agents_active/reviewer.md",
      "---\nname: reviewer\ndescription: code review\n---\nLong body that should not be counted in frontmatter.\n"
    );

    writeFixtureFile(fixtureHome, ".gemini/GEMINI.md", "Gemini root instructions.\n");
    writeFixtureFile(
      fixtureHome,
      ".gemini/rules/00_core.md",
      "---\ntrigger: always_on\n---\nCore always-on rule.\n"
    );
    writeFixtureFile(
      fixtureHome,
      ".gemini/rules/10_ref.md",
      "---\ntrigger: manual\n---\nReference rule content.\n"
    );
    writeFixtureFile(
      fixtureHome,
      ".gemini/rules/20_plain.md",
      "Plain rule without frontmatter.\n"
    );
  });

  beforeEach(() => {
    try {
      fs.rmSync(tempMeasurementsPath, { force: true });
    } catch {}
  });

  afterAll(() => {
    stopBackgroundTokenRefresh?.();
    fs.rmSync(tempDataDir, { recursive: true, force: true });
    fs.rmSync(tempHomeDir, { recursive: true, force: true });
    fs.rmSync(fixtureHome, { recursive: true, force: true });
  });

  it("estimates tokens from bytes and text using ceil(bytes / 4)", () => {
    assert.equal(estTokensFromBytes(0), 0);
    assert.equal(estTokensFromBytes(-5), 0);
    assert.equal(estTokensFromBytes(1), 1);
    assert.equal(estTokensFromBytes(4), 1);
    assert.equal(estTokensFromBytes(5), 2);
    assert.equal(estTokensFromText("abcd"), 1);
    assert.equal(estTokensFromText("abcde"), 2);
  });

  it("parses frontmatter trigger and byte size", () => {
    const parsed = parseFrontmatter("---\ntrigger: always_on\nname: test\n---\nBody text");
    assert.equal(parsed.hasFrontmatter, true);
    assert.equal(parsed.trigger, "always_on");
    assert.equal(parsed.data.name, "test");
    assert.ok(parsed.rawBytes > 0);

    const plain = parseFrontmatter("No frontmatter here");
    assert.equal(plain.hasFrontmatter, false);
    assert.equal(plain.rawBytes, 0);
    assert.equal(plain.trigger, "");
  });

  it("measures Claude and Gemini static always-loaded tokens from fixture directory", () => {
    const claude = measureClaudeStatic(path.join(fixtureHome, ".claude"));
    assert.equal(claude.favoritesReferenced, true);
    assert.equal(claude.rulesCount, 1);
    assert.equal(claude.agentsCount, 1);
    assert.ok(claude.favoritesTokens > 0);
    assert.ok(claude.agentsTokens > 0);
    assert.equal(
      claude.totalAlwaysLoadedTokens,
      claude.claudeMdTokens + claude.rulesTokens + claude.favoritesTokens + claude.agentsTokens
    );

    const gemini = measureGeminiStatic(path.join(fixtureHome, ".gemini"));
    assert.equal(gemini.alwaysOnRulesCount, 1);
    assert.equal(gemini.otherRulesCount, 2);
    assert.equal(gemini.totalAlwaysLoadedTokens, gemini.geminiMdTokens + gemini.alwaysOnRulesTokens);
    assert.equal(gemini.totalAllRulesTokens, gemini.alwaysOnRulesTokens + gemini.otherRulesTokens);

    const combined = measureStaticTokens(fixtureHome);
    assert.equal(
      combined.totalAlwaysLoadedTokens,
      claude.totalAlwaysLoadedTokens + gemini.totalAlwaysLoadedTokens
    );
  });

  it("skips FAVORITES.md for Claude when CLAUDE.md does not reference it", () => {
    const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), "9router-measure-noref-"));
    try {
      writeFixtureFile(isoHome, ".claude/CLAUDE.md", "No favorites mention here.\n");
      writeFixtureFile(isoHome, ".claude/FAVORITES.md", "a=1\nb=2\n");
      const claude = measureClaudeStatic(path.join(isoHome, ".claude"));
      assert.equal(claude.favoritesReferenced, false);
      assert.equal(claude.favoritesTokens, 0);
    } finally {
      fs.rmSync(isoHome, { recursive: true, force: true });
    }
  });

  it("defines 10 fixed prompts across 5 domains in English and Vietnamese", () => {
    assert.equal(FIXED_PROMPTS.length, 10);
    const domains = new Set(FIXED_PROMPTS.map((p) => p.domain));
    assert.deepEqual([...domains].sort(), ["code", "eco", "hardware", "research", "web"]);
    const langs = new Set(FIXED_PROMPTS.map((p) => p.lang));
    assert.deepEqual([...langs].sort(), ["en", "vi"]);
  });

  it("probes /api/native-guide with Origin and Content-Type headers", async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      const idx = calls.length;
      if (idx === 10) {
        return new Response(JSON.stringify({ error: "fail" }), { status: 500 });
      }
      return new Response(JSON.stringify({ injectedTokens: 100 }), { status: 200 });
    };

    const routing = await probeNativeGuidePrompts({
      baseUrl: "http://127.0.0.1:20128/dashboard",
      fetchImpl: mockFetch,
    });

    assert.equal(calls.length, 10);
    assert.equal(calls[0].url, "http://127.0.0.1:20128/api/native-guide");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers.Origin, "http://127.0.0.1:20128");
    assert.equal(calls[0].init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      action: "route",
      prompt: FIXED_PROMPTS[0].prompt,
    });
    assert.equal(routing.promptCount, 10);
    assert.equal(routing.totalInjectedTokens, 900);
    assert.equal(routing.avgInjectedTokens, 90);
    assert.equal(routing.results[9].ok, false);
    assert.equal(routing.results[9].injectedTokens, 0);
  });

  it("parses CLI args and appends measurement records to token-measurements.jsonl", async () => {
    const args = parseCliArgs([
      "--home",
      fixtureHome,
      "--base-url=http://127.0.0.1:20128",
      "--json",
      "--append",
      "--label",
      "before",
    ]);
    assert.deepEqual(args, {
      home: fixtureHome,
      baseUrl: "http://127.0.0.1:20128",
      json: true,
      append: true,
      label: "before",
    });

    const record = await runMeasurement({
      home: tempHomeDir,
      append: true,
      label: "baseline",
    });
    assert.equal(record.label, "baseline");
    assert.ok(fs.existsSync(tempMeasurementsPath));

    appendMeasurementRecord(tempHomeDir, {
      ...record,
      label: "after",
      static: {
        ...record.static,
        totalAlwaysLoadedTokens: 10,
      },
    });

    const lines = fs.readFileSync(tempMeasurementsPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
  });

  it("serves measurements API with admin auth guard and before/after summary", async () => {
    const unauthRes = await GET(makeTrustedHttpsRequest("/api/native-activity/measurements"));
    assert.equal(unauthRes.status, 401);

    const emptyRes = await GET(
      makeTrustedHttpsRequest("/api/native-activity/measurements", {
        headers: { cookie: validSessionCookie },
      })
    );
    assert.equal(emptyRes.status, 200);
    const emptyBody = await emptyRes.json();
    assert.equal(emptyBody.count, 0);
    assert.equal(emptyBody.baseline, null);
    assert.equal(emptyBody.latest, null);

    await runMeasurement({ home: tempHomeDir, append: true, label: "before" });
    await runMeasurement({ home: tempHomeDir, append: true, label: "after" });

    const okRes = await GET(
      makeTrustedHttpsRequest("/api/native-activity/measurements", {
        headers: { cookie: validSessionCookie },
      })
    );
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.count, 2);
    assert.equal(okBody.baseline.label, "before");
    assert.equal(okBody.latest.label, "after");
  });
});
