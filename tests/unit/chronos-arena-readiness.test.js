import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthorizeAdminRequest = vi.fn();
const isolatedRoot = vi.hoisted(() => {
  const mod = process.getBuiltinModule("node:fs");
  const osMod = process.getBuiltinModule("node:os");
  const pathMod = process.getBuiltinModule("node:path");
  const root = mod.mkdtempSync(pathMod.join(osMod.tmpdir(), "chronos-arena-hoisted-"));
  process.env.HOME = root;
  process.env.DATA_DIR = pathMod.join(root, "data");
  return root;
});

vi.mock("@/lib/auth/nativeAdminGuard", () => ({
  NO_STORE_HEADERS: { "Cache-Control": "no-store" },
  jsonResponse: (body, status = 200) =>
    NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } }),
  authorizeAdminRequest: (...args) => mockAuthorizeAdminRequest(...args),
}));

import { closeAgentBoardDb } from "@/lib/agents/agentBoard";
import {
  recordCircuitFailure,
  resetAccountConcurrency,
} from "@/sse/services/accountConcurrency.js";
import {
  assessArenaReadiness,
  runSafeArenaComparison,
} from "@/sse/services/systemoneRouter.js";
import { GET as getFlightRecorder } from "@/app/api/flight-recorder/route";
import { GET as getFlightRecorderArena } from "@/app/api/flight-recorder/arena/route";

describe("Chronos Arena readiness & allowlist deduplication", () => {
  let tempDir;
  let prevHome;
  let prevDataDir;
  let prevBoardDb;
  let prevChronos;
  let prevAllowlist;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "chronos-arena-readiness-"));
    prevHome = process.env.HOME;
    prevDataDir = process.env.DATA_DIR;
    prevBoardDb = process.env.AGENT_BOARD_DB;
    prevChronos = process.env.CHRONOS_ENABLED;
    prevAllowlist = process.env.CHRONOS_ARENA_ALLOWLIST;

    process.env.HOME = tempDir;
    process.env.DATA_DIR = path.join(tempDir, "data");
    process.env.AGENT_BOARD_DB = path.join(tempDir, "agent-board.db");
    process.env.CHRONOS_ENABLED = "1";
    delete process.env.CHRONOS_ARENA_ALLOWLIST;
    resetAccountConcurrency();
    mockAuthorizeAdminRequest.mockResolvedValue({ ok: true, settings: {} });
  });

  afterEach(async () => {
    await closeAgentBoardDb({ dbPath: process.env.AGENT_BOARD_DB });
    resetAccountConcurrency();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevBoardDb === undefined) delete process.env.AGENT_BOARD_DB;
    else process.env.AGENT_BOARD_DB = prevBoardDb;
    if (prevChronos === undefined) delete process.env.CHRONOS_ENABLED;
    else process.env.CHRONOS_ENABLED = prevChronos;
    if (prevAllowlist === undefined) delete process.env.CHRONOS_ARENA_ALLOWLIST;
    else process.env.CHRONOS_ARENA_ALLOWLIST = prevAllowlist;
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("reports disabled and empty-allowlist states without live probing", async () => {
    const disabled = await assessArenaReadiness({ env: {} });
    expect(disabled.ok).toBe(false);
    expect(disabled.available).toBe(false);
    expect(disabled.code).toBe("CHRONOS_DISABLED");
    expect(disabled.verification).toBe("configured_only");

    const empty = await assessArenaReadiness({ env: { CHRONOS_ENABLED: "1" } });
    expect(empty.ok).toBe(true);
    expect(empty.available).toBe(false);
    expect(empty.code).toBe("ALLOWLIST_EMPTY");
    expect(empty.providers).toEqual([]);
    expect(empty.readyCount).toBe(0);
    expect(empty.distinctReadyModels).toEqual([]);
  });

  it("deduplicates aliases resolving to the same canonical model and surfaces per-model disabled reasons", async () => {
    recordCircuitFailure("openai:conn-open", Date.now());
    recordCircuitFailure("openai:conn-open", Date.now());
    recordCircuitFailure("openai:conn-open", Date.now());

    const resolver = async (m) => {
      if (m === "openai/gpt-4o" || m === "gpt4o-alias" || m === "oai/gpt-4o") {
        return { provider: "openai", model: "gpt-4o" };
      }
      if (m === "openai/gpt-4o-mini") {
        return { provider: "openai", model: "gpt-4o-mini" };
      }
      if (m === "anthropic/claude-sonnet-4") {
        return { provider: "anthropic", model: "claude-sonnet-4" };
      }
      if (m === "gemini/gemini-2.5-pro") {
        return { provider: "gemini", model: "gemini-2.5-pro" };
      }
      if (m === "groq/llama-3.3-70b") {
        return { provider: "groq", model: "llama-3.3-70b" };
      }
      if (m === "my-combo") {
        return { provider: null, model: "my-combo" };
      }
      return null;
    };

    const credentials = async (provider, _excl, model) => {
      if (provider === "openai" && model === "gpt-4o") return { connectionId: "conn-open" };
      if (provider === "openai" && model === "gpt-4o-mini") return { connectionId: "conn-ok" };
      if (provider === "anthropic") return null;
      if (provider === "gemini") return { connectionId: "conn-rl", allRateLimited: true };
      if (provider === "groq") return { connectionId: "conn-groq" };
      return null;
    };

    const readiness = await assessArenaReadiness({
      resolveModel: resolver,
      getCredentials: credentials,
      getDisabled: async () => ({ groq: ["llama-3.3-70b"] }),
      env: {
        CHRONOS_ENABLED: "1",
        CHRONOS_ARENA_ALLOWLIST: [
          "openai/gpt-4o",
          "gpt4o-alias",
          "anthropic/claude-sonnet-4",
          "gemini/gemini-2.5-pro",
          "groq/llama-3.3-70b",
          "my-combo",
          "openai/gpt-4o-mini",
        ].join(","),
      },
    });

    expect(readiness.available).toBe(false);
    expect(readiness.code).toBe("INSUFFICIENT_READY_MODELS");
    expect(readiness.readyCount).toBe(1);
    expect(readiness.distinctReadyModels).toEqual(["openai/gpt-4o-mini"]);
    expect(readiness.verification).toBe("configured_only");

    const byId = Object.fromEntries(readiness.models.map((m) => [m.id, m]));
    expect(byId["openai/gpt-4o"].reasonCode).toBe("CIRCUIT_OPEN");
    expect(byId["gpt4o-alias"].reasonCode).toBe("DUPLICATE_MODEL");
    expect(byId["anthropic/claude-sonnet-4"].reasonCode).toBe("NO_CREDENTIALS");
    expect(byId["gemini/gemini-2.5-pro"].reasonCode).toBe("ALL_RATE_LIMITED");
    expect(byId["groq/llama-3.3-70b"].reasonCode).toBe("MODEL_DISABLED");
    expect(byId["my-combo"].reasonCode).toBe("MODEL_UNAVAILABLE");
    expect(byId["openai/gpt-4o-mini"].ready).toBe(true);
    expect(byId["openai/gpt-4o-mini"].configured).toBe(true);
    expect(byId["openai/gpt-4o-mini"].verified).toBe(false);
  });

  it("reports available=true only when 2+ distinct canonical models are ready", async () => {
    const readiness = await assessArenaReadiness({
      resolveModel: async (m) => {
        if (m === "fast-gpt") return { provider: "openai", model: "gpt-4o-mini" };
        if (m === "anthropic/claude-sonnet-4") return { provider: "anthropic", model: "claude-sonnet-4" };
        return null;
      },
      getCredentials: async () => ({ connectionId: "fixture-conn" }),
      getDisabled: async () => ({}),
      env: {
        CHRONOS_ENABLED: "1",
        CHRONOS_ARENA_ALLOWLIST: "fast-gpt,anthropic/claude-sonnet-4",
      },
    });

    expect(readiness.available).toBe(true);
    expect(readiness.code).toBeNull();
    expect(readiness.reason).toBeNull();
    expect(readiness.readyCount).toBe(2);
    expect(readiness.distinctReadyModels).toEqual(["openai/gpt-4o-mini", "anthropic/claude-sonnet-4"]);
    expect(readiness.models.every((m) => m.ready && m.configured && m.verified === false)).toBe(true);
  });

  it("rejects canonical alias duplicates and non-allowlisted aliases in runSafeArenaComparison", async () => {
    const dispatchMock = vi.fn(async () => ({ success: true, output: "ok" }));
    const resolver = async (m) => {
      if (m === "openai/gpt-4o" || m === "gpt4o-alias" || m === "unlisted-alias") {
        return { provider: "openai", model: "gpt-4o" };
      }
      if (m === "anthropic/claude-sonnet-4") {
        return { provider: "anthropic", model: "claude-sonnet-4" };
      }
      return null;
    };

    const dupRes = await runSafeArenaComparison({
      prompt: "Compare",
      models: ["openai/gpt-4o", "gpt4o-alias"],
      consentEgress: true,
      dispatchModel: dispatchMock,
      resolveModel: resolver,
      getCredentials: async () => ({ connectionId: "fixture-conn" }),
      getDisabled: async () => ({}),
      env: {
        CHRONOS_ENABLED: "1",
        CHRONOS_ARENA_ALLOWLIST: "openai/gpt-4o,gpt4o-alias,anthropic/claude-sonnet-4",
      },
    });

    expect(dupRes.ok).toBe(false);
    expect(dupRes.status).toBe(400);
    expect(dupRes.code).toBe("INVALID_MODELS");
    expect(dispatchMock).not.toHaveBeenCalled();

    const unlistedRes = await runSafeArenaComparison({
      prompt: "Compare",
      models: ["unlisted-alias", "anthropic/claude-sonnet-4"],
      consentEgress: true,
      dispatchModel: dispatchMock,
      resolveModel: resolver,
      getCredentials: async () => ({ connectionId: "fixture-conn" }),
      getDisabled: async () => ({}),
      env: {
        CHRONOS_ENABLED: "1",
        CHRONOS_ARENA_ALLOWLIST: "openai/gpt-4o,anthropic/claude-sonnet-4",
      },
    });

    expect(unlistedRes.ok).toBe(false);
    expect(unlistedRes.status).toBe(403);
    expect(unlistedRes.code).toBe("MODEL_NOT_ALLOWLISTED");
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("exposes readiness and preserves public contract on GET /api/flight-recorder and GET /api/flight-recorder/arena", async () => {
    process.env.CHRONOS_ARENA_ALLOWLIST = "openai/gpt-4o,anthropic/claude-sonnet-4";

    const listRes = await getFlightRecorder(new Request("http://localhost:20128/api/flight-recorder"));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.providers).toEqual(["openai/gpt-4o", "anthropic/claude-sonnet-4"]);
    expect(listJson.arena.endpoint).toBe("/api/flight-recorder/arena");
    expect(listJson.arena.available).toBe(false);
    expect(listJson.arena.verification).toBe("configured_only");
    expect(listJson.arena.models).toHaveLength(2);
    expect(listJson.arena.models.every((m) => m.reasonCode === "NO_CREDENTIALS" && m.verified === false)).toBe(true);

    const arenaRes = await getFlightRecorderArena(new Request("http://localhost:20128/api/flight-recorder/arena"));
    expect(arenaRes.status).toBe(200);
    const arenaJson = await arenaRes.json();
    expect(arenaJson.available).toBe(false);
    expect(arenaJson.code).toBe("INSUFFICIENT_READY_MODELS");
    expect(arenaJson.readyCount).toBe(0);

    mockAuthorizeAdminRequest.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    const unauthRes = await getFlightRecorderArena(new Request("http://localhost:20128/api/flight-recorder/arena"));
    expect(unauthRes.status).toBe(401);

    delete process.env.CHRONOS_ENABLED;
    const disabledRes = await getFlightRecorderArena(new Request("http://localhost:20128/api/flight-recorder/arena"));
    expect(disabledRes.status).toBe(503);
  });
});
