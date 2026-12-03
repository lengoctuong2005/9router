import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  redactSecretText,
  redactSecretsInValue,
  sanitizeSensitiveHeaders,
} from "open-sse/utils/secretRedactor.js";
import { createRequestLogger, logError as logTopLevelError } from "open-sse/utils/requestLogger.js";
import {
  __test__ as repoTest,
  getRequestDetails,
  saveRequestDetail,
} from "@/lib/db/repos/requestDetailsRepo.js";
import {
  closePromptVaultDb,
  getSessionEntries,
  recordPrompt,
  redactSecrets as redactPromptSecrets,
} from "@/lib/prompts/promptVault.js";
import {
  containsSecret,
  redactSecrets as redactKnowledgeSecrets,
} from "@/lib/knowledge/knowledgeBroker.js";
import {
  addClaims,
  getFlightRecorderBundle,
  registerAgent,
} from "@/lib/agents/agentBoard.js";

const j = (...parts) => parts.join("");
const PEM_BODY = j("MIIEow", "IBAAKCAQEA", "123456");

const SECRETS = {
  bearer: ["Bearer", j("tok_", "test_", "9991")].join(" "),
  cookie: [j("sess", "ion_id"), j("ck_", "test_", "8882; theme=dark")].join("="),
  setCookie: [j("auth_", "sess"), j("sc_", "test_", "7773; HttpOnly")].join("="),
  xApiKey: j("xa_", "test_", "6664"),
  cliToken: j("cli_", "test_", "5555"),
  jwt: [
    j("eyJ", "hbGci", "OiJIUzI1NiJ9"),
    j("eyJ", "zdWI", "iOiIxMjM0NTYifQ"),
    j("sig_", "12345678", "90abcdef"),
  ].join("."),
  sk: ["sk", "proj", j("test", "12345678", "90ab")].join("-"),
  skAnt: ["sk", "ant", j("test", "12345678", "90ab")].join("-"),
  ghp: ["ghp", j("test", "12345678", "90ab")].join("_"),
  aiza: j("AIza", "TestGoogle", "1234567890abcd"),
  akia: j("AKIA", "TEST1234", "567890AB"),
  pem: [
    ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "),
    PEM_BODY,
    ["-----END RSA", "PRIVATE KEY-----"].join(" "),
  ].join("\n"),
  vaultKey: "/home/user/.vault-key",
  kv: [j("pass", "word"), j("pw_", "test_", "4441")].join("="),
};

const TEXT_NEEDLES = [
  j("tok_", "test_", "9991"),
  j("sig_", "12345678", "90abcdef"),
  SECRETS.sk,
  SECRETS.skAnt,
  SECRETS.ghp,
  SECRETS.aiza,
  SECRETS.akia,
  PEM_BODY,
  ".vault-key",
  j("pw_", "test_", "4441"),
];

const HEADER_NEEDLES = [
  j("ck_", "test_", "8882"),
  j("sc_", "test_", "7773"),
  j("xa_", "test_", "6664"),
  j("cli_", "test_", "5555"),
];

function assertZeroLeakage(serialized, includeHeaders = false) {
  for (const needle of TEXT_NEEDLES) {
    expect(serialized).not.toContain(needle);
  }
  if (includeHeaders) {
    for (const needle of HEADER_NEEDLES) {
      expect(serialized).not.toContain(needle);
    }
  }
}

function makeQueryUrl(base, paramName, paramVal, extra = "") {
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${paramName}=${paramVal}${extra}`;
}

const tempDirs = [];
const originalCwd = process.cwd();
const originalEnv = {
  ENABLE_REQUEST_LOGS: process.env.ENABLE_REQUEST_LOGS,
  OBSERVABILITY_ENABLED: process.env.OBSERVABILITY_ENABLED,
  OBSERVABILITY_BATCH_SIZE: process.env.OBSERVABILITY_BATCH_SIZE,
  OBSERVABILITY_MAX_JSON_SIZE: process.env.OBSERVABILITY_MAX_JSON_SIZE,
  NINEROUTER_PROMPT_DB_PATH: process.env.NINEROUTER_PROMPT_DB_PATH,
  NINEROUTER_PROMPT_DISABLED_PATH: process.env.NINEROUTER_PROMPT_DISABLED_PATH,
  CHRONOS_ENABLED: process.env.CHRONOS_ENABLED,
  DATA_DIR: process.env.DATA_DIR,
};

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.chdir(originalCwd);
  closePromptVaultDb();
  for (const [k, v] of Object.entries(originalEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("P0-2 edge secret redactor", () => {
  it("redacts all secret patterns in text, nested objects, headers, and circular refs", () => {
    const queryUrl = makeQueryUrl("https://example.com/v1", j("api_", "key"), SECRETS.aiza, "&keep=ok");
    const raw = Object.values(SECRETS).join(" | ") + ` | ${queryUrl}`;
    const redactedText = redactSecretText(raw);
    assertZeroLeakage(redactedText);
    expect(redactedText).toContain("keep=ok");
    expect(redactSecretText(redactedText)).toBe(redactedText);

    const hKeyApi = j("x-api", "-key");
    const hKeyGoog = j("x-goog-api", "-key");
    const hKeyCli = j("x-9r-cli", "-token");
    const hKeyPeer = j("x-9r-peer", "-token");
    const headers = new Headers({
      authorization: SECRETS.bearer,
      cookie: SECRETS.cookie,
      "set-cookie": SECRETS.setCookie,
      [hKeyApi]: SECRETS.xApiKey,
      [hKeyGoog]: SECRETS.aiza,
      [hKeyCli]: SECRETS.cliToken,
      [hKeyPeer]: j("peer_", "tok_", "12345"),
      "content-type": "application/json",
      "x-request-id": "req-123",
      "user-agent": "vitest-agent",
    });
    const cleanHeaders = sanitizeSensitiveHeaders(headers);
    expect(cleanHeaders.authorization).toBe("[REDACTED]");
    expect(cleanHeaders.cookie).toBe("[REDACTED]");
    expect(cleanHeaders["set-cookie"]).toBe("[REDACTED]");
    expect(cleanHeaders[hKeyApi]).toBe("[REDACTED]");
    expect(cleanHeaders[hKeyGoog]).toBe("[REDACTED]");
    expect(cleanHeaders[hKeyCli]).toBe("[REDACTED]");
    expect(cleanHeaders[hKeyPeer]).toBe("[REDACTED]");
    expect(cleanHeaders["content-type"]).toBe("application/json");
    expect(cleanHeaders["x-request-id"]).toBe("req-123");
    expect(cleanHeaders["user-agent"]).toBe("vitest-agent");
    assertZeroLeakage(JSON.stringify(cleanHeaders), true);

    const opaqueRt = j("rt_", "opaque_", "999");
    const opaqueId = j("idt_", "opaque_", "888");
    const opaqueAt = j("at_", "opaque_", "111");
    const opaqueRt2 = j("rt_", "opaque_", "222");
    const circular = { nested: { [hKeyApi]: SECRETS.xApiKey, refresh_token: opaqueRt, idToken: opaqueId, tokens: { prompt_tokens: 42 } } };
    circular.self = circular;
    const redactedVal = redactSecretsInValue(circular);
    expect(redactedVal.self).toBe("[CIRCULAR]");
    expect(redactedVal.nested[hKeyApi]).toBe("[REDACTED]");
    expect(redactedVal.nested.refresh_token).toBe("[REDACTED]");
    expect(redactedVal.nested.idToken).toBe("[REDACTED]");
    expect(redactedVal.nested.tokens.prompt_tokens).toBe(42);

    const jsonLine = JSON.stringify({ [j("access_", "token")]: opaqueAt, [j("refresh_", "token")]: opaqueRt2, ok: "keep" });
    const redactedJson = redactSecretText(jsonLine);
    expect(redactedJson).not.toContain(opaqueAt);
    expect(redactedJson).not.toContain(opaqueRt2);
    expect(redactedJson).toContain('"ok":"keep"');

    const tgSecret = j("AAH", "1234567890", "abcdefghij", "klmnopqrst", "uvwxyz12");
    const tgToken = `123456789:${tgSecret}`;
    const tgUrl = `https://api.telegram.org/bot${tgToken}/getUpdates`;
    const redactedTgUrl = redactSecretText(tgUrl);
    expect(redactedTgUrl).toBe("https://api.telegram.org/bot[REDACTED]/getUpdates");
    expect(redactedTgUrl).not.toContain(tgSecret);
    const redactedTgBare = redactSecretText(`token=${tgToken} bare ${tgToken}`);
    expect(redactedTgBare).not.toContain(tgSecret);
  });

  it("redacts secrets across all requestLogger stages written to temp cwd/logs", async () => {
    const tmpDir = makeTempDir("p0-reqlog-");
    process.chdir(tmpDir);
    process.env.ENABLE_REQUEST_LOGS = "true";

    const logger = await createRequestLogger("openai", "claude", "test-model");
    expect(logger.sessionPath).toBeTruthy();

    const hKeyApi = j("x-api", "-key");
    const hKeyCli = j("x-9r-cli", "-token");
    const headers = {
      Authorization: SECRETS.bearer,
      Cookie: SECRETS.cookie,
      "Set-Cookie": SECRETS.setCookie,
      [hKeyApi]: SECRETS.xApiKey,
      [hKeyCli]: SECRETS.cliToken,
      "content-type": "application/json",
    };
    const payload = {
      jwt: SECRETS.jwt,
      sk: SECRETS.sk,
      skAnt: SECRETS.skAnt,
      ghp: SECRETS.ghp,
      aiza: SECRETS.aiza,
      akia: SECRETS.akia,
      pem: SECRETS.pem,
      vaultKey: SECRETS.vaultKey,
      kv: SECRETS.kv,
    };

    logger.logClientRawRequest(makeQueryUrl("/v1/chat", "token", SECRETS.jwt), payload, headers);
    logger.logRawRequest(payload, headers);
    logger.logOpenAIRequest(payload);
    logger.logTargetRequest(makeQueryUrl("https://api.example.com/v1", "key", SECRETS.aiza), headers, payload);
    logger.logProviderResponse(200, "OK", headers, payload);
    logger.appendProviderChunk(`data: ${SECRETS.sk} ${SECRETS.ghp}\n`);
    logger.logConvertedResponse(payload);
    logger.appendConvertedChunk(`data: ${SECRETS.jwt} ${SECRETS.aiza}\n`);
    logger.logError(new Error(`failed ${SECRETS.bearer} ${SECRETS.skAnt}`), payload);
    logTopLevelError("openai", {
      error: new Error(`top ${SECRETS.sk} ${SECRETS.ghp}`),
      url: makeQueryUrl("https://api.example.com/v1", j("api_", "key"), SECRETS.aiza),
      model: "test-model",
      requestBody: payload,
    });

    const files = fs.readdirSync(logger.sessionPath);
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const f of files) {
      const content = fs.readFileSync(path.join(logger.sessionPath, f), "utf8");
      assertZeroLeakage(content, true);
    }

    const logFiles = fs.readdirSync(path.join(tmpDir, "logs")).filter((f) => f.endsWith(".log"));
    expect(logFiles.length).toBeGreaterThan(0);
    for (const f of logFiles) {
      const content = fs.readFileSync(path.join(tmpDir, "logs", f), "utf8");
      assertZeroLeakage(content);
    }
  });

  it("redacts headers, body, and truncated previews in requestDetailsRepo", async () => {
    const tmpDir = makeTempDir("p0-reqdetails-");
    process.env.DATA_DIR = tmpDir;
    process.env.OBSERVABILITY_ENABLED = "true";
    process.env.ENABLE_REQUEST_LOGS = "true";
    process.env.OBSERVABILITY_BATCH_SIZE = "1";
    process.env.OBSERVABILITY_MAX_JSON_SIZE = "1";

    const hKeyApi = j("x-api", "-key");
    const hKeyCli = j("x-9r-cli", "-token");
    const sanitized = repoTest.sanitizeHeaders({
      authorization: SECRETS.bearer,
      cookie: SECRETS.cookie,
      "set-cookie": SECRETS.setCookie,
      [hKeyApi]: SECRETS.xApiKey,
      [hKeyCli]: SECRETS.cliToken,
      "content-type": "application/json",
    });
    expect(sanitized.authorization).toBeUndefined();
    expect(sanitized.cookie).toBeUndefined();
    expect(sanitized["set-cookie"]).toBeUndefined();
    expect(sanitized[hKeyApi]).toBeUndefined();
    expect(sanitized[hKeyCli]).toBeUndefined();
    expect(sanitized["content-type"]).toBe("application/json");

    await saveRequestDetail({
      id: "p0-detail-1",
      provider: "openai",
      model: "gpt-4o",
      status: "ok",
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      request: {
        headers: {
          authorization: SECRETS.bearer,
          cookie: SECRETS.cookie,
          [hKeyApi]: SECRETS.xApiKey,
          [hKeyCli]: SECRETS.cliToken,
        },
        body: {
          jwt: SECRETS.jwt,
          sk: SECRETS.sk,
          ghp: SECRETS.ghp,
          aiza: SECRETS.aiza,
          pad: "x".repeat(6000),
        },
      },
      providerResponse: {
        headers: { "set-cookie": SECRETS.setCookie },
        keyVal: SECRETS.skAnt,
      },
    });
    for (let i = 0; i < 19; i += 1) {
      await saveRequestDetail({ id: `p0-detail-pad-${i}`, provider: "openai", model: "gpt-4o", status: "ok" });
    }

    await new Promise((r) => setTimeout(r, 150));
    const { details } = await getRequestDetails({ page: 1, pageSize: 30 });
    const found = details.find((d) => d.id === "p0-detail-1");
    expect(found).toBeTruthy();
    expect(found.request._truncated).toBe(true);
    assertZeroLeakage(JSON.stringify(found), true);
  });

  it("redacts secrets in promptVault, knowledgeBroker, and agentBoard bundle export", async () => {
    const tmpDir = makeTempDir("p0-vault-");
    process.env.NINEROUTER_PROMPT_DB_PATH = path.join(tmpDir, "prompt.sqlite");
    process.env.NINEROUTER_PROMPT_DISABLED_PATH = path.join(tmpDir, "prompt.disabled");
    process.env.CHRONOS_ENABLED = "1";

    const rawText = `${SECRETS.bearer} ${SECRETS.jwt} ${SECRETS.sk} ${SECRETS.skAnt} ${SECRETS.ghp} ${SECRETS.aiza} ${SECRETS.kv}`;
    const pv = redactPromptSecrets(rawText);
    expect(pv.redacted).toBe(true);
    assertZeroLeakage(pv.text);

    expect(containsSecret(SECRETS.sk)).toBe(true);
    expect(containsSecret("hello world")).toBe(false);
    assertZeroLeakage(redactKnowledgeSecrets(rawText));

    recordPrompt({
      sessionId: "p0-sess-1",
      client: "codex",
      model: "gpt-5",
      promptText: rawText,
      skipFavoritesCapture: true,
    });
    const { entries } = getSessionEntries({ sessionId: "p0-sess-1" });
    expect(entries.length).toBe(1);
    expect(entries[0].redacted).toBe(true);
    assertZeroLeakage(entries[0].prompt_text);

    const boardDbPath = path.join(tmpDir, "board.sqlite");
    await registerAgent(
      {
        sessionId: "p0-agent-1",
        harness: "codex",
        model: `gpt-5-${SECRETS.sk}`,
        task: `fix ${SECRETS.bearer} ${SECRETS.ghp}`,
        branch: `feat/${SECRETS.aiza}`,
        cwd: tmpDir,
      },
      { dbPath: boardDbPath, chronosEnabled: true }
    );
    await addClaims(
      "p0-agent-1",
      [`src/${SECRETS.jwt}.js`],
      { kind: "editing" },
      { dbPath: boardDbPath, chronosEnabled: true }
    );
    const bundle = await getFlightRecorderBundle(
      { sessionId: "p0-agent-1" },
      { dbPath: boardDbPath, chronosEnabled: true }
    );
    expect(bundle.exists).toBe(true);
    assertZeroLeakage(JSON.stringify(bundle));
  });
});
