const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const LARGE_REQUEST_TOKENS = 32000;

function toFinite(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseResetMs(resetAt) {
  if (resetAt === null || resetAt === undefined) return null;
  if (typeof resetAt === "number" && Number.isFinite(resetAt)) return resetAt;
  const parsed = new Date(resetAt).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function readQuota(connection) {
  const q = connection?.providerSpecificData?.quotaSnapshot ?? connection?.quota ?? null;
  if (!q || typeof q !== "object") {
    return { known: false, unlimited: false, exhausted: false, remainingRatio: null, resetAtMs: null };
  }
  const unlimited = q.unlimited === true;
  const remaining = toFinite(q.remaining);
  const total = toFinite(q.total);
  const used = toFinite(q.used);
  let remainingRatio = toFinite(q.remainingRatio);
  if (remainingRatio === null && remaining !== null && total !== null && total > 0) {
    remainingRatio = remaining / total;
  } else if (remainingRatio === null && used !== null && total !== null && total > 0) {
    remainingRatio = (total - used) / total;
  }
  if (remainingRatio !== null) {
    remainingRatio = Math.max(0, Math.min(1, remainingRatio));
  }
  const exhausted = !unlimited && (
    (remaining !== null && remaining <= 0) ||
    (remainingRatio !== null && remainingRatio <= 0)
  );
  return {
    known: true,
    unlimited,
    exhausted,
    remainingRatio,
    resetAtMs: parseResetMs(q.resetAt),
  };
}

export function scoreAccountForBinPacking(
  connection,
  { estimatedTokens = 0, now = Date.now() } = {}
) {
  if (!connection) return -Infinity;
  const q = readQuota(connection);
  if (q.exhausted) return -Infinity;
  if (!q.known || q.unlimited) return 50;

  const ratio = q.remainingRatio ?? 1;
  const isLarge = estimatedTokens >= LARGE_REQUEST_TOKENS;
  const timeToResetMs = q.resetAtMs !== null ? Math.max(0, q.resetAtMs - now) : null;
  const expiringSoon = timeToResetMs !== null && timeToResetMs <= FIVE_HOURS_MS;

  if (isLarge) {
    let score = ratio * 100;
    if (expiringSoon && ratio > 0.15) {
      score += ((FIVE_HOURS_MS - timeToResetMs) / FIVE_HOURS_MS) * 20;
    }
    return score;
  }

  if (expiringSoon && ratio > 0.15) {
    const urgency = (FIVE_HOURS_MS - timeToResetMs) / FIVE_HOURS_MS;
    return 100 + urgency * 50 + (1 - ratio) * 20;
  }

  if (ratio > 0.15) {
    return 50 + (1 - ratio) * 30;
  }

  return ratio * 40;
}

export function selectAccountsBinPacked(
  connections,
  { estimatedTokens = 0, preferredConnectionId = null, now = Date.now() } = {}
) {
  if (!Array.isArray(connections) || connections.length === 0) return [];
  const scored = connections.map((connection, index) => {
    const baseScore = scoreAccountForBinPacking(connection, { estimatedTokens, now });
    const id = connection?.connectionId ?? connection?.id ?? null;
    const isPreferred = Boolean(preferredConnectionId && id === preferredConnectionId && baseScore > -Infinity);
    return {
      connection,
      index,
      score: isPreferred ? baseScore + 1000 : baseScore,
    };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });
  return scored.map((entry) => entry.connection);
}
