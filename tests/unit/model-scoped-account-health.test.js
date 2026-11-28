import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

const db = vi.hoisted(() => ({ row: null, writes: 0 }));
vi.mock("../../src/lib/db/driver.js", () => ({
  getAdapter: async () => ({
    transaction: fn => fn(),
    get: () => db.row,
    all: () => [db.row],
    run: (sql, params) => {
      if (!sql.startsWith("INSERT INTO providerConnections")) throw new Error("Unexpected SQL in isolated test");
      db.row = Object.fromEntries(["id", "provider", "authType", "name", "email", "priority", "isActive", "data", "createdAt", "updatedAt"].map((key, i) => [key, params[i]]));
      db.writes++;
    },
  }),
}));
vi.mock("@/lib/localDb", async () => {
  const repo = await import("../../src/lib/db/repos/connectionsRepo.js");
  return { getProviderConnections: repo.getProviderConnections, updateProviderConnection: repo.updateProviderConnection };
});
vi.mock("@/lib/network/connectionProxy", () => ({ pickProxyPoolId: vi.fn(), resolveConnectionProxyConfig: vi.fn() }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
const { markAccountUnavailable } = await import("../../src/sse/services/auth.js");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-22T00:00:00Z"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.writes = 0;
  db.row = {
    id: "account", provider: "antigravity", authType: "oauth", name: "isolated", isActive: 1,
    data: JSON.stringify({ testStatus: "active", backoffLevel: 0, modelLock_other: "2026-11-22T01:00:00.000Z" }),
  };
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function state() { return JSON.parse(db.row.data); }

describe("model-scoped error health persistence", () => {
  it("classifies a model 404 without declaring the credential unhealthy", () => {
    expect(checkFallbackError(404, "Model not found")).toMatchObject({ shouldFallback: true, modelScoped: true });
  });

  it("persists a 404 model lock without erasing another model lock through activation", async () => {
    const result = await markAccountUnavailable("account", 404, "Model not found", "antigravity", "missing");
    expect(result.shouldFallback).toBe(true);
    expect(db.writes).toBe(1);
    expect(state()).toMatchObject({
      testStatus: "active", errorCode: 404,
      modelLock_missing: "2026-11-22T00:02:00.000Z",
      modelLock_other: "2026-11-22T01:00:00.000Z",
    });
  });

  it("does not reactivate an already unavailable account on a model failure", async () => {
    db.row.data = JSON.stringify({ ...state(), testStatus: "unavailable" });
    await markAccountUnavailable("account", 404, "Model not found", "antigravity", "missing");
    expect(state().testStatus).toBe("unavailable");
  });

  it("honors the existing NVIDIA model-scoped degraded rule", async () => {
    db.row.provider = "nvidia";
    await markAccountUnavailable("account", 400, "degraded", "nvidia", "degraded-model");
    expect(state()).toMatchObject({ testStatus: "active", "modelLock_degraded-model": "2026-11-22T00:15:00.000Z", modelLock_other: "2026-11-22T01:00:00.000Z" });
  });

  it.each([401, 402, 403, 429])("preserves existing account health handling for %s", async status => {
    await markAccountUnavailable("account", status, "Provider rejected request", "antigravity", "model");
    expect(state()).toMatchObject({ testStatus: "unavailable", errorCode: status, modelLock_other: "2026-11-22T01:00:00.000Z" });
  });

  it.each([401, 402, 403, 429])("keeps account rejection %s unhealthy even when the text matches a model rule", async status => {
    db.row.provider = "nvidia";
    await markAccountUnavailable("account", status, "degraded", "nvidia", "model");
    expect(state()).toMatchObject({ testStatus: "unavailable", errorCode: status });
  });

  it("keeps model-less 404 handling account-wide", async () => {
    await markAccountUnavailable("account", 404, "Endpoint not found", "antigravity");
    expect(state()).toMatchObject({ testStatus: "unavailable", modelLock___all: "2026-11-22T00:02:00.000Z" });
  });

  it("preserves both model locks when requests fail concurrently", async () => {
    await Promise.all(["first", "second"].map(model => markAccountUnavailable("account", 404, "Model not found", "antigravity", model)));
    expect(db.writes).toBe(2);
    expect(state()).toMatchObject({
      testStatus: "active",
      modelLock_first: "2026-11-22T00:02:00.000Z",
      modelLock_second: "2026-11-22T00:02:00.000Z",
      modelLock_other: "2026-11-22T01:00:00.000Z",
    });
  });

  it.each([[401, 404], [404, 401]])("preserves account rejection during concurrent %s and %s errors", async (first, second) => {
    await Promise.all([first, second].map(status => markAccountUnavailable("account", status, "Provider rejected request", "antigravity", `model-${status}`)));
    expect(state()).toMatchObject({
      testStatus: "unavailable",
      "modelLock_model-401": "2026-11-22T00:02:00.000Z",
      "modelLock_model-404": "2026-11-22T00:02:00.000Z",
      modelLock_other: "2026-11-22T01:00:00.000Z",
    });
  });

  it("does not write account state for an ordinary oversized request", async () => {
    expect(await markAccountUnavailable("account", 413, "Request too large", "antigravity", "model")).toEqual({ shouldFallback: false, cooldownMs: 0 });
    expect(db.writes).toBe(0);
  });

  it.each(["antigravity", "agy"])("locks requested entity not found for 6h per model on %s without marking the account unavailable", async provider => {
    db.row.provider = provider;
    const result = await markAccountUnavailable("account", 404, "Requested entity was not found.", provider, "gemini-4-argon-high");
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 6 * 60 * 60 * 1000 });
    expect(state()).toMatchObject({
      testStatus: "active",
      errorCode: 404,
      "modelLock_gemini-4-argon-high": "2026-11-22T06:00:00.000Z",
      modelLock_other: "2026-11-22T01:00:00.000Z",
    });
  });
});
