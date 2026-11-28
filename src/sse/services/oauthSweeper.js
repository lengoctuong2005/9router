import { getProviderConnections } from "@/lib/localDb";
import { checkAndRefreshToken } from "./tokenRefresh.js";

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const REFRESH_AHEAD_MS = 10 * 60 * 1000;
const MAX_STALE_MS = 30 * 24 * 60 * 60 * 1000;

export async function runOauthSweepOnce({ maxRefresh = 5 } = {}) {
  let refreshed = 0;
  try {
    const connections = await getProviderConnections({ isActive: true });
    if (!Array.isArray(connections) || connections.length === 0) return 0;
    const now = Date.now();
    const candidates = connections.filter((c) => {
      if (!c || typeof c.refreshToken !== "string" || !c.refreshToken.trim()) return false;
      if (c.testStatus === "unavailable") return false;
      if (String(c.lastError || "").toLowerCase().includes("invalid_grant")) return false;
      const rawExp = c.expiresAt || c.tokenExpiresAt;
      if (!rawExp) return false;
      const expMs = new Date(rawExp).getTime();
      if (!Number.isFinite(expMs)) return false;
      return expMs <= now + REFRESH_AHEAD_MS && expMs >= now - MAX_STALE_MS;
    });

    for (const conn of candidates.slice(0, maxRefresh)) {
      try {
        await checkAndRefreshToken(conn.provider, { ...conn, connectionId: conn.id }, { force: true });
        refreshed += 1;
      } catch {}
    }
  } catch {}
  return refreshed;
}

export function startOauthSweeper() {
  if (globalThis._9routerOauthSweeperStarted) return;
  globalThis._9routerOauthSweeperStarted = true;
  const timer = setInterval(() => {
    runOauthSweepOnce().catch(() => {});
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
}
