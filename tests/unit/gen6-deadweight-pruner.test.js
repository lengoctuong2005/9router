import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearCacheRoi,
  evaluateDeadWeightStages,
  pruneStageWindow,
  recordStageWindowUsage,
} from "../../open-sse/rtk/cacheRoi.js";

const require = createRequire(import.meta.url);
const { runDoctor } = require("../../cli/src/cli/commands/doctor.js");

const DAY_MS = 24 * 60 * 60 * 1000;

function createTempDoctorFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "9r-deadweight-"));
  const homeDir = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const hostsPath = path.join(root, "hosts");
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(hostsPath, "127.0.0.1 localhost\n");
  return { root, homeDir, dataDir, hostsPath };
}

describe("Gen-6 Dead-Weight Stage Pruner", () => {
  beforeEach(() => {
    clearCacheRoi();
  });

  afterEach(() => {
    clearCacheRoi();
  });

  it("classifies zero-invocation and non-positive netSavingsUsd stages as deadWeight within 30-day window", () => {
    const t0 = 1_780_000_000_000;

    recordStageWindowUsage({ stage: "rtk", invocations: 4, savedUsd: 0.42, now: t0 - 2 * DAY_MS });
    recordStageWindowUsage({ stage: "unused-stage", invocations: 0, savedUsd: 0, now: t0 - DAY_MS });
    recordStageWindowUsage({ stage: "zero-roi", invocations: 3, savedUsd: 0.1, now: t0 - 3 * DAY_MS });
    recordStageWindowUsage({ stage: "zero-roi", invocations: 1, savedUsd: -0.1, now: t0 - DAY_MS });
    recordStageWindowUsage({ stage: "negative-roi", invocations: 2, savedUsd: -0.05, now: t0 });
    recordStageWindowUsage({ stage: "float-zero", invocations: 1, savedUsd: 0.1, now: t0 });
    recordStageWindowUsage({ stage: "float-zero", invocations: 1, savedUsd: 0.2, now: t0 });
    recordStageWindowUsage({ stage: "float-zero", invocations: 1, savedUsd: -0.3, now: t0 });

    const dead = evaluateDeadWeightStages({ now: t0, windowDays: 30 });
    expect(dead).toEqual([
      { stage: "unused-stage", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
      { stage: "zero-roi", deadWeight: true, netSavingsUsd: 0, invocations: 4 },
      { stage: "negative-roi", deadWeight: true, netSavingsUsd: -0.05, invocations: 2 },
      { stage: "float-zero", deadWeight: true, netSavingsUsd: 0, invocations: 3 },
    ]);
  });

  it("prunes entries older than 30 days and marks stale-only stages as deadWeight", () => {
    const t0 = 1_780_000_000_000;

    recordStageWindowUsage({ stage: "stale-stage", invocations: 5, savedUsd: 1.5, now: t0 - 31 * DAY_MS });
    recordStageWindowUsage({ stage: "active-stage", invocations: 1, savedUsd: 0.2, now: t0 - 31 * DAY_MS });
    recordStageWindowUsage({ stage: "active-stage", invocations: 2, savedUsd: 0.3, now: t0 - 5 * DAY_MS });
    recordStageWindowUsage({ stage: "boundary-stage", invocations: 1, savedUsd: 0.05, now: t0 - 30 * DAY_MS });

    expect(evaluateDeadWeightStages({ now: t0, windowDays: 30 })).toEqual([
      { stage: "stale-stage", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
    ]);

    const pruned = pruneStageWindow(t0);
    expect(pruned).toBe(2);

    expect(evaluateDeadWeightStages({ now: t0, windowDays: 30 })).toEqual([
      { stage: "stale-stage", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
    ]);

    expect(evaluateDeadWeightStages({ now: t0, windowDays: 4 })).toEqual([
      { stage: "stale-stage", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
      { stage: "active-stage", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
      { stage: "boundary-stage", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
    ]);
  });

  it("surfaces live evaluateDeadWeightStages telemetry in doctor checkRuntimeBloat without breaking summary.total === 12", async () => {
    const fx = createTempDoctorFixture();
    try {
      const healthyReport = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath: fx.hostsPath,
      });
      expect(healthyReport.summary.total).toBe(12);
      const healthyBloat = healthyReport.checks.find((c) => c.id === "runtime_bloat");
      expect(healthyBloat.status).toBe("pass");
      expect(healthyBloat.details.deadWeightStages).toEqual([]);

      recordStageWindowUsage({ stage: "pxpipe", invocations: 2, savedUsd: -0.01 });
      recordStageWindowUsage({ stage: "rtk", invocations: 10, savedUsd: 1.25 });

      const warnReport = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath: fx.hostsPath,
      });
      expect(warnReport.summary.total).toBe(12);
      const warnBloat = warnReport.checks.find((c) => c.id === "runtime_bloat");
      expect(warnBloat.status).toBe("warn");
      expect(warnBloat.details.deadWeightStages).toEqual([
        { stage: "pxpipe", deadWeight: true, netSavingsUsd: -0.01, invocations: 2 },
      ]);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("reads DEAD_WEIGHT.json in doctor checkRuntimeBloat and ignores symlinks or invalid JSON", async () => {
    const fx = createTempDoctorFixture();
    try {
      const deadWeightJson = path.join(fx.dataDir, "DEAD_WEIGHT.json");
      fs.writeFileSync(
        deadWeightJson,
        JSON.stringify([
          { stage: "headroom", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
          { stage: "rtk", deadWeight: false, netSavingsUsd: 2.5, invocations: 20 },
        ])
      );

      const report = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath: fx.hostsPath,
      });
      expect(report.summary.total).toBe(12);
      const bloat = report.checks.find((c) => c.id === "runtime_bloat");
      expect(bloat.status).toBe("warn");
      expect(bloat.details.deadWeightStages).toEqual([
        { stage: "headroom", deadWeight: true, netSavingsUsd: 0, invocations: 0 },
      ]);

      fs.rmSync(deadWeightJson);
      const outside = path.join(fx.root, "outside.json");
      fs.writeFileSync(outside, JSON.stringify([{ stage: "evil", deadWeight: true }]));
      fs.symlinkSync(outside, deadWeightJson);

      const symlinkReport = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath: fx.hostsPath,
      });
      const symlinkBloat = symlinkReport.checks.find((c) => c.id === "runtime_bloat");
      expect(symlinkBloat.status).toBe("pass");
      expect(symlinkBloat.details.deadWeightStages).toEqual([]);

      fs.unlinkSync(deadWeightJson);
      fs.writeFileSync(deadWeightJson, "{broken-json");
      const corruptReport = await runDoctor({
        dataDir: fx.dataDir,
        homeDir: fx.homeDir,
        port: 20128,
        probeNetwork: false,
        hostsPath: fx.hostsPath,
      });
      const corruptBloat = corruptReport.checks.find((c) => c.id === "runtime_bloat");
      expect(corruptBloat.status).toBe("pass");
      expect(corruptBloat.details.deadWeightStages).toEqual([]);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  });
});
