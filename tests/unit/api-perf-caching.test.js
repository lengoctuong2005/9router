import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("/v1/models caching and parallel fetch", () => {
  const dbMock = {
    getProviderConnections: vi.fn(),
    getCombos: vi.fn(async () => []),
    getCustomModels: vi.fn(async () => []),
    getModelAliases: vi.fn(async () => ({})),
    getSettings: vi.fn(async () => ({ modelsCacheTtlSec: 30 })),
  };
  const keyAccessMock = {
    getKeyAccessContext: vi.fn(async () => null),
    filterModelsListForKey: vi.fn(async (_ctx, list) => list),
  };

  beforeEach(() => {
    vi.resetModules();
    dbMock.getProviderConnections.mockReset();
    dbMock.getCombos.mockResolvedValue([]);
    dbMock.getCustomModels.mockResolvedValue([]);
    dbMock.getModelAliases.mockResolvedValue({});
    dbMock.getSettings.mockResolvedValue({ modelsCacheTtlSec: 30 });
    keyAccessMock.getKeyAccessContext.mockResolvedValue(null);
    keyAccessMock.filterModelsListForKey.mockImplementation(async (_ctx, list) => list);
  });

  async function loadModelsRoute() {
    vi.doMock("@/lib/localDb", () => dbMock);
    vi.doMock("@/lib/disabledModelsDb", () => ({
      getDisabledModels: vi.fn(async () => ({})),
    }));
    vi.doMock("@/sse/services/keyAccess.js", () => keyAccessMock);
    return import("../../src/app/api/v1/models/route.js");
  }

  it("caches GET responses, deduplicates concurrent builds, supports ?fresh=1, ttl=0, scope keys, and invalidation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ models: [] }) })));
    try {
      const mod = await loadModelsRoute();
      mod.invalidateModelsCache();

      let resolveConn;
      dbMock.getProviderConnections.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveConn = () =>
              resolve([
                {
                  id: "c1",
                  provider: "openai",
                  isActive: true,
                  providerSpecificData: { enabledModels: ["gpt-4o"] },
                },
              ]);
          })
      );

      const p1 = mod.GET(new Request("http://127.0.0.1/v1/models"));
      const p2 = mod.GET(new Request("http://127.0.0.1/v1/models"));
      await new Promise((r) => setTimeout(r, 10));
      dbMock.getProviderConnections.mockResolvedValue([
        {
          id: "c1",
          provider: "openai",
          isActive: true,
          providerSpecificData: { enabledModels: ["gpt-4o"] },
        },
      ]);
      resolveConn();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(dbMock.getProviderConnections).toHaveBeenCalledTimes(1);

      const r3 = await mod.GET(new Request("http://127.0.0.1/v1/models"));
      expect(r3.status).toBe(200);
      expect(dbMock.getProviderConnections).toHaveBeenCalledTimes(1);

      await mod.GET(new Request("http://127.0.0.1/v1/models?fresh=1"));
      expect(dbMock.getProviderConnections).toHaveBeenCalledTimes(2);

      expect(typeof globalThis.__9routerInvalidateModelsCache).toBe("function");
      globalThis.__9routerInvalidateModelsCache();
      await mod.GET(new Request("http://127.0.0.1/v1/models"));
      expect(dbMock.getProviderConnections).toHaveBeenCalledTimes(3);

      keyAccessMock.getKeyAccessContext.mockResolvedValueOnce({ keyId: "key-a" });
      await mod.GET(new Request("http://127.0.0.1/v1/models"));
      expect(dbMock.getProviderConnections).toHaveBeenCalledTimes(4);

      dbMock.getSettings.mockResolvedValue({ modelsCacheTtlSec: 0 });
      await mod.GET(new Request("http://127.0.0.1/v1/models"));
      await mod.GET(new Request("http://127.0.0.1/v1/models"));
      expect(dbMock.getProviderConnections).toHaveBeenCalledTimes(6);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 15000);

  it("bounds slow compatible provider fetches to ~2000ms in parallel", async () => {
    const mod = await loadModelsRoute();
    mod.invalidateModelsCache();

    dbMock.getProviderConnections.mockResolvedValue([
      {
        id: "compat-1",
        provider: "openai-compatible-test1",
        isActive: true,
        apiKey: "k1",
        providerSpecificData: { baseUrl: "http://127.0.0.1:59991/v1" },
      },
      {
        id: "compat-2",
        provider: "openai-compatible-test2",
        isActive: true,
        apiKey: "k2",
        providerSpecificData: { baseUrl: "http://127.0.0.1:59992/v1" },
      },
    ]);

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })
    );

    try {
      const start = Date.now();
      const models = await mod.buildModelsList(["llm"]);
      const elapsed = Date.now() - start;
      expect(Array.isArray(models)).toBe(true);
      expect(elapsed).toBeLessThan(3500);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("shadowBackup listBackups cache", () => {
  it("caches listBackups by backup root and invalidates on backup, restore, and prune", async () => {
    const homeDir = makeTempDir("9r-shadow-home-");
    const workDir = makeTempDir("9r-shadow-work-");
    const targetFile = path.join(workDir, "sample.txt");
    fs.writeFileSync(targetFile, "v1", "utf8");

    const env = { ...process.env, HOME: homeDir, NATIVE_CONTROL_HOME: homeDir };
    const shadow = await import("../../src/lib/agents/shadowBackup.js");

    const b1 = shadow.backup([targetFile], { env, now: 1_700_000_000_000 });
    const firstList = shadow.listBackups(env);
    expect(firstList).toHaveLength(1);
    expect(firstList[0].id).toBe(b1.id);

    const spy = vi.spyOn(fs, "readdirSync");
    const secondList = shadow.listBackups(env);
    expect(secondList).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    fs.writeFileSync(targetFile, "v2", "utf8");
    shadow.restore(b1.id, { env, force: true });
    expect(fs.readFileSync(targetFile, "utf8")).toBe("v1");

    const afterRestoreSpy = vi.spyOn(fs, "readdirSync");
    shadow.listBackups(env);
    expect(afterRestoreSpy).toHaveBeenCalled();
    afterRestoreSpy.mockRestore();

    shadow.prune(0, { env, now: 1_800_000_000_000 });
    const afterPrune = shadow.listBackups(env);
    expect(afterPrune).toHaveLength(0);
  });
});

describe("native-agents GET O(1) poll", () => {
  it("returns unchanged without running sweep when sinceRev matches getBoardRev", async () => {
    vi.resetModules();
    const detectOrphans = vi.fn(() => ({ orphaned: [] }));
    const markStale = vi.fn(() => ({ markedStale: [] }));

    vi.doMock("@/lib/auth/nativeAdminGuard", () => ({
      authorizeAdminRequest: vi.fn(async () => ({ ok: true, settings: {} })),
      jsonResponse: (data, status = 200) => Response.json(data, { status }),
    }));
    vi.doMock("@/lib/agents/agentBoard", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        detectOrphans,
        markStale,
      };
    });
    vi.doMock("@/lib/agents/boardEvents", () => ({
      emitBoardEvent: vi.fn(),
      getBoardRev: vi.fn(() => 42),
    }));

    const { GET } = await import("../../src/app/api/native-agents/route.js");
    const res = await GET(new Request("http://127.0.0.1/api/native-agents?sinceRev=42"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ unchanged: true, rev: 42 });
    expect(detectOrphans).not.toHaveBeenCalled();
    expect(markStale).not.toHaveBeenCalled();
  });
});

describe("hookRegistry listAllHooks cache", () => {
  it("isolates cache by home dir and invalidates on setHooksEnabled", async () => {
    const prevHome = process.env.NATIVE_HOOKS_HOME;
    const homeA = makeTempDir("9r-hooks-a-");
    const homeB = makeTempDir("9r-hooks-b-");
    fs.mkdirSync(path.join(homeA, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(homeB, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(homeA, ".claude", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ command: "echo hookA", timeout: 5 }] } })
    );
    fs.writeFileSync(
      path.join(homeB, ".claude", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ command: "echo hookB", timeout: 5 }] } })
    );

    try {
      const registry = await import("../../src/lib/hooks/hookRegistry.js");

      process.env.NATIVE_HOOKS_HOME = homeA;
      const resA1 = registry.listAllHooks();
      expect(resA1.hooks).toHaveLength(1);
      expect(resA1.hooks[0].commandPreview).toContain("hookA");

      process.env.NATIVE_HOOKS_HOME = homeB;
      const resB = registry.listAllHooks();
      expect(resB.hooks).toHaveLength(1);
      expect(resB.hooks[0].commandPreview).toContain("hookB");

      process.env.NATIVE_HOOKS_HOME = homeA;
      const spy = vi.spyOn(fs, "readFileSync");
      const resA2 = registry.listAllHooks();
      expect(resA2.hooks[0].id).toBe(resA1.hooks[0].id);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();

      await registry.setHooksEnabled([resA1.hooks[0].id], false);
      const resA3 = registry.listAllHooks();
      expect(resA3.hooks[0].enabled).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.NATIVE_HOOKS_HOME;
      else process.env.NATIVE_HOOKS_HOME = prevHome;
    }
  });
});

describe("permissionsRegistry probeStackHealth cache", () => {
  it("caches stack health for 3000ms and bypasses on forceFresh=true", async () => {
    const prevSkip = process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
    delete process.env.NATIVE_PERMISSIONS_SKIP_PROBES;
    const origFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = fetchMock;

    try {
      vi.resetModules();
      const { probeStackHealth } = await import("../../src/lib/permissions/permissionsRegistry.js");
      await probeStackHealth();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await probeStackHealth();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await probeStackHealth({ forceFresh: true });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      globalThis.fetch = origFetch;
      if (prevSkip !== undefined) process.env.NATIVE_PERMISSIONS_SKIP_PROBES = prevSkip;
    }
  });

  it("passes forceFresh=true on GET ?fresh=1 and POST in native-permissions route", async () => {
    vi.resetModules();
    const probeSpy = vi.fn(async () => ({ router: { ok: true }, bridge: { ok: true }, contextforge: { ok: true } }));

    vi.doMock("@/lib/auth/nativeAdminGuard", () => ({
      authorizeAdminRequest: vi.fn(async () => ({ ok: true, settings: {} })),
      jsonResponse: (data, status = 200) => Response.json(data, { status }),
    }));
    vi.doMock("@/lib/localDb", () => ({
      getSettings: vi.fn(async () => ({})),
      updateSettings: vi.fn(async () => ({})),
    }));
    vi.doMock("@/lib/permissions/permissionsRegistry", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        probeStackHealth: probeSpy,
        getPermissionsState: vi.fn(() => ({ claude: {}, hermes: {}, gemini: {}, router: {}, filePermissions: [], mcpClients: [], summary: {} })),
        restartMcpBridge: vi.fn(async () => ({ restarted: true })),
      };
    });

    const { GET, POST } = await import("../../src/app/api/native-permissions/route.js");
    await GET(new Request("http://127.0.0.1/api/native-permissions"));
    expect(probeSpy).toHaveBeenLastCalledWith({ forceFresh: false });

    await GET(new Request("http://127.0.0.1/api/native-permissions?fresh=1"));
    expect(probeSpy).toHaveBeenLastCalledWith({ forceFresh: true });

    await POST(
      new Request("http://127.0.0.1/api/native-permissions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "ops.restartMcpBridge" }),
      })
    );
    expect(probeSpy).toHaveBeenLastCalledWith({ forceFresh: true });
  });
});

describe("activityStore mtime/size/ino cache and lazy redaction", () => {
  it("caches parsed entries by stat and redacts only returned events slice", async () => {
    const prevPath = process.env.NATIVE_ACTIVITY_PATH;
    const dir = makeTempDir("9r-activity-");
    const filePath = path.join(dir, "activity.jsonl");
    process.env.NATIVE_ACTIVITY_PATH = filePath;

    const fakeSk = ["sk", "test", crypto.randomUUID().replace(/-/g, "")].join("-");
    const fakeGhp = ["ghp", crypto.randomUUID().replace(/-/g, "")].join("_");
    const lines = [];
    for (let i = 0; i < 20; i++) {
      lines.push(
        JSON.stringify({
          id: `e-${i}`,
          ts: "2026-01-01T00:00:00.000Z",
          kind: "mcp",
          source: "claude",
          name: "tool",
          server: "srv",
          status: "ok",
          durationMs: 10,
          detail: `call ${i} ${fakeSk} ${fakeGhp}`,
        })
      );
    }
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    try {
      vi.resetModules();
      const store = await import("../../src/lib/activity/activityStore.js");
      const first = store.readActivity({ limit: 3 });
      expect(first.summary.total).toBe(20);
      expect(first.events).toHaveLength(3);
      for (const ev of first.events) {
        expect(ev.detail).not.toContain(fakeSk);
        expect(ev.detail).not.toContain(fakeGhp);
        expect(ev.detail).toContain("[REDACTED]");
      }

      const spy = vi.spyOn(fs, "readFileSync");
      const second = store.readActivity({ limit: 5 });
      expect(second.events).toHaveLength(5);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();

      const qSecret = store.readActivity({ q: fakeSk.slice(3, 15) });
      expect(qSecret.events).toHaveLength(0);
    } finally {
      if (prevPath === undefined) delete process.env.NATIVE_ACTIVITY_PATH;
      else process.env.NATIVE_ACTIVITY_PATH = prevPath;
    }
  });
});

describe("native-mcp local file mtime cache", () => {
  it("caches customPresets and localRegistry across GETs and invalidates on mutations", async () => {
    vi.resetModules();
    const homeDir = makeTempDir("9r-mcp-home-");
    const routerDir = path.join(homeDir, ".9router");
    fs.mkdirSync(routerDir, { recursive: true });
    fs.writeFileSync(
      path.join(routerDir, "mcp-presets.json"),
      JSON.stringify([{ id: "dev", label: "Dev", servers: ["srv1"] }])
    );
    fs.writeFileSync(
      path.join(routerDir, "mcp-servers.json"),
      JSON.stringify({ servers: { srv1: { command: "node", args: ["a.js"], disabled: false } } })
    );

    const prevHome = process.env.NATIVE_CONTROL_HOME;
    const prevCred = process.env.CONTEXTFORGE_TOKEN;
    process.env.NATIVE_CONTROL_HOME = homeDir;
    process.env.CONTEXTFORGE_TOKEN = `fixture-${crypto.randomUUID()}`;

    vi.doMock("@/lib/auth/nativeAdminGuard", () => ({
      authorizeAdminRequest: vi.fn(async () => ({ ok: true, settings: {} })),
      jsonResponse: (data, status = 200) => Response.json(data, { status }),
    }));
    vi.doMock("undici", () => ({
      Agent: class {},
      fetch: vi.fn(async () => new Response(JSON.stringify({ tools: [] }), { status: 200 })),
    }));

    try {
      const { GET, POST } = await import("../../src/app/api/native-mcp/route.js");
      const r1 = await GET(new Request("http://127.0.0.1/api/native-mcp"));
      const b1 = await r1.json();
      expect(b1.customPresets).toHaveLength(1);
      expect(b1.localRegistry.servers).toHaveLength(1);

      const readSpy = vi.spyOn(fs, "readFileSync");
      const r2 = await GET(new Request("http://127.0.0.1/api/native-mcp"));
      const b2 = await r2.json();
      expect(b2.customPresets).toHaveLength(1);
      expect(readSpy).not.toHaveBeenCalled();
      readSpy.mockRestore();

      const saveRes = await POST(
        new Request("http://127.0.0.1/api/native-mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "preset.save", name: "Ops", servers: ["srv1"] }),
        })
      );
      expect(saveRes.status).toBe(200);
      const r3 = await GET(new Request("http://127.0.0.1/api/native-mcp"));
      const b3 = await r3.json();
      expect(b3.customPresets).toHaveLength(2);

      const toggleRes = await POST(
        new Request("http://127.0.0.1/api/native-mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "registry.toggleServer", serverName: "srv1", enabled: false }),
        })
      );
      expect(toggleRes.status).toBe(200);
      const r4 = await GET(new Request("http://127.0.0.1/api/native-mcp"));
      const b4 = await r4.json();
      expect(b4.localRegistry.servers[0].enabled).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.NATIVE_CONTROL_HOME;
      else process.env.NATIVE_CONTROL_HOME = prevHome;
      if (prevCred === undefined) delete process.env.CONTEXTFORGE_TOKEN;
      else process.env.CONTEXTFORGE_TOKEN = prevCred;
    }
  });
});
