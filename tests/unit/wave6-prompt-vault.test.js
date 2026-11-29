import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();
const mockListAgents = vi.fn();

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
  jsonResponse: (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json", "Cache-Control": "no-store" },
    }),
}));

vi.mock("@/lib/agents/agentBoard", () => ({
  listAgents: (...args) => mockListAgents(...args),
}));

const vault = await import("@/lib/prompts/promptVault");
const route = await import("@/app/api/native-prompts/route");

describe("Wave 6 Prompt Vault & /api/native-prompts", () => {
  let tmpDir;
  let dbPath;
  let spoolPath;
  let disabledPath;

  const origDb = process.env.NINEROUTER_PROMPT_DB_PATH;
  const origSpool = process.env.NINEROUTER_PROMPT_SPOOL_PATH;
  const origDisabled = process.env.NINEROUTER_PROMPT_DISABLED_PATH;
  const origChronos = process.env.CHRONOS_ENABLED;
  const origCapturePrompts = process.env.CHRONOS_CAPTURE_PROMPTS;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-prompt-vault-"));
    dbPath = path.join(tmpDir, "prompt-history.sqlite");
    spoolPath = path.join(tmpDir, "prompt-spool.jsonl");
    disabledPath = path.join(tmpDir, "prompt-vault.disabled");
    process.env.NINEROUTER_PROMPT_DB_PATH = dbPath;
    process.env.NINEROUTER_PROMPT_SPOOL_PATH = spoolPath;
    process.env.NINEROUTER_PROMPT_DISABLED_PATH = disabledPath;
    delete process.env.CHRONOS_ENABLED;
    delete process.env.CHRONOS_CAPTURE_PROMPTS;

    mockListAgents.mockResolvedValue([{ session_id: "sess-active", status: "active" }]);
    mockAuthorizeAdminRequest.mockResolvedValue({
      ok: false,
      response: new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json", "Cache-Control": "no-store" },
      }),
    });
  });

  afterEach(() => {
    vault.closePromptVaultDb();
    if (origDb === undefined) delete process.env.NINEROUTER_PROMPT_DB_PATH;
    else process.env.NINEROUTER_PROMPT_DB_PATH = origDb;
    if (origSpool === undefined) delete process.env.NINEROUTER_PROMPT_SPOOL_PATH;
    else process.env.NINEROUTER_PROMPT_SPOOL_PATH = origSpool;
    if (origDisabled === undefined) delete process.env.NINEROUTER_PROMPT_DISABLED_PATH;
    else process.env.NINEROUTER_PROMPT_DISABLED_PATH = origDisabled;
    if (origChronos === undefined) delete process.env.CHRONOS_ENABLED;
    else process.env.CHRONOS_ENABLED = origChronos;
    if (origCapturePrompts === undefined) delete process.env.CHRONOS_CAPTURE_PROMPTS;
    else process.env.CHRONOS_CAPTURE_PROMPTS = origCapturePrompts;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("records prompts, deduplicates per session, enforces 0600 perms, and supports safe FTS5 search", async () => {
    const r1 = vault.recordPrompt({
      sessionId: "sess-active",
      client: "claude",
      workspacePath: "/home/dev/alpha-repo",
      model: "claude-sonnet",
      promptText: "<system-reminder>ignored</system-reminder>Implement FTS5 search for prompts",
    });
    expect(r1.inserted).toBe(true);
    expect(r1.redacted).toBe(false);

    const dup = vault.recordPrompt({
      sessionId: "sess-active",
      client: "claude",
      workspacePath: "/home/dev/alpha-repo",
      promptText: "Implement FTS5 search for prompts",
    });
    expect(dup.inserted).toBe(false);
    expect(dup.deduped).toBe(true);

    const r2 = vault.recordPrompt({
      sessionId: "sess-other",
      client: "gemini",
      workspacePath: "/home/dev/beta-repo",
      promptText: "Fix SQLite WAL permissions",
    });
    expect(r2.inserted).toBe(true);

    expect(fs.statSync(tmpDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);

    const ftsText = await vault.listSessions({ q: "FTS5" });
    expect(ftsText).toHaveLength(1);
    expect(ftsText[0].session_id).toBe("sess-active");
    expect(ftsText[0].isActive).toBe(true);

    const ftsWs = await vault.listSessions({ q: "beta" });
    expect(ftsWs).toHaveLength(1);
    expect(ftsWs[0].session_id).toBe("sess-other");
    expect(ftsWs[0].isActive).toBe(false);

    const activeOnly = await vault.listSessions({ activeOnly: true });
    expect(activeOnly.map((s) => s.session_id)).toEqual(["sess-active"]);

    const weirdSafe = await vault.listSessions({ q: '"FTS5" : * - ^' });
    expect(weirdSafe).toHaveLength(1);
    const weirdOps = await vault.listSessions({ q: '"FTS5" OR (NOT : * - ^)' });
    expect(Array.isArray(weirdOps)).toBe(true);
  });

  it("redacts all secret patterns before persisting", () => {
    const pemHeader = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("");
    const pemFooter = ["-----END RSA ", "PRIVATE KEY-----"].join("");
    const pem = [pemHeader, "MIIEowIBAAKCAQEA123456", pemFooter].join("\n");
    const openAiKey = ["sk", "-proj-1234567890abcdef"].join("");
    const ghPat = ["ghp", "_0123456789abcdef"].join("");
    const ghOauth = ["gho", "_0123456789abcdef"].join("");
    const googleKey = ["AIza", "SyDummyKey1234567890abcd"].join("");
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const stripeKey = ["sk_live", "_51H1234567890abcdef"].join("");
    const jwtTok = ["eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature12345"].join("");
    const bearerLine = ["Authori", "zation: Bear", "er super-secret-bearer-token"].join("");
    const passLine = ["pass", 'word="my-secret-password"'].join("");
    const apiKeyLine = ["api_", "key=my_api_key_999"].join("");

    const dirty = [
      bearerLine,
      `jwt=${jwtTok}`,
      `openai=${openAiKey}`,
      `gh=${ghPat}`,
      `gho=${ghOauth}`,
      `google=${googleKey}`,
      `aws=${awsKey}`,
      `stripe=${stripeKey}`,
      passLine,
      apiKeyLine,
      pem,
    ].join("\n");

    const res = vault.recordPrompt({
      sessionId: "sess-sec",
      client: "claude",
      promptText: dirty,
    });
    expect(res.inserted).toBe(true);
    expect(res.redacted).toBe(true);

    const { entries } = vault.getSessionEntries({ sessionId: "sess-sec" });
    expect(entries).toHaveLength(1);
    const stored = entries[0].prompt_text;
    for (const secret of [
      "super-secret-bearer-token",
      jwtTok,
      openAiKey,
      ghPat,
      ghOauth,
      googleKey,
      awsKey,
      stripeKey,
      "my-secret-password",
      "my_api_key_999",
      "MIIEowIBAAKCAQEA123456",
    ]) {
      expect(stored).not.toContain(secret);
    }
    expect(stored).toContain("[REDACTED]");
  });

  it("ingests spool atomically, preserves pinned rows on prune, and captures chat user messages", async () => {
    const line1 = JSON.stringify({
      sessionId: "sess-spool",
      client: "claude",
      workspacePath: "/tmp/ws",
      promptText: "First spooled prompt",
      createdAt: 1700000000000,
    });
    const line2 = JSON.stringify({
      sessionId: "sess-spool",
      client: "claude",
      workspacePath: "/tmp/ws",
      promptText: "Second spooled prompt",
      createdAt: 1700000001000,
    });
    fs.writeFileSync(spoolPath, `${line1}\n${line2}\n`, { mode: 0o600 });

    const { entries } = vault.getSessionEntries({ sessionId: "sess-spool" });
    expect(entries).toHaveLength(2);
    expect(fs.existsSync(spoolPath)).toBe(false);

    vault.setEntryPinned({ id: entries[0].id, pinned: true });
    const pruned = vault.pruneOldEntries({ maxAgeDays: 180, maxRows: 1, now: Date.now() });
    expect(pruned.deleted).toBe(1);

    const afterPrune = vault.getSessionEntries({ sessionId: "sess-spool" });
    expect(afterPrune.entries).toHaveLength(1);
    expect(afterPrune.entries[0].pinned).toBe(true);
    expect(afterPrune.entries[0].prompt_text).toBe("First spooled prompt");

    expect(vault.capturePromptFromChat({
      client: "gateway",
      sessionId: "sess-chat",
      model: "gpt-5",
      body: { input: [{ role: "user", content: "Should not capture when Chronos is off" }] },
    })).toEqual({ skipped: true, reason: "chronos_disabled" });

    expect(vault.capturePromptFromChat({
      client: "gateway",
      sessionId: "sess-chat",
      model: "gpt-5",
      body: { messages: [{ role: "user", content: "Should not capture when Chronos is off" }] },
    })).toEqual({ skipped: true, reason: "chronos_disabled" });

    process.env.CHRONOS_ENABLED = "1";
    expect(vault.capturePromptFromChat({
      client: "gateway",
      sessionId: "sess-chat",
      model: "gpt-5",
      body: { input: [{ role: "user", content: "Should not capture without opt-in" }] },
    })).toEqual({ skipped: true, reason: "capture_disabled" });

    expect(vault.capturePromptFromChat({
      client: "gateway",
      sessionId: "sess-chat",
      model: "gpt-5",
      body: { messages: [{ role: "user", content: "Should not capture without opt-in" }] },
    })).toEqual({ skipped: true, reason: "capture_disabled" });

    process.env.CHRONOS_CAPTURE_PROMPTS = "1";
    const chatRes = vault.capturePromptFromChat({
      client: "gateway",
      sessionId: "sess-chat",
      model: "gpt-5",
      body: {
        messages: [
          { role: "user", content: "Initial question" },
          { role: "assistant", content: "Calling tool" },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "t1", content: "huge tool output" },
              { type: "text", text: "Follow-up user instruction" },
            ],
          },
        ],
      },
    });
    expect(chatRes.inserted).toBe(true);

    const inputRes = vault.capturePromptFromChat({
      client: "gateway",
      sessionId: "sess-chat-input",
      model: "gpt-5",
      body: {
        input: [{ role: "user", content: "Responses input instruction" }],
      },
    });
    expect(inputRes.inserted).toBe(true);

    const chatEntries = vault.getSessionEntries({ sessionId: "sess-chat" }).entries;
    expect(chatEntries).toHaveLength(1);
    expect(chatEntries[0].prompt_text).toBe("Follow-up user instruction");

    const inputEntries = vault.getSessionEntries({ sessionId: "sess-chat-input" }).entries;
    expect(inputEntries).toHaveLength(1);
    expect(inputEntries[0].prompt_text).toBe("Responses input instruction");

    const md = vault.exportSessionMarkdown({ sessionId: "sess-chat" });
    expect(md).toContain("Follow-up user instruction");
    expect(md).toContain("sess-chat");
  });

  it("imports legacy Claude JSONL history through redaction and dedup", () => {
    const claudeDir = path.join(tmpDir, "claude-projects");
    const projDir = path.join(claudeDir, "proj-a");
    fs.mkdirSync(projDir, { recursive: true });
    const jsonlFile = path.join(projDir, "legacy-sess.jsonl");
    const syntheticSk = ["sk", "-1234567890abcdef"].join("");
    const rows = [
      JSON.stringify({
        type: "user",
        sessionId: "legacy-1",
        cwd: "/tmp/proj-a",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: `Legacy prompt with ${syntheticSk}` },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "legacy-1",
        cwd: "/tmp/proj-a",
        message: { role: "user", content: [{ type: "tool_result", content: "skip me" }] },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "legacy-1",
        message: { role: "assistant", content: "skip assistant" },
      }),
    ];
    fs.writeFileSync(jsonlFile, `${rows.join("\n")}\n`);

    const res = vault.importLegacyHistory({ claudeDir, hermesDbPath: path.join(tmpDir, "missing.db") });
    expect(res.importedSessions).toBe(1);
    expect(res.importedEntries).toBe(1);

    const { entries } = vault.getSessionEntries({ sessionId: "legacy-1" });
    expect(entries).toHaveLength(1);
    expect(entries[0].prompt_text).not.toContain("1234567890abcdef");
    expect(entries[0].prompt_text).toContain("[REDACTED]");
  });

  it("enforces admin auth and handles GET/POST actions on /api/native-prompts", async () => {
    const unauthGet = await route.GET(new Request("http://127.0.0.1:20128/api/native-prompts"));
    expect(unauthGet.status).toBe(401);

    const unauthPost = await route.POST(
      new Request("http://127.0.0.1:20128/api/native-prompts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "setEnabled", enabled: false }),
      })
    );
    expect(unauthPost.status).toBe(401);

    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
    vault.recordPrompt({
      sessionId: "sess-api",
      client: "claude",
      workspacePath: "/tmp/api-ws",
      promptText: "API route test prompt",
    });

    const getRes = await route.GET(new Request("http://127.0.0.1:20128/api/native-prompts?view=sessions"));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    const getJson = await getRes.json();
    expect(getJson.sessions).toHaveLength(1);
    expect(getJson.enabled).toBe(true);

    const badAction = await route.POST(
      new Request("http://127.0.0.1:20128/api/native-prompts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "dropTable" }),
      })
    );
    expect(badAction.status).toBe(400);

    const renameRes = await route.POST(
      new Request("http://127.0.0.1:20128/api/native-prompts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "renameSession", sessionId: "sess-api", title: "Renamed" }),
      })
    );
    expect(renameRes.status).toBe(200);

    const expRes = await route.POST(
      new Request("http://127.0.0.1:20128/api/native-prompts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "exportMarkdown", sessionId: "sess-api" }),
      })
    );
    expect(expRes.status).toBe(200);
    const expJson = await expRes.json();
    expect(expJson.markdown).toContain("# Renamed");
  });
});
