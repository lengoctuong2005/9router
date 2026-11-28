const DEFAULT_TOKEN_PRICE_USD = 0.000003;
const MIN_OUTCOMES_FOR_BYPASS = 3;
const DEFAULT_BYPASS_COOLDOWN_MS = 5 * 60 * 1000;

const roiStore = new Map();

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

export function clearCacheRoi() {
  roiStore.clear();
}
