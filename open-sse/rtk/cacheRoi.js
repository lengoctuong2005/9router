const DEFAULT_TOKEN_PRICE_USD = 0.000003;
const MIN_OUTCOMES_FOR_BYPASS = 3;
const DEFAULT_BYPASS_COOLDOWN_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STAGE_WINDOW_DAYS = 30;
const ROI_STORE_KEY = Symbol.for("9router.rtk.roiStore");
const STAGE_WINDOW_KEY = Symbol.for("9router.rtk.stageWindowStore");

const roiStore = (globalThis[ROI_STORE_KEY] ??= new Map());
const stageWindowStore = (globalThis[STAGE_WINDOW_KEY] ??= new Map());

function getOrCreateEntry(provider, stage) {
  const key = `${provider}:${stage}`;
  let entry = roiStore.get(key);
  if (!entry) {
    entry = {
      provider,
      stage,
      compressions: 0,
      tokensSaved: 0,
      outcomes: 0,
      netSavingsUsd: 0,
      cacheMissPenaltyUsd: 0,
      bypassed: false,
      bypassUntil: 0,
      warned: false,
    };
    roiStore.set(key, entry);
  }
  return entry;
}

export function recordStageCompression({ provider, stage, tokensSaved = 0 } = {}) {
  if (!provider || !stage) return null;
  const entry = getOrCreateEntry(provider, stage);
  entry.compressions += 1;
  entry.tokensSaved += Math.max(0, Number(tokensSaved) || 0);
  return { ...entry };
}

export function recordCacheRoiOutcome({
  provider,
  stage,
  tokensSaved = 0,
  cacheMissPenaltyUsd = 0,
  tokenPriceUsd = DEFAULT_TOKEN_PRICE_USD,
  savedUsd,
  now = Date.now(),
  cooldownMs = DEFAULT_BYPASS_COOLDOWN_MS,
  log = null,
} = {}) {
  if (!provider || !stage) return null;
  const entry = getOrCreateEntry(provider, stage);
  const saved = Math.max(0, Number(tokensSaved) || 0);
  const penalty = Math.max(0, Number(cacheMissPenaltyUsd) || 0);
  const price = Number(tokenPriceUsd) > 0 ? Number(tokenPriceUsd) : DEFAULT_TOKEN_PRICE_USD;
  const grossSavingsUsd = Number.isFinite(savedUsd) ? savedUsd : saved * price;

  entry.outcomes += 1;
  if (entry.compressions < entry.outcomes) {
    entry.tokensSaved += saved;
  }
  entry.cacheMissPenaltyUsd += penalty;
  entry.netSavingsUsd += grossSavingsUsd - penalty;

  if (entry.outcomes >= MIN_OUTCOMES_FOR_BYPASS && entry.netSavingsUsd < 0) {
    entry.bypassed = true;
    const ttl = Number(cooldownMs) > 0 ? Number(cooldownMs) : DEFAULT_BYPASS_COOLDOWN_MS;
    entry.bypassUntil = now + ttl;
    if (!entry.warned) {
      entry.warned = true;
      log?.warn?.(
        "CACHE_ROI",
        `Auto-bypassing ${stage} for ${provider}: net ROI $${entry.netSavingsUsd.toFixed(6)} across ${entry.outcomes} outcomes`
      );
    }
  }

  return { ...entry };
}

export function shouldBypassStageForProvider(provider, stage, now = Date.now()) {
  if (!provider || !stage) return false;
  const entry = roiStore.get(`${provider}:${stage}`);
  if (!entry?.bypassed) return false;
  if (entry.bypassUntil > 0 && now >= entry.bypassUntil) {
    entry.bypassed = false;
    entry.bypassUntil = 0;
    entry.outcomes = 0;
    entry.netSavingsUsd = 0;
    entry.cacheMissPenaltyUsd = 0;
    entry.warned = false;
    return false;
  }
  return true;
}

export function getCacheRoiSnapshot() {
  const snapshot = {};
  for (const [key, entry] of roiStore.entries()) {
    snapshot[key] = { ...entry };
  }
  return snapshot;
}

export function recordStageWindowUsage({
  stage,
  invocations = 1,
  savedUsd = 0,
  now = Date.now(),
} = {}) {
  if (!stage || typeof stage !== "string") return null;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const count = Math.max(0, Number(invocations) || 0);
  const usd = Number.isFinite(Number(savedUsd)) ? Number(savedUsd) : 0;
  let entries = stageWindowStore.get(stage);
  if (!entries) {
    entries = [];
    stageWindowStore.set(stage, entries);
  }
  if (count > 0 || usd !== 0) {
    entries.push({ ts, invocations: count, savedUsd: usd });
  }
  return { stage, ts, invocations: count, savedUsd: usd };
}

export function pruneStageWindow(now = Date.now(), windowDays = DEFAULT_STAGE_WINDOW_DAYS) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const days = Number(windowDays) > 0 ? Number(windowDays) : DEFAULT_STAGE_WINDOW_DAYS;
  const cutoff = ts - days * DAY_MS;
  let pruned = 0;
  for (const [stage, entries] of stageWindowStore.entries()) {
    const kept = entries.filter((e) => e.ts >= cutoff);
    pruned += entries.length - kept.length;
    stageWindowStore.set(stage, kept);
  }
  return pruned;
}

export function evaluateDeadWeightStages({
  now = Date.now(),
  windowDays = DEFAULT_STAGE_WINDOW_DAYS,
  stages,
} = {}) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const days = Number(windowDays) > 0 ? Number(windowDays) : DEFAULT_STAGE_WINDOW_DAYS;
  const cutoff = ts - days * DAY_MS;
  const targetStages = Array.isArray(stages)
    ? new Set([...stageWindowStore.keys(), ...stages.filter((s) => typeof s === "string" && s)])
    : stageWindowStore.keys();
  const dead = [];
  for (const stage of targetStages) {
    const entries = stageWindowStore.get(stage) || [];
    let invocations = 0;
    let rawUsd = 0;
    for (const e of entries) {
      if (e.ts >= cutoff) {
        invocations += e.invocations;
        rawUsd += e.savedUsd;
      }
    }
    const netSavingsUsd = Number(rawUsd.toFixed(9));
    if (invocations === 0 || netSavingsUsd <= 0) {
      dead.push({ stage, deadWeight: true, netSavingsUsd, invocations });
    }
  }
  return dead;
}

export function clearCacheRoi() {
  roiStore.clear();
  stageWindowStore.clear();
}
