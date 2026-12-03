import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;

function resetDbSingleton() {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  delete globalThis._9routerSettingsCache;
  delete globalThis._9routerNodesCache;
  delete global._connectionMapCache;
  delete global._apiKeyMapCache;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-opt-"));
  process.env.DATA_DIR = tempDir;
  resetDbSingleton();
  vi.resetModules();
});

afterEach(() => {
  resetDbSingleton();
  delete globalThis.__9routerInvalidateModelsCache;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  vi.restoreAllMocks();
});

describe("Settings cache, defaults, and API validation", () => {
  it("provides performance tuning defaults, caches reads with safe cloning, and invalidates on update/importDb/adapter switch", async () => {
    const dbMod = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");

    const s1 = await dbMod.getSettings();
    expect(s1.modelsCacheTtlSec).toBe(30);
    expect(s1.upstreamConnectTimeoutMs).toBe(15000);
    expect(s1.mcpBridgeIdleTimeoutSec).toBe(180);

    s1.modelsCacheTtlSec = 999;
    s1.capacityAdapter.vision.models.push("mutated-model");

    const s2 = await dbMod.getSettings();
    expect(s2.modelsCacheTtlSec).toBe(30);
    expect(s2.capacityAdapter.vision.models).not.toContain("mutated-model");

    const adapter = await getAdapter();
    const getSpy = vi.spyOn(adapter, "get");
    const s3 = await dbMod.getSettings();
    expect(s3.modelsCacheTtlSec).toBe(30);
    expect(getSpy).not.toHaveBeenCalled();
    getSpy.mockRestore();

    await dbMod.updateSettings({ modelsCacheTtlSec: 60 });
    const s4 = await dbMod.getSettings();
    expect(s4.modelsCacheTtlSec).toBe(60);
    expect(s4.capacityAdapter.vision.models).not.toContain("mutated-model");

    const exported = await dbMod.exportDb();
    exported.settings = { modelsCacheTtlSec: 120 };
    await dbMod.importDb(exported);
    const s5 = await dbMod.getSettings();
    expect(s5.modelsCacheTtlSec).toBe(120);

    const tempDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "9router-opt2-"));
    try {
      try { global._dbAdapter?.instance?.close?.(); } catch {}
      delete global._dbAdapter;
      process.env.DATA_DIR = tempDir2;
      vi.resetModules();
      const dbMod2 = await import("@/lib/db/index.js");
      const s6 = await dbMod2.getSettings();
      expect(s6.modelsCacheTtlSec).toBe(30);
    } finally {
      try { global._dbAdapter?.instance?.close?.(); } catch {}
      fs.rmSync(tempDir2, { recursive: true, force: true });
    }
  });

  it("validates numeric bounds in PATCH /api/settings and invokes __9routerInvalidateModelsCache", async () => {
    const { PATCH } = await import("@/app/api/settings/route.js");
    const invalidateSpy = vi.fn();
    globalThis.__9routerInvalidateModelsCache = invalidateSpy;

    const badPayloads = [
      { modelsCacheTtlSec: -1 },
      { modelsCacheTtlSec: 301 },
      { modelsCacheTtlSec: 12.5 },
      { modelsCacheTtlSec: "30" },
      { modelsCacheTtlSec: null },
      { upstreamConnectTimeoutMs: 4999 },
      { upstreamConnectTimeoutMs: 180001 },
      { upstreamConnectTimeoutMs: 15000.2 },
      { mcpBridgeIdleTimeoutSec: 29 },
      { mcpBridgeIdleTimeoutSec: 1801 },
    ];

    for (const payload of badPayloads) {
      const req = new Request("http://localhost/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const res = await PATCH(req);
      expect(res.status).toBe(400);
    }
    expect(invalidateSpy).not.toHaveBeenCalled();

    const okReq = new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        modelsCacheTtlSec: 0,
        upstreamConnectTimeoutMs: 5000,
        mcpBridgeIdleTimeoutSec: 1800,
      }),
    });
    const okRes = await PATCH(okReq);
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.modelsCacheTtlSec).toBe(0);
    expect(body.upstreamConnectTimeoutMs).toBe(5000);
    expect(body.mcpBridgeIdleTimeoutSec).toBe(1800);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });
});

describe("Connections, nodes cache, and per-provider auth mutex", () => {
  it("checks active connections via hasActiveProviderConnection and routes bare claude models", async () => {
    const dbMod = await import("@/lib/db/index.js");
    const { getModelInfo } = await import("@/sse/services/model.js");

    expect(await dbMod.hasActiveProviderConnection("claude")).toBe(false);

    const inactive = await dbMod.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "inactive-claude",
      accessToken: "tok-1",
      isActive: false,
    });
    expect(inactive.isActive).toBe(false);
    expect(await dbMod.hasActiveProviderConnection("claude")).toBe(false);

    await dbMod.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "active-claude",
      accessToken: "tok-2",
      isActive: true,
    });
    expect(await dbMod.hasActiveProviderConnection("claude")).toBe(true);
    expect(await getModelInfo("claude-sonnet-5-5")).toEqual({
      provider: "claude",
      model: "claude-sonnet-5-5",
    });
  });

  it("caches getProviderNodes with 10s TTL and invalidates on create/update/delete/importDb", async () => {
    const dbMod = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");

    const n1 = await dbMod.createProviderNode({
      type: "openai-compatible",
      name: "Node 1",
      prefix: "n1",
      apiType: "chat",
      baseUrl: "https://example.com/v1",
    });

    const first = await dbMod.getProviderNodes();
    expect(first).toHaveLength(1);
    first[0].name = "mutated";

    const adapter = await getAdapter();
    const allSpy = vi.spyOn(adapter, "all");
    const cached = await dbMod.getProviderNodes({ type: "openai-compatible" });
    expect(cached).toHaveLength(1);
    expect(cached[0].name).toBe("Node 1");
    expect(allSpy).not.toHaveBeenCalled();
    allSpy.mockRestore();

    await dbMod.updateProviderNode(n1.id, { name: "Node 1 Updated" });
    const afterUpdate = await dbMod.getProviderNodes();
    expect(afterUpdate[0].name).toBe("Node 1 Updated");

    await dbMod.deleteProviderNode(n1.id);
    expect(await dbMod.getProviderNodes()).toHaveLength(0);

    const exported = await dbMod.exportDb();
    exported.providerNodes = [{
      id: "imported-node",
      type: "anthropic-compatible",
      name: "Imported",
      prefix: "imp",
      apiType: "messages",
      baseUrl: "https://imp.example.com",
    }];
    await dbMod.importDb(exported);
    const afterImport = await dbMod.getProviderNodes({ type: "anthropic-compatible" });
    expect(afterImport).toHaveLength(1);
    expect(afterImport[0].id).toBe("imported-node");
  });

  it("serializes same-provider auth selection without blocking different providers and cleans up mutex map", async () => {
    let releaseOpenai;
    const openaiGate = new Promise((resolve) => { releaseOpenai = resolve; });
    const events = [];

    vi.doMock("@/lib/localDb", async () => {
      const actual = await vi.importActual("@/lib/db/index.js");
      return {
        ...actual,
        getSettings: vi.fn(async () => ({ fallbackStrategy: "fill-first", providerStrategies: {} })),
        getProxyPools: vi.fn(async () => []),
        getProviderConnections: vi.fn(async ({ provider }) => {
          events.push(`start:${provider}`);
          if (provider === "openai") {
            await openaiGate;
          }
          events.push(`end:${provider}`);
          return [{
            id: `${provider}-conn-1`,
            provider,
            authType: "apikey",
            apiKey: `key-${provider}`,
            isActive: true,
          }];
        }),
      };
    });

    const { getProviderCredentials } = await import("@/sse/services/auth.js");

    const pOpenai1 = getProviderCredentials("openai");
    const pOpenai2 = getProviderCredentials("openai");
    const pAnthropic = getProviderCredentials("anthropic");

    const anthRes = await pAnthropic;
    expect(anthRes.connectionId).toBe("anthropic-conn-1");
    expect(events).toContain("end:anthropic");
    expect(events).not.toContain("end:openai");

    releaseOpenai();
    const [o1, o2] = await Promise.all([pOpenai1, pOpenai2]);
    expect(o1.connectionId).toBe("openai-conn-1");
    expect(o2.connectionId).toBe("openai-conn-1");

    const firstStartIdx = events.indexOf("start:openai");
    const firstEndIdx = events.indexOf("end:openai");
    const secondStartIdx = events.lastIndexOf("start:openai");
    expect(firstStartIdx).toBeGreaterThanOrEqual(0);
    expect(firstEndIdx).toBeGreaterThan(firstStartIdx);
    expect(secondStartIdx).toBeGreaterThan(firstEndIdx);
  });
});

describe("SQLite WAL, covering index, and usageRepo cached maps", () => {
  it("creates idx_uh_ts_metrics covering index and uses PASSIVE periodic WAL checkpoint in adapters", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    const indexes = db.all(`PRAGMA index_list(usageHistory)`).map((i) => i.name);
    expect(indexes).toContain("idx_uh_ts_metrics");

    const adapterFiles = [
      "src/lib/db/adapters/betterSqliteAdapter.js",
      "src/lib/db/adapters/nodeSqliteAdapter.js",
      "src/lib/db/adapters/bunSqliteAdapter.js",
    ];
    for (const rel of adapterFiles) {
      const content = fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
      expect(content).toContain("wal_checkpoint(");
      expect(content).toContain("PASSIVE");
      expect(content).toContain("wal_checkpoint(TRUNCATE)");
    }
  });

  it("reuses cached connection and apiKey maps in getUsageStats and getRecentLogs", async () => {
    const dbMod = await import("@/lib/db/index.js");
    const conn = await dbMod.createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "Primary OpenAI",
      apiKey: "sk-1",
      isActive: true,
    });
    await dbMod.createApiKey("Test Key", "machine-1");

    await dbMod.saveRequestUsage({
      timestamp: new Date().toISOString(),
      provider: "openai",
      model: "gpt-4o",
      connectionId: conn.id,
      tokens: { prompt_tokens: 15, completion_tokens: 25 },
      status: "ok",
    });

    const stats1 = await dbMod.getUsageStats("24h");
    expect(stats1.totalRequests).toBe(1);
    expect(stats1.byAccount[`gpt-4o (openai - Primary OpenAI)`]).toBeDefined();

    const logs1 = await dbMod.getRecentLogs(10);
    expect(logs1).toHaveLength(1);
    expect(logs1[0]).toContain("Primary OpenAI");

    const connRepo = await import("@/lib/db/repos/connectionsRepo.js");
    const keyRepo = await import("@/lib/db/repos/apiKeysRepo.js");
    const connSpy = vi.spyOn(connRepo, "getProviderConnections");
    const keySpy = vi.spyOn(keyRepo, "getApiKeys");

    const stats2 = await dbMod.getUsageStats("24h");
    const logs2 = await dbMod.getRecentLogs(10);
    expect(stats2.totalRequests).toBe(1);
    expect(logs2).toHaveLength(1);
    expect(connSpy).not.toHaveBeenCalled();
    expect(keySpy).not.toHaveBeenCalled();
  });
});
