import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approvePendingMemory,
  getBoundedMemorySnapshot,
  listPendingMemory,
  proposeBoundedMemoryWrite,
  rejectPendingMemory,
  sanitizeFtsQuery,
  searchCrossHarnessSessions,
} from "@/lib/knowledge/sessionSearch";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

let tempRoot;
let envFixture;
let hermesMemoriesDir;
let hermesMemoryFile;
let hermesUserFile;

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9router-session-search-"));
  const homeDir = path.join(tempRoot, "home");
  const hermesRoot = path.join(homeDir, ".hermes");
  const geminiRoot = path.join(homeDir, ".gemini");
  const claudeRoot = path.join(homeDir, ".claude");
  const dataDir = path.join(homeDir, ".9router");
  const vaultDir = path.join(geminiRoot, "memory", "vault");
  const claudeProjMemDir = path.join(claudeRoot, "projects", "demo-proj", "memory");
  hermesMemoriesDir = path.join(hermesRoot, "memories");

  fs.mkdirSync(hermesRoot, { recursive: true });
  fs.mkdirSync(hermesMemoriesDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(claudeProjMemDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  envFixture = {
    NATIVE_CONTROL_HOME: homeDir,
    HERMES_HOME: hermesRoot,
    AG_ROOT: geminiRoot,
    CLAUDE_CONFIG_DIR: claudeRoot,
    DATA_DIR: dataDir,
  };

  const hermesDb = new DatabaseSync(path.join(hermesRoot, "state.db"));
  hermesDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      title TEXT,
      started_at REAL NOT NULL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      tool_name TEXT,
      tool_calls TEXT,
      timestamp REAL NOT NULL
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      content,
      tool_name,
      tool_calls,
      content='messages',
      content_rowid='id'
    );
  `);
  hermesDb
    .prepare("INSERT INTO sessions (id, source, title, started_at) VALUES (?, ?, ?, ?)")
    .run("sess-hermes-1", "cli", "Debug proxy routing", 1795530455.5);
  const longSecretBody = `Investigated proxy_gateway routing failure with key sk-testsecret1234567890 and ${"x".repeat(400)}`;
  const msgInsert = hermesDb
    .prepare(
      "INSERT INTO messages (session_id, role, content, tool_name, tool_calls, timestamp) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run("sess-hermes-1", "tool", longSecretBody, "read_file", null, 1795530460.2);
  hermesDb
    .prepare("INSERT INTO messages_fts (rowid, content, tool_name, tool_calls) VALUES (?, ?, ?, ?)")
    .run(msgInsert.lastInsertRowid, longSecretBody, "read_file", null);
  hermesDb.close();

  const agDb = new DatabaseSync(path.join(vaultDir, "antigravity.db"));
  agDb.exec(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      title TEXT,
      subtitle TEXT,
      narrative TEXT,
      facts TEXT NOT NULL DEFAULT '[]',
      concepts TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE observations_fts USING fts5(
      observation_id UNINDEXED,
      project_id UNINDEXED,
      title,
      subtitle,
      narrative,
      facts,
      concepts
    );
    CREATE TABLE session_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      request TEXT,
      investigated TEXT,
      learned TEXT,
      completed TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  const obsInsert = agDb
    .prepare(
      "INSERT INTO observations (project_id, title, subtitle, narrative, created_at) VALUES (?, ?, ?, ?, ?)"
    )
    .run(
      "9router",
      "Proxy gateway cache note",
      "Prefix cache stability",
      "Confirmed proxy_gateway keeps prefix cache stable when rules stay frozen.",
      1781715636237
    );
  agDb
    .prepare(
      "INSERT INTO observations_fts (observation_id, project_id, title, subtitle, narrative, facts, concepts) VALUES (?, ?, ?, ?, ?, '[]', '[]')"
    )
    .run(
      obsInsert.lastInsertRowid,
      "9router",
      "Proxy gateway cache note",
      "Prefix cache stability",
      "Confirmed proxy_gateway keeps prefix cache stable when rules stay frozen."
    );
  agDb
    .prepare(
      "INSERT INTO session_summaries (project_id, request, investigated, learned, completed, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(
      "9router",
      "Fix 100%_coverage in session_search",
      "Checked LIKE escaping",
      "Literal 100%_coverage pattern must be escaped in SQLite LIKE",
      "Added ESCAPE clause",
      1781717873805
    );
  agDb.close();

  fs.writeFileSync(
    path.join(claudeProjMemDir, "MEMORY.md"),
    "# Demo Project Memory\n\nRemember proxy_gateway uses port 20128 and ghp_abcdefghijklmnop123456 is redacted.\n",
    "utf8"
  );

  hermesMemoryFile = path.join(hermesMemoriesDir, "MEMORY.md");
  hermesUserFile = path.join(hermesMemoriesDir, "USER.md");
  fs.writeFileSync(
    hermesMemoryFile,
    "Gateway runs on port 20128\n§\nToken budget target is 300 tokens",
    "utf8"
  );
  fs.writeFileSync(
    hermesUserFile,
    "Prefers concise diffs\n§\nUses Vietnamese and English",
    "utf8"
  );
});

afterAll(() => {
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("sessionSearch", () => {
  it("sanitizes FTS5 queries by quoting terms and stripping double quotes", () => {
    expect(sanitizeFtsQuery('proxy OR "gateway*')).toBe('"proxy" "OR" "gateway*"');
    expect(sanitizeFtsQuery("   ")).toBe("");
  });

  it("searches across hermes state.db, antigravity.db, and claude memory files with redaction and snippet cap", () => {
    const res = searchCrossHarnessSessions({ query: "proxy_gateway", harness: "all", limit: 20 }, envFixture);
    expect(res.total).toBe(3);
    const harnesses = new Set(res.hits.map((h) => h.harness));
    expect(harnesses.has("hermes")).toBe(true);
    expect(harnesses.has("antigravity")).toBe(true);
    expect(harnesses.has("claude")).toBe(true);

    for (const hit of res.hits) {
      expect(hit.snippet.length).toBeLessThanOrEqual(300);
      expect(hit.snippet).not.toContain("sk-testsecret1234567890");
      expect(hit.snippet).not.toContain("ghp_abcdefghijklmnop123456");
      expect(typeof hit.score).toBe("number");
      expect(hit.source).toBeTruthy();
      expect(hit.title).toBeTruthy();
    }
  });

  it("escapes LIKE wildcards and handles FTS syntax injection safely", () => {
    const likeRes = searchCrossHarnessSessions(
      { query: "100%_coverage", harness: "antigravity", limit: 10 },
      envFixture
    );
    expect(likeRes.total).toBe(1);
    expect(likeRes.hits[0].source).toContain("session_summaries");

    const injectionRes = searchCrossHarnessSessions(
      { query: 'proxy OR NOT (content:*) "unclosed', harness: "hermes", limit: 10 },
      envFixture
    );
    expect(Array.isArray(injectionRes.hits)).toBe(true);
  });

  it("clamps limit to 1..100 and returns empty hits for blank query", () => {
    const blank = searchCrossHarnessSessions({ query: "   ", limit: 500 }, envFixture);
    expect(blank.limit).toBe(100);
    expect(blank.total).toBe(0);
    expect(blank.hits).toEqual([]);

    const minClamped = searchCrossHarnessSessions({ query: "proxy_gateway", limit: 0 }, envFixture);
    expect(minClamped.limit).toBe(1);
    expect(minClamped.hits.length).toBe(1);
  });

  it("falls back to LIKE when antigravity.db lacks observations_fts", () => {
    const fallbackRoot = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ss-fallback-"));
    try {
      const vaultDir = path.join(fallbackRoot, ".gemini", "memory", "vault");
      fs.mkdirSync(vaultDir, { recursive: true });
      const db = new DatabaseSync(path.join(vaultDir, "antigravity.db"));
      db.exec(`
        CREATE TABLE observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL,
          title TEXT,
          subtitle TEXT,
          narrative TEXT,
          created_at INTEGER NOT NULL
        );
      `);
      db.prepare(
        "INSERT INTO observations (project_id, title, subtitle, narrative, created_at) VALUES (?, ?, ?, ?, ?)"
      ).run("p1", "Fallback note", "sub", "Matches 50%_off literal token", 1781715636237);
      db.close();

      const res = searchCrossHarnessSessions(
        { query: "50%_off", harness: "gemini", limit: 10 },
        { NATIVE_CONTROL_HOME: fallbackRoot, AG_ROOT: path.join(fallbackRoot, ".gemini") }
      );
      expect(res.total).toBe(1);
      expect(res.hits[0].snippet).toContain("50%_off");
    } finally {
      fs.rmSync(fallbackRoot, { recursive: true, force: true });
    }
  });

  it("reads bounded memory snapshot with caps 2200/1375", () => {
    const snap = getBoundedMemorySnapshot(envFixture);
    expect(snap.files.memory.cap).toBe(2200);
    expect(snap.files.user.cap).toBe(1375);
    expect(snap.files.memory.exists).toBe(true);
    expect(snap.files.user.exists).toBe(true);
    expect(snap.files.memory.entries.length).toBe(2);
    expect(snap.files.user.entries.length).toBe(2);
    expect(snap.files.memory.overCap).toBe(false);
    expect(snap.totalCap).toBe(3575);
  });

  it("proposes bounded memory writes to memory-pending.json (0600) without modifying Hermes files", () => {
    const beforeMemory = fs.readFileSync(hermesMemoryFile, "utf8");
    const beforeUser = fs.readFileSync(hermesUserFile, "utf8");

    const addRes = proposeBoundedMemoryWrite(
      { target: "MEMORY.md", operation: "add", content: "Use read-only SQLite for sessionSearch" },
      envFixture
    );
    expect(addRes.ok).toBe(true);
    expect(addRes.pendingCount).toBe(1);
    expect(addRes.proposal.target).toBe("MEMORY.md");
    expect(addRes.proposal.operation).toBe("add");
    expect(addRes.proposal.cap).toBe(2200);

    const replaceRes = proposeBoundedMemoryWrite(
      {
        target: "USER.md",
        operation: "replace",
        oldSubstring: "Prefers concise diffs",
        content: "Prefers minimal diffs",
      },
      envFixture
    );
    expect(replaceRes.ok).toBe(true);
    expect(replaceRes.pendingCount).toBe(2);

    const pending = listPendingMemory(envFixture);
    expect(pending.count).toBe(2);
    expect(fs.statSync(pending.pendingPath).mode & 0o777).toBe(0o600);

    expect(fs.readFileSync(hermesMemoryFile, "utf8")).toBe(beforeMemory);
    expect(fs.readFileSync(hermesUserFile, "utf8")).toBe(beforeUser);

    expect(() =>
      proposeBoundedMemoryWrite(
        { target: "USER.md", operation: "add", content: "a".repeat(1400) },
        envFixture
      )
    ).toThrow(/exceeds cap/);

    expect(() =>
      proposeBoundedMemoryWrite(
        { target: "OTHER.md", operation: "add", content: "nope" },
        envFixture
      )
    ).toThrow(/Invalid target/);
  });

  it("approves and rejects pending memory proposals atomically with 0600, redaction, and cap checks", () => {
    const beforePending = listPendingMemory(envFixture);
    expect(beforePending.count).toBe(2);
    const [firstProposal, secondProposal] = beforePending.proposals;

    const rejectRes = rejectPendingMemory(
      secondProposal.id,
      { reason: "superseded sk-rejectsecret1234567890" },
      envFixture
    );
    expect(rejectRes.ok).toBe(true);
    expect(rejectRes.action).toBe("rejected");
    expect(rejectRes.proposalId).toBe(secondProposal.id);
    expect(rejectRes.reason).not.toContain("sk-rejectsecret1234567890");
    expect(rejectRes.pendingCount).toBe(1);
    expect(fs.readFileSync(hermesUserFile, "utf8")).not.toContain("Prefers minimal diffs");

    const approveRes = approvePendingMemory(firstProposal.id, envFixture);
    expect(approveRes.ok).toBe(true);
    expect(approveRes.action).toBe("approved");
    expect(approveRes.proposalId).toBe(firstProposal.id);
    expect(approveRes.pendingCount).toBe(0);
    expect(fs.statSync(hermesMemoryFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(hermesMemoryFile, "utf8")).toContain("Use read-only SQLite for sessionSearch");
    expect(listPendingMemory(envFixture).count).toBe(0);

    const overflowRes = proposeBoundedMemoryWrite(
      { target: "USER.md", operation: "add", content: "b".repeat(1200) },
      envFixture
    );
    fs.writeFileSync(hermesUserFile, "c".repeat(300), "utf8");
    expect(() => approvePendingMemory(overflowRes.proposal.id, envFixture)).toThrow(/exceeds cap/);
    expect(() => approvePendingMemory("missing-id", envFixture)).toThrow(/not found/);
    expect(() => rejectPendingMemory("missing-id", {}, envFixture)).toThrow(/not found/);
  });
});
