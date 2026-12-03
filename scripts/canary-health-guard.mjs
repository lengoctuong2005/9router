import { pathToFileURL } from "node:url";
import { restoreReleaseSnapshot, verifyReleaseSnapshot } from "./release-snapshot.mjs";

export const DEFAULT_THRESHOLDS = Object.freeze({
  maxRestarts: 2,
  max5xxRate: 0.05,
  minRequestsFor5xxRate: 1,
  maxConsecutiveUnhealthy: 3,
  maxRssMb: 1024,
  maxRssSlopeMb: 32,
  minLeakSamples: 3,
  sampleCount: 5,
  sampleIntervalMs: 5000,
  requestTimeoutMs: 3000,
});

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractRssMb(sample) {
  const direct = finiteNumber(sample?.rssMb);
  if (direct !== null) return direct;
  const bytes = finiteNumber(sample?.rssBytes);
  if (bytes !== null) return bytes / (1024 * 1024);
  const rawRss = finiteNumber(sample?.rss);
  if (rawRss !== null) {
    return rawRss > 100_000 ? rawRss / (1024 * 1024) : rawRss;
  }
  return null;
}

function isSampleHealthy(sample) {
  if (typeof sample?.healthy === "boolean") return sample.healthy;
  if (typeof sample?.healthOk === "boolean") return sample.healthOk;
  if (typeof sample?.ok === "boolean") return sample.ok;
  const status = finiteNumber(sample?.healthStatus) ?? finiteNumber(sample?.statusCode);
  if (status !== null) return status >= 200 && status < 400;
  return true;
}

function extract5xxCounts(sample) {
  const count5xx =
    finiteNumber(sample?.status5xx) ??
    finiteNumber(sample?.count5xx) ??
    finiteNumber(sample?.errors5xx) ??
    finiteNumber(sample?.http5xx);
  const totalReq =
    finiteNumber(sample?.totalRequests) ??
    finiteNumber(sample?.requests) ??
    finiteNumber(sample?.requestCount);
  const rate = finiteNumber(sample?.rate5xx) ?? finiteNumber(sample?.error5xxRate);
  return { count5xx, totalReq, rate };
}

function computeLeakSlope(rssSeries, minLeakSamples) {
  if (rssSeries.length < minLeakSamples) {
    return { monotonic: false, slopeMb: 0, growthMb: 0 };
  }
  const window = rssSeries.slice(-minLeakSamples);
  let strictlyIncreasing = true;
  for (let i = 1; i < window.length; i += 1) {
    if (window[i] <= window[i - 1]) {
      strictlyIncreasing = false;
      break;
    }
  }
  const growthMb = window[window.length - 1] - window[0];
  const slopeMb = growthMb / (window.length - 1);
  return {
    monotonic: strictlyIncreasing,
    slopeMb,
    growthMb,
  };
}

export function evaluateCanarySamples(samples = [], thresholds = {}) {
  const list = Array.isArray(samples) ? samples : [];
  const cfg = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };

  let explicitMaxRestarts = 0;
  let pidChanges = 0;
  let lastPid = null;

  let sum5xx = 0;
  let sumReq = 0;
  let maxDirectRate = 0;

  let currentUnhealthyStreak = 0;
  let maxUnhealthyStreak = 0;

  const rssSeries = [];
  let maxObservedRssMb = 0;

  for (const sample of list) {
    if (!sample || typeof sample !== "object") continue;

    const restartsVal = finiteNumber(sample.pidRestarts) ?? finiteNumber(sample.restarts);
    if (restartsVal !== null && restartsVal > explicitMaxRestarts) {
      explicitMaxRestarts = restartsVal;
    }
    const pidVal = finiteNumber(sample.pid);
    if (pidVal !== null) {
      if (lastPid !== null && pidVal !== lastPid) {
        pidChanges += 1;
      }
      lastPid = pidVal;
    }

    const { count5xx, totalReq, rate } = extract5xxCounts(sample);
    if (count5xx !== null && totalReq !== null && totalReq > 0) {
      sum5xx += Math.max(0, count5xx);
      sumReq += Math.max(0, totalReq);
    }
    if (rate !== null && rate > maxDirectRate) {
      maxDirectRate = rate;
    }

    if (isSampleHealthy(sample)) {
      currentUnhealthyStreak = 0;
    } else {
      currentUnhealthyStreak += 1;
      if (currentUnhealthyStreak > maxUnhealthyStreak) {
        maxUnhealthyStreak = currentUnhealthyStreak;
      }
    }

    const rssMb = extractRssMb(sample);
    if (rssMb !== null) {
      rssSeries.push(rssMb);
      if (rssMb > maxObservedRssMb) {
        maxObservedRssMb = rssMb;
      }
    }
  }

  const observedRestarts = Math.max(explicitMaxRestarts, pidChanges);
  const countBasedRate = sumReq >= cfg.minRequestsFor5xxRate && sumReq > 0 ? sum5xx / sumReq : 0;
  const observed5xxRate = Math.max(countBasedRate, maxDirectRate);
  const leak = computeLeakSlope(rssSeries, Math.max(2, Math.floor(Number(cfg.minLeakSamples) || 3)));

  const reasons = [];
  if (observedRestarts > cfg.maxRestarts) {
    reasons.push("CRASH_LOOP");
  }
  if (observed5xxRate > cfg.max5xxRate) {
    reasons.push("HIGH_5XX_RATE");
  }
  if (maxUnhealthyStreak >= cfg.maxConsecutiveUnhealthy) {
    reasons.push("UNHEALTHY_HEALTHCHECK");
  }
  if (maxObservedRssMb > cfg.maxRssMb) {
    reasons.push("RSS_LIMIT_EXCEEDED");
  }
  if (leak.monotonic && leak.slopeMb > cfg.maxRssSlopeMb) {
    reasons.push("RSS_LEAK_GROWTH");
  }

  return {
    breached: reasons.length > 0,
    reasons,
    metrics: {
      observedRestarts,
      observed5xxRate,
      totalRequests: sumReq,
      total5xx: sum5xx,
      maxConsecutiveUnhealthy: maxUnhealthyStreak,
      maxRssMb: maxObservedRssMb,
      rssMonotonicLeak: leak.monotonic,
      rssSlopeMb: Number(leak.slopeMb.toFixed(3)),
      rssGrowthMb: Number(leak.growthMb.toFixed(3)),
      sampleCount: list.length,
    },
    thresholds: cfg,
  };
}

async function pollHealthSample(healthUrl, timeoutMs, authOptions = {}) {
  const url = new URL(healthUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Unsupported healthUrl protocol: ${url.protocol}`);
  }
  if (!url.searchParams.has("telemetry")) {
    url.searchParams.set("telemetry", "1");
  }
  const headers = { ...(authOptions?.headers || {}) };
  const cliToken = authOptions?.cliToken || process.env.NINEROUTER_CLI_TOKEN;
  const bearerToken = authOptions?.bearerToken || process.env.NINEROUTER_API_KEY;
  if (cliToken && !headers["x-9r-cli-token"]) {
    headers["x-9r-cli-token"] = String(cliToken);
  }
  if (bearerToken && !headers.authorization && !headers.Authorization) {
    headers.authorization = `Bearer ${String(bearerToken)}`;
  }
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    const { count5xx, totalReq } = extract5xxCounts(payload);
    return {
      ts: Date.now(),
      healthy: res.ok && payload?.ok !== false,
      healthStatus: res.status,
      pid: finiteNumber(payload?.pid),
      pidRestarts: finiteNumber(payload?.pidRestarts) ?? finiteNumber(payload?.restarts),
      uptimeSec: finiteNumber(payload?.uptimeSec),
      rssMb: extractRssMb(payload),
      status5xx: count5xx,
      totalRequests: totalReq,
    };
  } catch (err) {
    return {
      ts: Date.now(),
      healthy: false,
      healthStatus: 0,
      error: String(err?.message || "health request failed"),
    };
  }
}

export async function runCanaryWatch({
  healthUrl = null,
  samples = null,
  snapshotDir = null,
  restoreTargetDir = null,
  verifySnapshot = verifyReleaseSnapshot,
  triggerRollback = null,
  thresholds = {},
  dryRun = undefined,
  headers = null,
  cliToken = null,
  bearerToken = null,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const cfg = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };
  const effectiveDryRun =
    dryRun !== undefined ? Boolean(dryRun) : !triggerRollback && !restoreTargetDir;

  let collectedSamples = [];
  let evaluation;

  if (Array.isArray(samples)) {
    collectedSamples = samples;
    evaluation = evaluateCanarySamples(collectedSamples, cfg);
  } else if (typeof healthUrl === "string" && healthUrl.trim()) {
    const count = Math.max(1, Math.floor(Number(cfg.sampleCount) || DEFAULT_THRESHOLDS.sampleCount));
    const intervalMs = Math.max(0, Math.floor(Number(cfg.sampleIntervalMs) || 0));
    const timeoutMs = Math.max(200, Math.floor(Number(cfg.requestTimeoutMs) || DEFAULT_THRESHOLDS.requestTimeoutMs));
    for (let i = 0; i < count; i += 1) {
      const sample = await pollHealthSample(healthUrl.trim(), timeoutMs, {
        headers,
        cliToken,
        bearerToken,
      });
      collectedSamples.push(sample);
      evaluation = evaluateCanarySamples(collectedSamples, cfg);
      if (evaluation.breached) break;
      if (i + 1 < count && intervalMs > 0) {
        await sleepFn(intervalMs);
      }
    }
  } else {
    evaluation = evaluateCanarySamples([], cfg);
  }

  let snapshotVerified = false;
  let verification = null;
  let verificationError = null;
  let rollbackTriggered = false;
  let rollbackResult = null;

  if (evaluation.breached) {
    if (!snapshotDir) {
      verificationError = "Missing snapshotDir for rollback verification";
    } else {
      try {
        const res = await verifySnapshot(snapshotDir);
        if (res === false || (res && typeof res === "object" && res.ok === false)) {
          snapshotVerified = false;
          verification = res;
          verificationError = String(res?.error || "Snapshot verification returned false");
        } else {
          snapshotVerified = true;
          verification = res;
        }
      } catch (err) {
        snapshotVerified = false;
        verificationError = String(err?.message || err);
      }
    }

    if (snapshotVerified && !effectiveDryRun) {
      if (typeof triggerRollback === "function") {
        rollbackResult = await triggerRollback({
          snapshotDir,
          restoreTargetDir,
          evaluation,
          verification,
        });
        rollbackTriggered = true;
      } else if (restoreTargetDir) {
        rollbackResult = await restoreReleaseSnapshot(snapshotDir, restoreTargetDir);
        rollbackTriggered = true;
      }
    }
  }

  return {
    ok: !evaluation.breached,
    breached: evaluation.breached,
    reasons: evaluation.reasons,
    metrics: evaluation.metrics,
    samplesAnalyzed: collectedSamples.length,
    latestSample: collectedSamples.at(-1) || null,
    dryRun: effectiveDryRun,
    snapshotVerified,
    verification,
    verificationError,
    rollbackTriggered,
    rollbackResult,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rest = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i].startsWith("--") && rest[i + 1] && !rest[i + 1].startsWith("--")) {
      args[rest[i].slice(2)] = rest[i + 1];
      i += 1;
    } else if (rest[i].startsWith("--")) {
      args[rest[i].slice(2)] = "true";
    }
  }
  const result = await runCanaryWatch({
    healthUrl: args.healthUrl || args["health-url"] || null,
    snapshotDir: args.snapshot || args.snapshotDir || null,
    restoreTargetDir: args.restoreTo || args.restoreTargetDir || null,
    dryRun: args.execute === "true" ? false : args.dryRun === "false" ? false : undefined,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.breached) {
    process.exitCode = 1;
  }
}
