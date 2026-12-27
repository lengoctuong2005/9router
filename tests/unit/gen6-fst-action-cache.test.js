import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  MAX_CACHE_ENTRIES,
  clearLocalDedupCache,
  computePureActionKey,
  putPureActionProof,
  getPureActionProof,
  verifyTurnFstBarrier,
} from "../../open-sse/services/localDedupCache.js";

describe("Gen6 pure-tool content-addressed action cache and FST barrier", () => {
  let tempDir = null;
  const originalDataDir = process.env.DATA_DIR;

  beforeEach(() => {
    clearLocalDedupCache();
  });

  afterEach(() => {
    clearLocalDedupCache();
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  async function createIsolatedDb() {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-gen6-cache-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
    const { getAdapter } = await import("@/lib/db/driver.js");
    return getAdapter();
  }

  describe("computePureActionKey", () => {
    it("produces deterministic 64-char SHA-256 hex digest invariant to object key order", () => {
      const k1 = computePureActionKey({
        toolName: "read_ast",
        args: { b: 2, a: { z: true, m: [1, 2, 3], a: "ok" } },
        subtreeHash: "tree-abc",
        seed: "seed-1",
      });
      const k2 = computePureActionKey({
        toolName: "read_ast",
        args: { a: { a: "ok", m: [1, 2, 3], z: true }, b: 2 },
        subtreeHash: "tree-abc",
        seed: "seed-1",
      });

      expect(k1).toMatch(/^[a-f0-9]{64}$/);
      expect(k1).toBe(k2);
    });

    it("normalizes undefined properties while distinguishing array order, subtreeHash, seed, and toolName", () => {
      const base = computePureActionKey({
        toolName: "grep",
        args: { pattern: "foo", extra: undefined, items: [1, undefined, 2] },
        subtreeHash: "h1",
        seed: "s1",
      });
      const sameOmitted = computePureActionKey({
        toolName: "grep",
        args: { pattern: "foo", items: [1, null, 2] },
        subtreeHash: "h1",
        seed: "s1",
      });
      expect(base).toBe(sameOmitted);

      const diffArray = computePureActionKey({
        toolName: "grep",
        args: { pattern: "foo", items: [2, null, 1] },
        subtreeHash: "h1",
        seed: "s1",
      });
      const diffTool = computePureActionKey({
        toolName: "glob",
        args: { pattern: "foo", items: [1, null, 2] },
        subtreeHash: "h1",
        seed: "s1",
      });
      const diffSubtree = computePureActionKey({
        toolName: "grep",
        args: { pattern: "foo", items: [1, null, 2] },
        subtreeHash: "h2",
        seed: "s1",
      });
      const diffSeed = computePureActionKey({
        toolName: "grep",
        args: { pattern: "foo", items: [1, null, 2] },
        subtreeHash: "h1",
        seed: "s2",
      });

      expect(new Set([base, diffArray, diffTool, diffSubtree, diffSeed]).size).toBe(5);
    });
  });

  describe("pure action proof memory store", () => {
    it("stores and retrieves valid proofs within TTL and expires at deadline", () => {
      const actionKey = computePureActionKey({
        toolName: "hash_tree",
        args: { dir: "src" },
        subtreeHash: "sub-1",
        seed: "seed-9",
      });
      const putRes = putPureActionProof({
        actionKey,
        toolName: "hash_tree",
        inputHash: "in-1",
        subtreeHash: "sub-1",
        seed: "seed-9",
        result: { files: ["a.js", "b.js"], count: 2 },
        ttlMs: 5000,
        now: 10_000,
      });

      expect(putRes.ok).toBe(true);
      expect(putRes.storage).toBe("memory");
      expect(putRes.proofDigest).toMatch(/^[a-f0-9]{64}$/);

      const hit = getPureActionProof({ actionKey, now: 14_999 });
      expect(hit.hit).toBe(true);
      expect(hit.reason).toBe("hit");
      expect(hit.result).toEqual({ files: ["a.js", "b.js"], count: 2 });
      expect(hit.proofDigest).toBe(putRes.proofDigest);

      const expiredExact = getPureActionProof({ actionKey, now: 15_000 });
      expect(expiredExact.hit).toBe(false);
      expect(expiredExact.reason).toBe("expired");
      expect(expiredExact.result).toBeNull();

      const afterDelete = getPureActionProof({ actionKey, now: 12_000 });
      expect(afterDelete.hit).toBe(false);
      expect(afterDelete.reason).toBe("miss");
    });

    it("supports non-expiring ttlMs=null and evicts oldest entries past MAX_CACHE_ENTRIES", () => {
      const firstKey = computePureActionKey({ toolName: "t", args: { i: 0 } });
      putPureActionProof({
        actionKey: firstKey,
        toolName: "t",
        inputHash: "i0",
        result: { i: 0 },
        ttlMs: null,
        now: 1000,
      });

      for (let i = 1; i <= MAX_CACHE_ENTRIES; i++) {
        const k = computePureActionKey({ toolName: "t", args: { i } });
        putPureActionProof({
          actionKey: k,
          toolName: "t",
          inputHash: `i${i}`,
          result: { i },
          ttlMs: null,
          now: 1000 + i,
        });
      }

      expect(getPureActionProof({ actionKey: firstKey, now: 999_999_999 }).hit).toBe(false);
      const lastKey = computePureActionKey({ toolName: "t", args: { i: MAX_CACHE_ENTRIES } });
      const lastHit = getPureActionProof({ actionKey: lastKey, now: 999_999_999 });
      expect(lastHit.hit).toBe(true);
      expect(lastHit.result).toEqual({ i: MAX_CACHE_ENTRIES });
    });

    it("throws on empty actionKey on put and returns invalid_key miss on get", () => {
      expect(() => putPureActionProof({ actionKey: "", toolName: "t", inputHash: "h", result: 1 })).toThrow();
      expect(getPureActionProof({ actionKey: "" })).toEqual({
        hit: false,
        reason: "invalid_key",
        result: null,
      });
    });
  });

  describe("pure action proof SQLite store (pure_action_cache)", () => {
    it("persists proof_digest + serialized result, upserts, and verifies TTL and tampering", async () => {
      const db = await createIsolatedDb();
      const actionKey = computePureActionKey({
        toolName: "analyze_symbol",
        args: { symbol: "getAdapter" },
        subtreeHash: "git-tree-42",
        seed: "det-7",
      });

      const put1 = putPureActionProof({
        actionKey,
        toolName: "analyze_symbol",
        inputHash: "hash-v1",
        subtreeHash: "git-tree-42",
        seed: "det-7",
        result: { refs: 4, pure: true },
        ttlMs: 10_000,
        now: 50_000,
        db,
      });
      expect(put1.storage).toBe("db");

      const hit1 = getPureActionProof({ actionKey, db, now: 55_000 });
      expect(hit1.hit).toBe(true);
      expect(hit1.result).toEqual({ refs: 4, pure: true });
      expect(hit1.proofDigest).toBe(put1.proofDigest);

      expect(getPureActionProof({ actionKey, db, now: 60_000 })).toEqual({
        hit: false,
        reason: "expired",
        result: null,
      });

      putPureActionProof({
        actionKey,
        toolName: "analyze_symbol",
        inputHash: "hash-v2",
        subtreeHash: "git-tree-42",
        seed: "det-7",
        result: { refs: 7, pure: true },
        ttlMs: 10_000,
        now: 70_000,
        db,
      });
      expect(getPureActionProof({ actionKey, db, now: 71_000 }).result).toEqual({ refs: 7, pure: true });

      db.run(`UPDATE pure_action_cache SET result_json = ? WHERE action_key = ?`, [
        JSON.stringify({ refs: 999, pure: false }),
        actionKey,
      ]);
      expect(getPureActionProof({ actionKey, db, now: 71_000 })).toEqual({
        hit: false,
        reason: "tampered",
        result: null,
      });

      db.run(`UPDATE pure_action_cache SET result_json = ?, proof_digest = ? WHERE action_key = ?`, [
        JSON.stringify({ refs: 7, pure: true }),
        "0".repeat(64),
        actionKey,
      ]);
      expect(getPureActionProof({ actionKey, db, now: 71_000 })).toEqual({
        hit: false,
        reason: "tampered",
        result: null,
      });
    });

    it("rejects SQLite metadata tampering on tool_name, seed, or expires_at", async () => {
      const db = await createIsolatedDb();
      const actionKey = computePureActionKey({ toolName: "pure_eval", args: { x: 1 } });

      putPureActionProof({
        actionKey,
        toolName: "pure_eval",
        inputHash: "ih-1",
        subtreeHash: "sh-1",
        seed: "seed-1",
        result: { ok: 1 },
        ttlMs: 60_000,
        now: 1000,
        db,
      });

      db.run(`UPDATE pure_action_cache SET seed = ? WHERE action_key = ?`, ["seed-evil", actionKey]);
      expect(getPureActionProof({ actionKey, db, now: 2000 })).toEqual({
        hit: false,
        reason: "tampered",
        result: null,
      });
    });
  });

  describe("verifyTurnFstBarrier", () => {
    it("accepts empty turns and strict 1:1 matched ToolIntents and ToolReceipts regardless of order", () => {
      const emptyRes = verifyTurnFstBarrier({ toolIntents: [], toolReceipts: [] });
      expect(emptyRes.valid).toBe(true);
      expect(emptyRes.matchedCallIds).toEqual([]);
      expect(emptyRes.errors).toEqual([]);

      const matched = verifyTurnFstBarrier({
        toolIntents: [
          { callId: "call_1", toolName: "read" },
          { call_id: "call_2", toolName: "grep" },
          { id: "call_3", toolName: "glob" },
        ],
        toolReceipts: [
          { callId: "call_3", status: "ok" },
          { callId: "call_1", status: "ok" },
          { call_id: "call_2", status: "ok" },
        ],
      });

      expect(matched.valid).toBe(true);
      expect(matched.matchedCallIds).toEqual(["call_1", "call_2", "call_3"]);
      expect(matched.missingReceiptIds).toEqual([]);
      expect(matched.extraReceiptIds).toEqual([]);
      expect(matched.duplicateIntentIds).toEqual([]);
      expect(matched.duplicateReceiptIds).toEqual([]);
    });

    it("rejects missing receipts and unmatched extra receipts", () => {
      const missingRes = verifyTurnFstBarrier({
        toolIntents: [{ callId: "c1" }, { callId: "c2" }],
        toolReceipts: [{ callId: "c1" }],
      });
      expect(missingRes.valid).toBe(false);
      expect(missingRes.missingReceiptIds).toEqual(["c2"]);
      expect(missingRes.extraReceiptIds).toEqual([]);

      const extraRes = verifyTurnFstBarrier({
        toolIntents: [{ callId: "c1" }],
        toolReceipts: [{ callId: "c1" }, { callId: "c_ghost" }],
      });
      expect(extraRes.valid).toBe(false);
      expect(extraRes.missingReceiptIds).toEqual([]);
      expect(extraRes.extraReceiptIds).toEqual(["c_ghost"]);
    });

    it("rejects duplicate callIds in intents or receipts and missing/invalid callIds", () => {
      const dupIntent = verifyTurnFstBarrier({
        toolIntents: [{ callId: "c1" }, { callId: "c1" }],
        toolReceipts: [{ callId: "c1" }],
      });
      expect(dupIntent.valid).toBe(false);
      expect(dupIntent.duplicateIntentIds).toEqual(["c1"]);

      const dupReceipt = verifyTurnFstBarrier({
        toolIntents: [{ callId: "c1" }],
        toolReceipts: [{ callId: "c1" }, { callId: "c1" }],
      });
      expect(dupReceipt.valid).toBe(false);
      expect(dupReceipt.duplicateReceiptIds).toEqual(["c1"]);

      const invalidIds = verifyTurnFstBarrier({
        toolIntents: [{ callId: "" }, { callId: "c2" }],
        toolReceipts: [{ callId: null }, { callId: "c2" }],
      });
      expect(invalidIds.valid).toBe(false);
      expect(invalidIds.invalidIntentIndices).toEqual([0]);
      expect(invalidIds.invalidReceiptIndices).toEqual([0]);

      const nonArray = verifyTurnFstBarrier({ toolIntents: null, toolReceipts: [] });
      expect(nonArray.valid).toBe(false);
    });
  });
});
