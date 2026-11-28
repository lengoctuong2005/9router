import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { handleComboChat, handleFusionAgenticChat } from "../../open-sse/services/combo.js";
import {
  MAX_CACHE_ENTRIES,
  buildRequestDedupKey,
  clearLocalDedupCache,
  getCachedOrExecute,
  getLocalDedupStats,
} from "../../open-sse/services/localDedupCache.js";

const require = createRequire(import.meta.url);
const { paginateMcpList, minifyMcpToolList } = require("../../src/lib/mcp/stdioSseBridge.js");

const log = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-fusion-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@9router.local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "9Router Test"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "app.txt"), "base-line\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return dir;
}

describe("P4-2 Fusion Agentic, Local Dedup Cache, MCP Paging & Minifier", () => {
  const tempDirs = [];

  beforeEach(() => {
    clearLocalDedupCache();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  describe("handleFusionAgenticChat", () => {
    it("creates isolated git worktrees, collects diffs, synthesizes via judge, and cleans up", async () => {
      const repoRoot = createTempGitRepo();
      const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "9r-wt-base-"));
      tempDirs.push(repoRoot, wtBase);

      const seenWorktrees = [];
      let judgePrompt = "";
      let panelIdx = 0;

      const handleSingleModel = async (reqBody, _model, isPanel, meta) => {
        if (isPanel) {
          panelIdx++;
          const tag = `worker-${panelIdx}`;
          expect(meta?.worktreePath).toBeTruthy();
          expect(meta.worktreePath.startsWith(wtBase + path.sep)).toBe(true);
          expect(fs.existsSync(meta.worktreePath)).toBe(true);
          seenWorktrees.push(meta.worktreePath);
          fs.writeFileSync(path.join(meta.worktreePath, "app.txt"), `changed-by-${tag}\n`, "utf8");
          return jsonResponse({
            choices: [{ message: { role: "assistant", content: `Proposal from ${tag}` } }],
          });
        }
        judgePrompt = reqBody.messages[reqBody.messages.length - 1].content;
        return jsonResponse({
          choices: [{ message: { role: "assistant", content: "Synthesized judge answer" } }],
        });
      };

      const res = await handleComboChat({
        body: { messages: [{ role: "user", content: "Refactor app.txt" }], stream: false },
        models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
        handleSingleModel,
        log,
        comboName: "agentic-combo",
        comboStrategy: "fusion-agentic",
        judgeModel: "openai/gpt-4o",
        repoRoot,
        worktreeBaseDir: wtBase,
      });

      expect(res.ok).toBe(true);
      const data = await res.json();
      expect(data.choices[0].message.content).toBe("Synthesized judge answer");
      expect(seenWorktrees).toHaveLength(2);
      expect(new Set(seenWorktrees).size).toBe(2);
      expect(judgePrompt).toContain("[Source 1]");
      expect(judgePrompt).toContain("[Source 2]");
      expect(judgePrompt).toContain("[Source 1 Diff]");
      expect(judgePrompt).toContain("changed-by-worker-1");
      expect(judgePrompt).toContain("changed-by-worker-2");
      expect(judgePrompt).not.toContain("openai/gpt-4o");
      expect(judgePrompt).not.toContain("anthropic/claude-sonnet-4");

      for (const wt of seenWorktrees) {
        expect(fs.existsSync(wt)).toBe(false);
      }
      const wtList = execFileSync("git", ["worktree", "list"], { cwd: repoRoot, encoding: "utf8" });
      expect(wtList).not.toContain("9r-wt-");
    });

    it("cleans up worktrees even when judge throws", async () => {
      const repoRoot = createTempGitRepo();
      const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "9r-wt-err-"));
      tempDirs.push(repoRoot, wtBase);
      const created = [];

      await expect(
        handleFusionAgenticChat({
          body: { messages: [{ role: "user", content: "Fix bug" }] },
          models: ["m1", "m2"],
          repoRoot,
          worktreeBaseDir: wtBase,
          log,
          handleSingleModel: async (_b, m, isPanel, meta) => {
            if (isPanel) {
              created.push(meta.worktreePath);
              return jsonResponse({ choices: [{ message: { content: `ok-${m}` } }] });
            }
            throw new Error("judge exploded");
          },
        })
      ).rejects.toThrow("judge exploded");

      expect(created).toHaveLength(2);
      for (const wt of created) {
        expect(fs.existsSync(wt)).toBe(false);
      }
    });

    it("fails open cleanly when repoRoot is missing or invalid", async () => {
      const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), "9r-non-repo-"));
      tempDirs.push(nonRepo);
      const metas = [];

      const res = await handleFusionAgenticChat({
        body: { messages: [{ role: "user", content: "Hello" }] },
        models: ["m1", "m2"],
        repoRoot: nonRepo,
        log,
        handleSingleModel: async (_b, m, isPanel, meta) => {
          if (isPanel) {
            metas.push(meta);
            return jsonResponse({ choices: [{ message: { content: `ans-${m}` } }] });
          }
          return jsonResponse({ choices: [{ message: { content: "final" } }] });
        },
      });

      expect(res.ok).toBe(true);
      expect(metas).toEqual([undefined, undefined]);
    });
  });

  describe("localDedupCache", () => {
    it("caches successful responses and returns independent clones", async () => {
      let calls = 0;
      const body = { model: "gpt-4o", messages: [{ role: "user", content: "ping" }], temperature: 0 };
      const key = buildRequestDedupKey({ model: "gpt-4o", body });

      const r1 = await getCachedOrExecute({
        key,
        body,
        execute: async () => {
          calls++;
          return jsonResponse({ ok: true, count: calls });
        },
      });
      const r2 = await getCachedOrExecute({
        key,
        body,
        execute: async () => {
          calls++;
          return jsonResponse({ ok: true, count: calls });
        },
      });

      expect(calls).toBe(1);
      expect(await r1.json()).toEqual({ ok: true, count: 1 });
      expect(await r2.json()).toEqual({ ok: true, count: 1 });
      expect(getLocalDedupStats().hits).toBe(1);
    });

    it("coalesces concurrent in-flight identical requests", async () => {
      let calls = 0;
      const body = { model: "gpt-4o", messages: [{ role: "user", content: "concurrent" }], temperature: 0 };
      const key = buildRequestDedupKey({ model: "gpt-4o", body });

      const execute = async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 25));
        return jsonResponse({ value: 42 });
      };

      const [r1, r2, r3] = await Promise.all([
        getCachedOrExecute({ key, body, execute }),
        getCachedOrExecute({ key, body, execute }),
        getCachedOrExecute({ key, body, execute }),
      ]);

      expect(calls).toBe(1);
      expect(await r1.json()).toEqual({ value: 42 });
      expect(await r2.json()).toEqual({ value: 42 });
      expect(await r3.json()).toEqual({ value: 42 });
      expect(getLocalDedupStats().coalesced).toBe(2);
    });

    it("skips cache for stream=true, temperature>0.1 without opt-in, and non-ok responses", async () => {
      let calls = 0;
      const execOk = async () => {
        calls++;
        return jsonResponse({ n: calls });
      };

      await getCachedOrExecute({ body: { stream: true, temperature: 0 }, execute: execOk });
      await getCachedOrExecute({ body: { stream: true, temperature: 0 }, execute: execOk });
      expect(calls).toBe(2);

      await getCachedOrExecute({ body: { temperature: 0.7, messages: [] }, execute: execOk });
      await getCachedOrExecute({ body: { temperature: 0.7, messages: [] }, execute: execOk });
      expect(calls).toBe(4);

      await getCachedOrExecute({ body: { temperature: 0.7, messages: [] }, headers: { "x-9r-cache": "allow" }, execute: execOk });
      await getCachedOrExecute({ body: { temperature: 0.7, messages: [] }, headers: { "x-9r-cache": "allow" }, execute: execOk });
      expect(calls).toBe(6);

      await getCachedOrExecute({ body: { temperature: 0.7, messages: [] }, cacheable: true, execute: execOk });
      await getCachedOrExecute({ body: { temperature: 0.7, messages: [] }, cacheable: true, execute: execOk });
      expect(calls).toBe(7);

      await getCachedOrExecute({ body: { temperature: 0, messages: [{ role: "user", content: "scoped" }] }, scope: "tenant-a", execute: execOk });
      await getCachedOrExecute({ body: { temperature: 0, messages: [{ role: "user", content: "scoped" }] }, scope: "tenant-b", execute: execOk });
      expect(calls).toBe(9);

      const errBody = { temperature: 0, messages: [{ role: "user", content: "fail" }] };
      const err1 = await getCachedOrExecute({
        body: errBody,
        execute: async () => {
          calls++;
          return jsonResponse({ error: "bad" }, 502);
        },
      });
      const err2 = await getCachedOrExecute({
        body: errBody,
        execute: async () => {
          calls++;
          return jsonResponse({ ok: true }, 200);
        },
      });
      expect(err1.status).toBe(502);
      expect(err2.status).toBe(200);
      expect(calls).toBe(11);
    });

    it("evicts LRU entries beyond MAX_CACHE_ENTRIES and wires into handleComboChat on opt-in", async () => {
      for (let i = 0; i < MAX_CACHE_ENTRIES + 5; i++) {
        await getCachedOrExecute({
          body: { temperature: 0, idx: i },
          execute: async () => jsonResponse({ idx: i }),
        });
      }
      expect(getLocalDedupStats().size).toBe(MAX_CACHE_ENTRIES);

      clearLocalDedupCache();
      let comboCalls = 0;
      const body = { messages: [{ role: "user", content: "hi" }], temperature: 0 };
      const r1 = await handleComboChat({
        body,
        models: ["openai/gpt-4o"],
        handleSingleModel: async () => {
          comboCalls++;
          return jsonResponse({ choices: [{ message: { content: "cached" } }] });
        },
        log,
        comboName: "c1",
        comboStrategy: "fallback",
        enableDedupCache: true,
      });
      const r2 = await handleComboChat({
        body,
        models: ["openai/gpt-4o"],
        handleSingleModel: async () => {
          comboCalls++;
          return jsonResponse({ choices: [{ message: { content: "cached" } }] });
        },
        log,
        comboName: "c1",
        comboStrategy: "fallback",
        enableDedupCache: true,
      });
      expect(comboCalls).toBe(1);
      expect((await r1.json()).choices[0].message.content).toBe("cached");
      expect((await r2.json()).choices[0].message.content).toBe("cached");
    });
  });

  describe("stdioSseBridge paging & minifier", () => {
    it("paginates MCP items with cursor and pageSize", () => {
      const all = Array.from({ length: 7 }, (_, i) => ({ name: `tool_${i}` }));
      const p1 = paginateMcpList(all, { pageSize: 3 });
      expect(p1.items.map((x) => x.name)).toEqual(["tool_0", "tool_1", "tool_2"]);
      expect(p1.total).toBe(7);
      expect(p1.pageSize).toBe(3);
      expect(p1.nextCursor).toBeTruthy();

      const p2 = paginateMcpList(all, { cursor: p1.nextCursor, pageSize: 3 });
      expect(p2.items.map((x) => x.name)).toEqual(["tool_3", "tool_4", "tool_5"]);
      expect(p2.nextCursor).toBeTruthy();

      const p3 = paginateMcpList(all, { cursor: p2.nextCursor, pageSize: 3 });
      expect(p3.items.map((x) => x.name)).toEqual(["tool_6"]);
      expect(p3.nextCursor).toBeNull();
    });

    it("minifies MCP tool list descriptions and inputSchema", () => {
      const longDesc = "A".repeat(200);
      const minified = minifyMcpToolList(
        [
          {
            name: "search_docs",
            description: longDesc,
            inputSchema: {
              type: "object",
              required: ["query"],
              additionalProperties: false,
              properties: {
                query: {
                  type: "string",
                  description: "Very verbose description",
                  default: "hello",
                  examples: ["foo", "bar"],
                },
                mode: {
                  type: "string",
                  enum: ["fast", "deep"],
                  default: "fast",
                },
              },
            },
          },
        ],
        { maxDescChars: 50 }
      );

      expect(minified).toEqual([
        {
          name: "search_docs",
          description: `${"A".repeat(47)}...`,
          inputSchema: {
            type: "object",
            required: ["query"],
            properties: {
              query: { type: "string" },
              mode: { type: "string", enum: ["fast", "deep"] },
            },
          },
        },
      ]);
    });
  });
});
