import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXPIRING_SOON_MS,
  QUARANTINE_PROBE_MS,
  buildProviderHealthHeatmap,
  getQuarantineState,
  recordProviderAuthOutcome,
  unquarantineProvider,
} from "@/lib/providers/healthHeatmap";

const tempDirs = [];

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-health-"));
  tempDirs.push(dir);
  return path.join(dir, "health.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("provider health heatmap & auto-quarantine", () => {
  it("classifies connections into healthy, cooling, expiring, and quarantined buckets", async () => {
    const dbPath = createTempDbPath();
    const now = 1_700_000_000_000;

    await recordProviderAuthOutcome({
      connectionId: "conn-quarantined",
      provider: "openai",
      email: "q@example.com",
      statusCode: 401,
      now,
      dbPath,
    });
    await recordProviderAuthOutcome({
      connectionId: "conn-quarantined",
      provider: "openai",
      email: "q@example.com",
      statusCode: 403,
      now: now + 1000,
      dbPath,
    });

    const quarantineMap = await getQuarantineState({ dbPath, now: now + 1000 });
    const connections = [
      { id: "conn-healthy", provider: "claude", name: "Claude Main", testStatus: "active" },
      { id: "conn-cooling", provider: "gemini", name: "Gemini Pool", rateLimitedUntil: now + 60_000 },
      {
        id: "conn-expiring",
        provider: "codex",
        name: "Codex Soon",
        expiresAt: new Date(now + EXPIRING_SOON_MS - 3_600_000).toISOString(),
      },
      { id: "conn-quarantined", provider: "openai", name: "OpenAI Bad" },
    ];
    const concurrencySnapshot = {
      accounts: [{ connectionId: "conn-healthy", active: 2, effectiveLimit: 6 }],
      openCircuits: [],
    };

    const heatmap = buildProviderHealthHeatmap(connections, concurrencySnapshot, quarantineMap, now);

    expect(heatmap.summary).toEqual({
      total: 4,
      healthy: 1,
      cooling: 1,
      expiring: 1,
      expired: 0,
      quarantined: 1,
    });
    expect(heatmap.buckets.healthy.map((c) => c.id)).toEqual(["conn-healthy"]);
    expect(heatmap.buckets.cooling.map((c) => c.id)).toEqual(["conn-cooling"]);
    expect(heatmap.buckets.expiring.map((c) => c.id)).toEqual(["conn-expiring"]);
    expect(heatmap.buckets.quarantined.map((c) => c.id)).toEqual(["conn-quarantined"]);
  });

  it("transitions to quarantine on 2 consecutive 401/403 responses, triggers alert, and resets on 2xx", async () => {
    const dbPath = createTempDbPath();
    const now = 1_700_000_000_000;
    const onAlert = vi.fn();

    const first = await recordProviderAuthOutcome({
      connectionId: "conn-1",
      provider: "claude",
      email: "a@example.com",
      statusCode: 401,
      now,
      dbPath,
      onAlert,
    });
    expect(first.strikes).toBe(1);
    expect(first.quarantined).toBe(false);
    expect(onAlert).not.toHaveBeenCalled();

    const second = await recordProviderAuthOutcome({
      connectionId: "conn-1",
      provider: "claude",
      email: "a@example.com",
      statusCode: 403,
      now: now + 5000,
      dbPath,
      onAlert,
    });
    expect(second.strikes).toBe(2);
    expect(second.quarantined).toBe(true);
    expect(second.transitionedToQuarantine).toBe(true);
    expect(second.nextProbeAt).toBe(now + 5000 + QUARANTINE_PROBE_MS);
    expect(onAlert).toHaveBeenCalledTimes(1);

    const recovered = await recordProviderAuthOutcome({
      connectionId: "conn-1",
      provider: "claude",
      statusCode: 200,
      now: now + 10_000,
      dbPath,
      onAlert,
    });
    expect(recovered.strikes).toBe(0);
    expect(recovered.quarantined).toBe(false);
  });

  it("reports 15-minute probe readiness and resets state on unquarantine", async () => {
    const dbPath = createTempDbPath();
    const now = 1_700_000_000_000;

    await recordProviderAuthOutcome({ connectionId: "conn-2", provider: "openai", statusCode: 401, now, dbPath });
    await recordProviderAuthOutcome({ connectionId: "conn-2", provider: "openai", statusCode: 401, now, dbPath });

    const beforeProbe = await getQuarantineState({ dbPath, now: now + QUARANTINE_PROBE_MS - 1 });
    expect(beforeProbe["conn-2"].probeReady).toBe(false);

    const atProbe = await getQuarantineState({ dbPath, now: now + QUARANTINE_PROBE_MS });
    expect(atProbe["conn-2"].probeReady).toBe(true);

    const unq = await unquarantineProvider({ connectionId: "conn-2", dbPath });
    expect(unq.quarantined).toBe(false);
    expect(unq.strikes).toBe(0);

    const afterReset = await getQuarantineState({ dbPath, now: now + QUARANTINE_PROBE_MS });
    expect(afterReset["conn-2"].quarantined).toBe(false);
    expect(afterReset["conn-2"].strikes).toBe(0);
  });

  it("redacts sensitive connection fields from heatmap output", () => {
    const connections = [
      {
        id: "conn-redacted",
        provider: "openai",
        name: "Redacted Conn",
        email: "user@example.com",
        accessToken: "alpha",
        refreshToken: "beta",
        apiKey: "gamma",
        idToken: "delta",
        providerSpecificData: {
          sessionToken: "epsilon",
          opendesignControlKey: "zeta",
        },
      },
    ];

    const heatmap = buildProviderHealthHeatmap(connections, null, {}, Date.now());
    const serialized = JSON.stringify(heatmap);

    expect(serialized).not.toContain("alpha");
    expect(serialized).not.toContain("beta");
    expect(serialized).not.toContain("gamma");
    expect(serialized).not.toContain("delta");
    expect(serialized).not.toContain("epsilon");
    expect(serialized).not.toContain("zeta");
    expect(heatmap.items[0].accessToken).toBeUndefined();
    expect(heatmap.items[0].apiKey).toBeUndefined();
    expect(heatmap.items[0].refreshToken).toBeUndefined();
  });

  it("isolates open circuits to exact connection keys without leaking across sibling connections", () => {
    const now = 1_700_000_000_000;
    const connections = [
      { id: "conn-a", provider: "openai", name: "OpenAI A" },
      { id: "conn-b", provider: "openai", name: "OpenAI B" },
    ];
    const snapshot = {
      accounts: [],
      openCircuits: [{ key: "openai:conn-a", state: "open" }],
    };

    const heatmap = buildProviderHealthHeatmap(connections, snapshot, {}, now);
    expect(heatmap.buckets.cooling.map((c) => c.id)).toEqual(["conn-a"]);
    expect(heatmap.buckets.healthy.map((c) => c.id)).toEqual(["conn-b"]);
  });

  it("prioritizes cooling over expiring and separates expired from zero/healthy timestamps", () => {
    const now = 1_700_000_000_000;
    const connections = [
      {
        id: "conn-cooling-and-expiring",
        provider: "codex",
        rateLimitedUntil: now + 30_000,
        expiresAt: now + 60_000,
      },
      {
        id: "conn-expired",
        provider: "claude",
        expiresAt: now - 1000,
      },
      {
        id: "conn-zero-expiry",
        provider: "gemini",
        expiresAt: 0,
      },
      {
        id: "conn-negative-expiry",
        provider: "openai",
        expiresAt: -500,
      },
    ];

    const heatmap = buildProviderHealthHeatmap(connections, null, {}, now);
    expect(heatmap.buckets.cooling.map((c) => c.id)).toEqual(["conn-cooling-and-expiring"]);
    expect(heatmap.buckets.expired.map((c) => c.id)).toEqual(["conn-expired"]);
    expect(heatmap.buckets.expired[0].expired).toBe(true);
    expect(heatmap.buckets.healthy.map((c) => c.id)).toEqual(["conn-zero-expiry", "conn-negative-expiry"]);
    expect(heatmap.buckets.expiring).toEqual([]);
  });
});
