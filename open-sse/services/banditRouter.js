const MAX_BANDIT_ARMS = 2000;
const banditArms = (globalThis._9routerBanditArms ??= new Map());

const SLA_WEIGHTS = {
  interactive: { latencyWeight: 0.25, costWeight: 0.05 },
  realtime: { latencyWeight: 0.4, costWeight: 0.02 },
  fast: { latencyWeight: 0.4, costWeight: 0.02 },
  low_latency: { latencyWeight: 0.4, costWeight: 0.02 },
  batch: { latencyWeight: 0.02, costWeight: 0.3 },
  async_batch: { latencyWeight: 0.02, costWeight: 0.3 },
  background: { latencyWeight: 0.02, costWeight: 0.3 },
  economy: { latencyWeight: 0.02, costWeight: 0.3 },
  cheap: { latencyWeight: 0.02, costWeight: 0.3 },
  quality: { latencyWeight: 0.05, costWeight: 0.02 },
  critical: { latencyWeight: 0.05, costWeight: 0.02 },
  high_accuracy: { latencyWeight: 0.05, costWeight: 0.02 },
};

function makeArmKey(contextBucket, model) {
  return `${String(contextBucket || "default")}::${String(model || "")}`;
}

function createDefaultArm(contextBucket, model) {
  return {
    armKey: makeArmKey(contextBucket, model),
    contextBucket: String(contextBucket || "default"),
    model: String(model || ""),
    alpha: 1.0,
    beta: 1.0,
    avgLatencyMs: 0,
    avgCostUsd: 0,
    brierSum: 0,
    brierCount: 0,
    updatedAt: 0,
  };
}

function setArm(arm) {
  if (!banditArms.has(arm.armKey) && banditArms.size >= MAX_BANDIT_ARMS) {
    const oldest = banditArms.keys().next().value;
    if (oldest !== undefined) banditArms.delete(oldest);
  }
  banditArms.set(arm.armKey, arm);
  return arm;
}

function rowToArm(row) {
  return {
    armKey: row.arm_key,
    contextBucket: row.context_bucket,
    model: row.model,
    alpha: Number.isFinite(row.alpha) ? row.alpha : 1.0,
    beta: Number.isFinite(row.beta) ? row.beta : 1.0,
    avgLatencyMs: Number.isFinite(row.avg_latency_ms) ? row.avg_latency_ms : 0,
    avgCostUsd: Number.isFinite(row.avg_cost_usd) ? row.avg_cost_usd : 0,
    brierSum: Number.isFinite(row.brier_sum) ? row.brier_sum : 0,
    brierCount: Number.isFinite(row.brier_count) ? row.brier_count : 0,
    updatedAt: Number.isFinite(row.updated_at) ? row.updated_at : 0,
  };
}

function getOrLoadArm(contextBucket, model, db) {
  const bucket = String(contextBucket || "default");
  const modelId = String(model || "");
  const armKey = makeArmKey(bucket, modelId);
  const existing = banditArms.get(armKey);
  if (existing) return existing;

  if (db && typeof db.get === "function") {
    try {
      const row = db.get(
        `SELECT arm_key, context_bucket, model, alpha, beta, avg_latency_ms, avg_cost_usd, brier_sum, brier_count, updated_at
         FROM routing_bandit_stats
         WHERE arm_key = ?`,
        [armKey]
      );
      if (row) return setArm(rowToArm(row));
    } catch {}
  }

  return setArm(createDefaultArm(bucket, modelId));
}

function hydrateBucketFromDb(contextBucket, db) {
  if (!db || typeof db.all !== "function") return;
  try {
    const bucket = String(contextBucket || "default");
    const rows = db.all(
      `SELECT arm_key, context_bucket, model, alpha, beta, avg_latency_ms, avg_cost_usd, brier_sum, brier_count, updated_at
       FROM routing_bandit_stats
       WHERE context_bucket = ?`,
      [bucket]
    );
    for (const row of rows || []) {
      if (!banditArms.has(row.arm_key)) {
        setArm(rowToArm(row));
      }
    }
  } catch {}
}

function safeUniform(rng) {
  const raw = typeof rng === "function" ? rng() : Math.random();
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1 - 1e-12, Math.max(1e-12, n));
}

function sampleStandardNormal(rng) {
  const u1 = safeUniform(rng);
  const u2 = safeUniform(rng);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function sampleGamma(shape, rng) {
  if (!(shape > 0)) return 0;
  if (shape < 1) {
    const g = sampleGamma(shape + 1, rng);
    return g * Math.pow(safeUniform(rng), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 32; i++) {
    const z = sampleStandardNormal(rng);
    const vBase = 1 + c * z;
    if (vBase <= 0) continue;
    const v = vBase * vBase * vBase;
    const u = safeUniform(rng);
    if (u < 1 - 0.0331 * z * z * z * z) return d * v;
    if (Math.log(u) < 0.5 * z * z + d * (1 - v + Math.log(v))) return d * v;
  }
  return shape;
}

function sampleBeta(alpha, beta, rng) {
  const a = Math.max(1e-3, alpha);
  const b = Math.max(1e-3, beta);
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  if (x + y <= 0) return a / (a + b);
  return x / (x + y);
}

function formatArmStats(arm) {
  const observations = Math.max(0, (arm.alpha - 1) + (arm.beta - 1));
  return {
    armKey: arm.armKey,
    contextBucket: arm.contextBucket,
    model: arm.model,
    alpha: arm.alpha,
    beta: arm.beta,
    observations,
    meanSuccess: arm.alpha / (arm.alpha + arm.beta),
    avgLatencyMs: arm.avgLatencyMs,
    avgCostUsd: arm.avgCostUsd,
    brierSum: arm.brierSum,
    brierCount: arm.brierCount,
    brierScore: arm.brierCount > 0 ? arm.brierSum / arm.brierCount : null,
    updatedAt: arm.updatedAt,
  };
}

function extractModelCandidate(item) {
  if (typeof item === "string") {
    const slash = item.indexOf("/");
    return {
      model: item,
      provider: slash > 0 ? item.slice(0, slash) : "",
      item,
    };
  }
  if (item && typeof item === "object") {
    const model = String(item.model ?? item.id ?? "");
    const provider = String(item.provider ?? (model.includes("/") ? model.split("/")[0] : ""));
    return { model, provider, item };
  }
  return { model: String(item || ""), provider: "", item };
}

export function recordBanditOutcome({
  contextBucket = "default",
  model,
  success,
  latencyMs = 0,
  costUsd = 0,
  predictedProb,
  db = null,
} = {}) {
  if (!model) return null;
  const bucket = String(contextBucket || "default");
  const modelId = String(model);
  const arm = getOrLoadArm(bucket, modelId, db);

  const prevCount = Math.max(0, (arm.alpha - 1) + (arm.beta - 1));
  const nextCount = prevCount + 1;

  if (success) arm.alpha += 1;
  else arm.beta += 1;

  const lat = Number(latencyMs);
  if (Number.isFinite(lat) && lat >= 0) {
    arm.avgLatencyMs = prevCount === 0 ? lat : arm.avgLatencyMs + (lat - arm.avgLatencyMs) / nextCount;
  }

  const cost = Number(costUsd);
  if (Number.isFinite(cost) && cost >= 0) {
    arm.avgCostUsd = prevCount === 0 ? cost : arm.avgCostUsd + (cost - arm.avgCostUsd) / nextCount;
  }

  if (typeof predictedProb === "number" && Number.isFinite(predictedProb)) {
    const p = Math.min(1, Math.max(0, predictedProb));
    const y = success ? 1 : 0;
    arm.brierSum += (p - y) * (p - y);
    arm.brierCount += 1;
  }

  arm.updatedAt = Date.now();
  setArm(arm);

  if (db && typeof db.run === "function") {
    db.run(
      `INSERT INTO routing_bandit_stats
         (arm_key, context_bucket, model, alpha, beta, avg_latency_ms, avg_cost_usd, brier_sum, brier_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(arm_key) DO UPDATE SET
         alpha = excluded.alpha,
         beta = excluded.beta,
         avg_latency_ms = excluded.avg_latency_ms,
         avg_cost_usd = excluded.avg_cost_usd,
         brier_sum = excluded.brier_sum,
         brier_count = excluded.brier_count,
         updated_at = excluded.updated_at`,
      [
        arm.armKey,
        arm.contextBucket,
        arm.model,
        arm.alpha,
        arm.beta,
        arm.avgLatencyMs,
        arm.avgCostUsd,
        arm.brierSum,
        arm.brierCount,
        arm.updatedAt,
      ]
    );
  }

  return formatArmStats(arm);
}

export function rankModelsWithBandit({
  models = [],
  contextBucket = "default",
  slaClass = "interactive",
  driftChecker = null,
  db = null,
  rng = Math.random,
} = {}) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const bucket = String(contextBucket || "default");
  hydrateBucketFromDb(bucket, db);

  const weights = SLA_WEIGHTS[String(slaClass || "interactive").toLowerCase()] || SLA_WEIGHTS.interactive;
  const candidates = [];
  let totalPulls = 0;

  for (const rawItem of models) {
    const { model, provider, item } = extractModelCandidate(rawItem);
    if (!model) continue;
    const arm = getOrLoadArm(bucket, model, db);
    const armPulls = Math.max(0, (arm.alpha - 1) + (arm.beta - 1));
    totalPulls += armPulls;
    candidates.push({ model, provider, item, arm, armPulls });
  }

  const scored = candidates.map(({ model, provider, item, arm, armPulls }) => {
    const sample = sampleBeta(arm.alpha, arm.beta, rng);
    const ucbBonus = 0.1 * Math.sqrt(Math.log(totalPulls + 2) / (armPulls + 1));
    const latencyPenalty = weights.latencyWeight * Math.min(1, Math.max(0, arm.avgLatencyMs) / 10000);
    const costPenalty = weights.costWeight * Math.min(1, Math.max(0, arm.avgCostUsd) / 0.1);

    let driftOutcome = false;
    if (typeof driftChecker === "function") {
      try {
        driftOutcome = driftChecker(item, { provider, model, contextBucket: bucket });
      } catch {
        driftOutcome = false;
      }
    }
    const penalized = Boolean(driftOutcome === true || driftOutcome?.penalize || driftOutcome?.penalized);
    const driftPenalty = penalized
      ? (Number.isFinite(driftOutcome?.penalty) ? driftOutcome.penalty : 1.0)
      : 0;

    const score = sample + ucbBonus - latencyPenalty - costPenalty - driftPenalty;
    return {
      model,
      provider,
      item,
      score,
      sample,
      ucbBonus,
      penalized,
      ...formatArmStats(arm),
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.meanSuccess !== a.meanSuccess) return b.meanSuccess - a.meanSuccess;
    return a.avgLatencyMs - b.avgLatencyMs;
  });

  return scored;
}

export function getBanditStats({ contextBucket = null, db = null } = {}) {
  const merged = new Map();
  if (db && typeof db.all === "function") {
    try {
      const rows = contextBucket
        ? db.all(
            `SELECT arm_key, context_bucket, model, alpha, beta, avg_latency_ms, avg_cost_usd, brier_sum, brier_count, updated_at
             FROM routing_bandit_stats
             WHERE context_bucket = ?
             ORDER BY updated_at DESC`,
            [String(contextBucket)]
          )
        : db.all(
            `SELECT arm_key, context_bucket, model, alpha, beta, avg_latency_ms, avg_cost_usd, brier_sum, brier_count, updated_at
             FROM routing_bandit_stats
             ORDER BY updated_at DESC`
          );
      for (const row of rows || []) {
        const arm = rowToArm(row);
        merged.set(arm.armKey, formatArmStats(arm));
      }
    } catch {}
  }

  for (const arm of banditArms.values()) {
    if (contextBucket && arm.contextBucket !== String(contextBucket)) continue;
    const memStats = formatArmStats(arm);
    const existing = merged.get(arm.armKey);
    if (
      !existing ||
      memStats.observations > existing.observations ||
      memStats.updatedAt > existing.updatedAt
    ) {
      merged.set(arm.armKey, memStats);
    }
  }

  return Array.from(merged.values());
}

export function getBanditStatsSnapshot(db = null) {
  if (!db || typeof db.all !== "function") {
    return Array.from(banditArms.values()).map(formatArmStats);
  }
  return getBanditStats({ db });
}

export function resetBanditStats(db = null, comboKey = null) {
  const bucket = typeof comboKey === "string" && comboKey.trim() ? comboKey.trim() : null;
  let memDeleted = 0;
  if (bucket) {
    for (const [key, arm] of banditArms.entries()) {
      if (arm.contextBucket === bucket) {
        banditArms.delete(key);
        memDeleted += 1;
      }
    }
  } else {
    memDeleted = banditArms.size;
    banditArms.clear();
  }

  let dbDeleted = 0;
  if (db && typeof db.run === "function") {
    try {
      const res = bucket
        ? db.run("DELETE FROM routing_bandit_stats WHERE context_bucket = ?", [bucket])
        : db.run("DELETE FROM routing_bandit_stats");
      dbDeleted = Number(res?.changes || 0);
    } catch {}
  }

  return { deleted: Math.max(memDeleted, dbDeleted) };
}
