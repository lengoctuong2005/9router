import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-diff-dejavu-db-"));
process.env.DATA_DIR = tempDataDir;
process.env.AGENT_BOARD_DB = path.join(tempDataDir, "agent-board.db");

const require = createRequire(import.meta.url);
require("../../custom-server.js");

const { updateSettings } = await import("../../src/lib/localDb.js");
const {
  PASSWORD_POLICY_VERSION,
  createDashboardAuthToken,
} = await import("../../src/lib/auth/dashboardSession.js");
const { stopBackgroundTokenRefresh } = await import("../../src/sse/services/backgroundTokenRefresh.js");
const { scoreDiffRisk } = await import("../../src/lib/review/diffRiskScorecard.js");
const { GET: diffRiskGet, POST: diffRiskPost } = await import("../../src/app/api/native-activity/diff-risk/route.js");
const {
  matchDejaVuHint,
  registerDejaVuHints,
  injectDejaVuHints,
} = await import("../../open-sse/rtk/dejaVuHint.js");
const {
  listDejaVuHints,
  upsertDejaVuHint,
  deleteDejaVuHint,
  syncDejaVuHintsToRtk,
} = await import("../../src/lib/knowledge/dejaVuHint.js");
const {
  GET: hintsGet,
  POST: hintsPost,
  DELETE: hintsDelete,
} = await import("../../src/app/api/native-knowledge/hints/route.js");

const ADMIN_ORIGIN = "https://router.lan:20128";
const STRONG_FIXTURE_INPUT = `fixture-${crypto.randomUUID()}`;

let strongHashValue;
let validSessionCookie;

function makeTrustedHttpsRequest(urlPath, { method = "GET", headers = {}, body } = {}) {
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
});

beforeEach(async () => {
  process.env.DATA_DIR = tempDataDir;
  process.env.AGENT_BOARD_DB = path.join(tempDataDir, "agent-board.db");
  process.env.ADMIN_ORIGIN = ADMIN_ORIGIN;
  await updateSettings({
    requireLogin: true,
    password: strongHashValue,
    passwordPolicyVersion: PASSWORD_POLICY_VERSION,
  });
});

describe("scoreDiffRisk", () => {
  it("detects all 6 red flags in under 50ms", () => {
    const bulkDeletes = Array.from({ length: 260 }, (_, idx) => `-const oldLine${idx} = ${idx};`).join("\n");
    const sampleDiff = [
      "diff --git a/src/sample.test.js b/src/sample.test.js",
      "--- a/src/sample.test.js",
      "+++ b/src/sample.test.js",
      "@@ -1,3 +1,6 @@",
      "-it('works', () => {",
      "+it.skip('works', () => {",
      "+  // eslint-disable-next-line no-unused-vars",
      "+  try { doThing(); } catch {}",
      "+  // TODO: finish error handling",
      "+});",
      "diff --git a/src/unplanned.js b/src/unplanned.js",
      "--- a/src/unplanned.js",
      "+++ b/src/unplanned.js",
      "@@ -1,260 +1,1 @@",
      bulkDeletes,
      "+export const ok = true;",
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1,1 +1,1 @@",
      "-{}",
      "+{\"lockfileVersion\":3}",
    ].join("\n");

    const result = scoreDiffRisk(sampleDiff, { plannedFiles: ["src/other.js"] });
    assert.equal(result.clean, false);
    assert.ok(result.durationMs < 50, `Expected <50ms, got ${result.durationMs}ms`);
    const types = new Set(result.flags.map((f) => f.type));
    assert.ok(types.has("deleted_or_skipped_test"));
    assert.ok(types.has("suppression_pragma"));
    assert.ok(types.has("empty_catch"));
    assert.ok(types.has("large_undeclared_deletion"));
    assert.ok(types.has("sensitive_config_change"));
    assert.ok(types.has("placeholder_stub"));
    assert.ok(result.score > 0);
  });

  it("exempts >250 deleted lines when file is in plannedFiles and passes clean diffs", () => {
    const bulkDeletes = Array.from({ length: 260 }, (_, idx) => `-const oldLine${idx} = ${idx};`).join("\n");
    const plannedDiff = [
      "diff --git a/src/legacy.js b/src/legacy.js",
      "--- a/src/legacy.js",
      "+++ b/src/legacy.js",
      "@@ -1,260 +1,1 @@",
      bulkDeletes,
      "+export const replaced = true;",
    ].join("\n");

    const result = scoreDiffRisk(plannedDiff, { plannedFiles: ["src/legacy.js"] });
    assert.equal(result.clean, true);
    assert.equal(result.riskCount, 0);
    assert.equal(result.score, 0);
  });
});

describe("/api/native-activity/diff-risk", () => {
  it("rejects unauthenticated requests and scores GET/POST for authenticated admin", async () => {
    const unauthRes = await diffRiskGet(makeTrustedHttpsRequest("/api/native-activity/diff-risk"));
    assert.equal(unauthRes.status, 401);

    const getRes = await diffRiskGet(
      makeTrustedHttpsRequest("/api/native-activity/diff-risk", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(typeof getBody.clean, "boolean");
    assert.ok(Array.isArray(getBody.flags));

    const postNoOrigin = await diffRiskPost(
      makeTrustedHttpsRequest("/api/native-activity/diff-risk", {
        method: "POST",
        headers: {
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: { diffText: "" },
      })
    );
    assert.equal(postNoOrigin.status, 403);

    const postRes = await diffRiskPost(
      makeTrustedHttpsRequest("/api/native-activity/diff-risk", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: {
          diffText: "diff --git a/.env b/.env\n+++ b/.env\n+SECRET=1\n",
          plannedFiles: [],
        },
      })
    );
    assert.equal(postRes.status, 200);
    const postBody = await postRes.json();
    assert.equal(postBody.clean, false);
    assert.equal(postBody.flags[0].type, "sensitive_config_change");
  });
});

describe("dejaVuHint RTK engine", () => {
  it("matches hints in under 1ms and injects idempotently across all 4 tool result formats", () => {
    const t0 = performance.now();
    const hit = matchDejaVuHint("Error: connect ECONNREFUSED 127.0.0.1:20128");
    const elapsed = performance.now() - t0;
    assert.ok(hit);
    assert.ok(elapsed < 1, `Expected <1ms, got ${elapsed}ms`);

    const openaiBody = {
      messages: [
        { role: "tool", is_error: true, content: "Error: ENOENT: no such file or directory" },
        { role: "assistant", content: "retrying" },
        { role: "tool", content: "ENOENT but no error flag" },
        { role: "tool", is_error: true, content: "Error: ENOENT: no such file or directory" },
      ],
    };
    const r1 = injectDejaVuHints(openaiBody);
    assert.equal(r1.injectedCount, 1);
    assert.ok(!openaiBody.messages[0].content.includes("[Known Fix Hint]"));
    assert.ok(!openaiBody.messages[2].content.includes("[Known Fix Hint]"));
    assert.ok(openaiBody.messages[3].content.includes("[Known Fix Hint]"));
    const r1Repeat = injectDejaVuHints(openaiBody);
    assert.equal(r1Repeat.injectedCount, 0);

    const responsesBody = {
      input: [
        { type: "function_call_output", status: "error", output: "SQLITE_BUSY: database is locked" },
        { type: "function_call", call_id: "fc2", name: "bash", arguments: "{}" },
        { type: "function_call_output", output: "SQLITE_BUSY without error status" },
        { type: "function_call_output", status: "error", output: "SQLITE_BUSY: database is locked" },
      ],
    };
    const r2 = injectDejaVuHints(responsesBody);
    assert.equal(r2.injectedCount, 1);
    assert.ok(!responsesBody.input[0].output.includes("[Known Fix Hint]"));
    assert.ok(!responsesBody.input[2].output.includes("[Known Fix Hint]"));
    assert.ok(responsesBody.input[3].output.includes("[Known Fix Hint]"));

    const claudeBody = {
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", is_error: true, content: "ERR_MODULE_NOT_FOUND: foo.js" },
            { type: "tool_result", is_error: false, content: "exit_code: 1\nETIMEDOUT" },
            { type: "tool_result", is_error: false, content: "ECONNREFUSED but no error flag" },
          ],
        },
      ],
    };
    const r3 = injectDejaVuHints(claudeBody);
    assert.equal(r3.injectedCount, 2);
    assert.ok(claudeBody.messages[0].content[0].content.includes("[Known Fix Hint]"));
    assert.ok(claudeBody.messages[0].content[1].content.includes("[Known Fix Hint]"));
    assert.ok(!claudeBody.messages[0].content[2].content.includes("[Known Fix Hint]"));

    const kiroBody = {
      conversationState: {
        history: [],
        currentMessage: {
          userInputMessage: {
            userInputMessageContext: {
              toolResults: [
                { status: "error", content: [{ text: "429 Too Many Requests" }] },
              ],
            },
          },
        },
      },
    };
    const r4 = injectDejaVuHints(kiroBody);
    assert.equal(r4.injectedCount, 1);
    assert.ok(kiroBody.conversationState.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].content[0].text.includes("[Known Fix Hint]"));
  });

  it("supports registerDejaVuHints", () => {
    const count = registerDejaVuHints([
      {
        pattern: "CUSTOM_BOOM_42",
        cause: "Synthetic boom triggered",
        fix: "Reset synthetic counter",
      },
    ]);
    assert.equal(count, 1);
    const hit = matchDejaVuHint("Failed with CUSTOM_BOOM_42");
    assert.ok(hit);
    assert.equal(hit.cause, "Synthetic boom triggered");
  });
});

describe("Knowledge Vault deja_vu_hints & /api/native-knowledge/hints", () => {
  it("supports SQLite CRUD and syncDejaVuHintsToRtk", () => {
    const dbPath = path.join(tempDataDir, "vault-unit.db");
    const saved = upsertDejaVuHint(
      {
        pattern: "CUSTOM_SQLITE_VAULT_ERR",
        cause: "Vault unit test error",
        fix: "Run vault sync",
      },
      { dbPath }
    );
    assert.ok(saved.id);
    assert.equal(listDejaVuHints({ dbPath }).length, 1);

    const syncResult = syncDejaVuHintsToRtk({ dbPath });
    assert.equal(syncResult.synced, 1);
    assert.ok(matchDejaVuHint("Hit CUSTOM_SQLITE_VAULT_ERR now"));

    const delResult = deleteDejaVuHint(saved.id, { dbPath });
    assert.equal(delResult.deleted, true);
    assert.equal(listDejaVuHints({ dbPath }).length, 0);
  });

  it("handles GET, POST, DELETE on /api/native-knowledge/hints with admin guard", async () => {
    const unauth = await hintsGet(makeTrustedHttpsRequest("/api/native-knowledge/hints"));
    assert.equal(unauth.status, 401);

    const postRes = await hintsPost(
      makeTrustedHttpsRequest("/api/native-knowledge/hints", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: {
          pattern: "ROUTE_DEJAVU_TEST_ERR",
          cause: "Route test failure",
          fix: "Retry with valid payload",
        },
      })
    );
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.ok(postJson.hint.id);
    assert.ok(matchDejaVuHint("Saw ROUTE_DEJAVU_TEST_ERR in stderr"));

    const getRes = await hintsGet(
      makeTrustedHttpsRequest("/api/native-knowledge/hints", {
        headers: { cookie: `auth_token=${validSessionCookie}` },
      })
    );
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.ok(getJson.hints.some((h) => h.id === postJson.hint.id));

    const delRes = await hintsDelete(
      makeTrustedHttpsRequest(`/api/native-knowledge/hints?id=${encodeURIComponent(postJson.hint.id)}`, {
        method: "DELETE",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
        },
      })
    );
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.deleted, true);
  });

  it("purges deleted hints from RTK memory on syncDejaVuHintsToRtk", () => {
    const dbPath = path.join(tempDataDir, "vault-purge.db");
    const saved = upsertDejaVuHint(
      {
        pattern: "PURGE_ME_RTK_ERR",
        cause: "Temporary hint",
        fix: "Will be deleted",
      },
      { dbPath }
    );
    syncDejaVuHintsToRtk({ dbPath });
    assert.ok(matchDejaVuHint("Hit PURGE_ME_RTK_ERR"));

    deleteDejaVuHint(saved.id, { dbPath });
    const afterSync = syncDejaVuHintsToRtk({ dbPath });
    assert.equal(afterSync.synced, 0);
    assert.equal(matchDejaVuHint("Hit PURGE_ME_RTK_ERR"), null);
  });

  it("redacts secrets in pattern, cause, and fix before SQLite storage", () => {
    const dbPath = path.join(tempDataDir, "vault-redact.db");
    const saved = upsertDejaVuHint(
      {
        pattern: "Auth failed for sk-live-secret1234567890",
        cause: "Leaked Bearer mysecrettokenvalue123",
        fix: "Rotate api_key=supersecretvalue99",
      },
      { dbPath }
    );
    assert.ok(!saved.pattern.includes("sk-live-secret1234567890"));
    assert.ok(saved.pattern.includes("[REDACTED]"));
    assert.ok(!saved.cause.includes("mysecrettokenvalue123"));
    assert.ok(saved.cause.includes("[REDACTED]"));
    assert.ok(!saved.fix.includes("supersecretvalue99"));
    assert.ok(saved.fix.includes("[REDACTED]"));
  });
});

describe("security caps and ReDoS guards", () => {
  it("falls back to literal matching for unsafe nested-quantifier and oversize RegExp patterns", () => {
    const evilInput = `${"a".repeat(32)}!`;
    const t0 = performance.now();
    const redosHit = matchDejaVuHint(evilInput, [
      {
        pattern: "/(a+)+$/",
        cause: "Nested quantifier",
        fix: "Fallback to literal",
      },
    ]);
    const elapsed = performance.now() - t0;
    assert.equal(redosHit, null);
    assert.ok(elapsed < 50, `Expected <50ms, got ${elapsed}ms`);

    const literalFallbackHit = matchDejaVuHint("Literal /(a+)+$/ match", [
      {
        pattern: "/(a+)+$/",
        cause: "Nested quantifier",
        fix: "Fallback to literal",
      },
    ]);
    assert.ok(literalFallbackHit);

    const longBody = "x".repeat(260);
    const oversizeRegexHit = matchDejaVuHint(longBody, [
      {
        pattern: `/${longBody}/`,
        cause: "Oversize regex",
        fix: "Fallback to literal",
      },
    ]);
    assert.equal(oversizeRegexHit, null);

    const tailOnly = `${"z".repeat(8200)}ECONNREFUSED`;
    assert.equal(matchDejaVuHint(tailOnly), null);
  });

  it("rejects diffText over 512 KB with 413 and caps flags at 200 entries", async () => {
    const oversizeRes = await diffRiskPost(
      makeTrustedHttpsRequest("/api/native-activity/diff-risk", {
        method: "POST",
        headers: {
          origin: ADMIN_ORIGIN,
          cookie: `auth_token=${validSessionCookie}`,
          "content-type": "application/json",
        },
        body: {
          diffText: "a".repeat(524289),
        },
      })
    );
    assert.equal(oversizeRes.status, 413);

    const manyTodoLines = Array.from({ length: 250 }, (_, idx) => `+  // TODO: item ${idx}`).join("\n");
    const manyFlagsDiff = [
      "diff --git a/src/many.js b/src/many.js",
      "--- a/src/many.js",
      "+++ b/src/many.js",
      "@@ -1,1 +1,250 @@",
      manyTodoLines,
    ].join("\n");
    const capped = scoreDiffRisk(manyFlagsDiff);
    assert.equal(capped.riskCount, 200);
    assert.equal(capped.flags.length, 200);
    assert.ok(capped.durationMs < 50, `Expected <50ms, got ${capped.durationMs}ms`);
  });
});
