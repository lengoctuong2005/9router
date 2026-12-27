import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  createSeededPrng,
  createVirtualClock,
  createHttpVcr,
  runDeterministicSimulation,
} from "../../src/lib/chronos/dstHarness.js";

const require = createRequire(import.meta.url);
const chaosCli = require("../../cli/src/cli/commands/chaos.js");
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

describe("Gen5 DST Harness, HTTP VCR, and Chaos dst-replay", () => {
  it("produces byte-identical PRNG, events, and traceDigest for identical seeds", async () => {
    const r1 = createSeededPrng("seed-42");
    const r2 = createSeededPrng("seed-42");
    const seq1 = Array.from({ length: 8 }, () => r1());
    const seq2 = Array.from({ length: 8 }, () => r2());
    expect(seq1).toEqual(seq2);

    const buildScenario = () => async ({ rng, clock, emit, createVcr }) => {
      const vcr = createVcr({
        fixtures: [
          { id: "ok-1", method: "POST", url: "https://vcr.local/chat", status: 200, body: { reply: "hi" }, latencyMs: 30 },
        ],
      });
      const stepWait = rng.int(5, 100);
      await Promise.all([
        clock.sleep(stepWait).then(() => emit("woke", { stepWait })),
        Promise.resolve().then(() => clock.advance(stepWait)),
      ]);
      const res = await vcr.fetch("https://vcr.local/chat", { method: "POST" });
      const data = await res.json();
      emit("done", { roll: rng(), reply: data.reply });
      return { now: clock.now(), reply: data.reply, roll: rng.int(1, 9999) };
    };

    const simA = await runDeterministicSimulation({ seed: "alpha-seed", scenarioFn: buildScenario() });
    const simB = await runDeterministicSimulation({ seed: "alpha-seed", scenarioFn: buildScenario() });

    expect(simA.seed).toBe("alpha-seed");
    expect(simA.traceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(simA.traceDigest).toBe(simB.traceDigest);
    expect(JSON.stringify(simA.events)).toBe(JSON.stringify(simB.events));
    expect(simA.result).toEqual(simB.result);
  });

  it("diverges across different seeds in PRNG, events, and traceDigest", async () => {
    const scenarioFn = async ({ rng, clock, emit }) => {
      const jitter = rng.int(10, 500);
      clock.advance(jitter);
      const pick = rng.pick(["a", "b", "c", "d", "e"]);
      emit("sample", { jitter, pick, v: rng() });
      return { jitter, pick };
    };

    const sim1 = await runDeterministicSimulation({ seed: 101, scenarioFn });
    const sim2 = await runDeterministicSimulation({ seed: 202, scenarioFn });

    expect(sim1.traceDigest).not.toBe(sim2.traceDigest);
    expect(JSON.stringify(sim1.events)).not.toBe(JSON.stringify(sim2.events));
  });

  it("replays virtual clock timers in deterministic order", () => {
    const clock = createVirtualClock(1700000000000);
    const fired = [];
    const cancelId = clock.setTimeout(() => fired.push("cancelled"), 15);
    clock.setTimeout(() => fired.push(`second@${clock.now()}`), 20);
    clock.setTimeout(() => fired.push(`first@${clock.now()}`), 10);
    clock.clearTimeout(cancelId);

    const end = clock.advance(25);
    expect(end).toBe(1700000000025);
    expect(fired).toEqual([
      "first@1700000000010",
      "second@1700000000020",
    ]);
  });

  it("replays exact HTTP fixtures and injects 429, ECONNRESET, and truncated-sse faults", async () => {
    const clock = createVirtualClock(1700000000000);
    const rng = createSeededPrng("vcr-test");
    const vcr = createHttpVcr({
      clock,
      rng,
      fixtures: [
        { id: "f-429", method: "POST", url: "https://api.test/v1/chat", fault: "429", retryAfterSec: 3, latencyMs: 10 },
        { id: "f-ok", method: "POST", url: "https://api.test/v1/chat", status: 200, body: { ok: true }, latencyMs: 20 },
        { id: "f-reset", method: "GET", url: "https://api.test/v1/reset", fault: "ECONNRESET" },
        {
          id: "f-sse",
          method: "POST",
          url: "https://api.test/v1/stream",
          fault: "truncated-sse",
          chunks: ['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n', "data: [DONE]\n\n"],
        },
      ],
    });

    const first = await vcr.fetch("https://api.test/v1/chat", { method: "POST" });
    expect(first.status).toBe(429);
    expect(first.headers.get("retry-after")).toBe("3");
    const body429 = await first.json();
    expect(body429.error.code).toBe(429);

    const second = await vcr.fetch("https://api.test/v1/chat", { method: "POST" });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true });
    expect(clock.now()).toBe(1700000000030);

    await expect(vcr.fetch("https://api.test/v1/reset")).rejects.toMatchObject({
      code: "ECONNRESET",
    });

    const sseRes = await vcr.fetch("https://api.test/v1/stream", { method: "POST" });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toBe("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).toContain("hello");
    expect(sseText).not.toContain("[DONE]");

    await expect(vcr.fetch("https://api.test/v1/missing")).rejects.toThrow("VCR fixture miss");
    expect(vcr.history).toHaveLength(4);
  });

  it("drives probabilistic VCR faults deterministically from rng seed", async () => {
    const runFaultBatch = async (seed) =>
      runDeterministicSimulation({
        seed,
        scenarioFn: async ({ createVcr }) => {
          const vcr = createVcr({
            faultRate: 0.75,
            faultTypes: ["429", "ECONNRESET", "truncated-sse"],
            fixtures: [{ url: "https://api.test/probe", status: 200, body: "ok" }],
          });
          const outcomes = [];
          for (let i = 0; i < 6; i += 1) {
            try {
              const res = await vcr.fetch("https://api.test/probe");
              outcomes.push(`${res.status}:${res.headers.get("content-type") || "plain"}`);
            } catch (err) {
              outcomes.push(`ERR:${err.code}`);
            }
          }
          return outcomes;
        },
      });

    const a1 = await runFaultBatch("fault-seed-1");
    const a2 = await runFaultBatch("fault-seed-1");
    const b1 = await runFaultBatch("fault-seed-2");

    expect(a1.traceDigest).toBe(a2.traceDigest);
    expect(a1.result).toEqual(a2.result);
    expect(a1.traceDigest).not.toBe(b1.traceDigest);
  });

  it("supports chaos.js --scenario dst-replay and --seed while keeping default 5 scenarios intact", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const codeDefault = await chaosCli.run(["--json"]);
      expect(codeDefault).toBe(0);
      const defaultPayload = JSON.parse(logSpy.mock.calls.at(-1)[0]);
      expect(defaultPayload.ok).toBe(true);
      expect(defaultPayload.total).toBe(5);
      expect(defaultPayload.failed).toBe(0);

      const codeDst1 = await chaosCli.run(["--scenario", "dst-replay", "--seed", "seed-x", "--json"]);
      expect(codeDst1).toBe(0);
      const dst1 = JSON.parse(logSpy.mock.calls.at(-1)[0]);

      const codeDst2 = await chaosCli.run(["--scenario=dst-replay", "--seed=seed-x", "--json"]);
      expect(codeDst2).toBe(0);
      const dst2 = JSON.parse(logSpy.mock.calls.at(-1)[0]);

      const codeDstDiff = await chaosCli.run(["--scenario", "dst-replay", "--seed", "seed-y", "--json"]);
      expect(codeDstDiff).toBe(0);
      const dstDiff = JSON.parse(logSpy.mock.calls.at(-1)[0]);

      expect(dst1.ok).toBe(true);
      expect(dst1.total).toBe(1);
      expect(dst1.seed).toBe("seed-x");
      expect(dst1.results[0].id).toBe("dst-replay");
      expect(dst1.results[0].traceDigest).toBe(dst2.results[0].traceDigest);
      expect(JSON.stringify(dst1.results[0].events)).toBe(JSON.stringify(dst2.results[0].events));
      expect(dst1.results[0].traceDigest).not.toBe(dstDiff.results[0].traceDigest);
    } finally {
      logSpy.mockRestore();
    }

    const stdout = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "cli/cli.js"), "chaos", "--scenario", "dst-replay", "--seed", "cli-77", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.seed).toBe("cli-77");
    expect(parsed.results[0].id).toBe("dst-replay");
    expect(parsed.results[0].status).toBe("PASS");
  });
});
