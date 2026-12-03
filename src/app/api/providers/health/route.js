import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { getProviderConnections } from "@/lib/db/index.js";
import { getAccountConcurrencySnapshot } from "@/sse/services/accountConcurrency";
import { raiseRemoteAlert } from "@/lib/agents/orchestrator";
import {
  buildProviderHealthHeatmap,
  getQuarantineState,
  recordProviderAuthOutcome,
  unquarantineProvider,
} from "@/lib/providers/healthHeatmap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function loadHeatmap(now = Date.now()) {
  const [connections, quarantineState] = await Promise.all([
    getProviderConnections(),
    getQuarantineState({ now }),
  ]);
  const concurrencySnapshot = getAccountConcurrencySnapshot(now);
  return buildProviderHealthHeatmap(connections, concurrencySnapshot, quarantineState, now);
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request);
  if (!auth.ok) return auth.response;

  try {
    const heatmap = await loadHeatmap();
    return jsonResponse(heatmap, 200);
  } catch {
    return jsonResponse({ error: "Failed to build provider health heatmap" }, 500);
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, { requireWriteOrigin: true });
  if (!auth.ok) return auth.response;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  const action = typeof body?.action === "string" ? body.action.trim() : "";

  try {
    if (action === "record_auth_error") {
      const connectionId = typeof body?.connectionId === "string" ? body.connectionId.trim() : "";
      if (!connectionId) {
        return jsonResponse({ error: "connectionId is required" }, 400);
      }
      const statusCode = Number(body?.statusCode);
      if (statusCode !== 401 && statusCode !== 403) {
        return jsonResponse({ error: "statusCode must be 401 or 403" }, 400);
      }
      const provider = typeof body?.provider === "string" ? body.provider.slice(0, 128) : null;
      const email = typeof body?.email === "string" ? body.email.slice(0, 128) : null;
      const result = await recordProviderAuthOutcome({
        connectionId,
        provider,
        email,
        statusCode,
        onAlert: async (alerted) => {
          await raiseRemoteAlert({
            kind: "provider_quarantine",
            severity: "error",
            title: `Provider quarantined: ${alerted.provider || alerted.connectionId}`,
            body: `Connection ${alerted.connectionId} (${alerted.email || "no email"}) quarantined after ${alerted.strikes} auth errors (${alerted.lastStatus}).`,
            payload: {
              connectionId: alerted.connectionId,
              provider: alerted.provider,
              statusCode: alerted.lastStatus,
              nextProbeAt: alerted.nextProbeAt,
            },
          });
        },
      });
      return jsonResponse({ ok: true, result }, 200);
    }

    if (action === "unquarantine") {
      const connectionId = typeof body?.connectionId === "string" ? body.connectionId.trim() : "";
      if (!connectionId) {
        return jsonResponse({ error: "connectionId is required" }, 400);
      }
      const result = await unquarantineProvider({ connectionId });
      return jsonResponse({ ok: true, result }, 200);
    }

    if (action === "probe_quarantined") {
      const heatmap = await loadHeatmap();
      const probeReadyItems = heatmap.buckets.quarantined.filter((item) => item.probeReady);
      const expiringItems = heatmap.buckets.expiring;
      let alertsRaised = 0;

      for (const item of probeReadyItems) {
        await raiseRemoteAlert({
          kind: "provider_quarantine_probe",
          severity: "warn",
          title: `Quarantined provider ready for probe: ${item.provider}`,
          body: `Connection ${item.id} (${item.email || "no email"}) reached 15m quarantine probe window.`,
          payload: { connectionId: item.id, provider: item.provider, nextProbeAt: item.nextProbeAt },
        });
        alertsRaised += 1;
      }

      for (const item of expiringItems) {
        await raiseRemoteAlert({
          kind: "provider_expiring",
          severity: "warn",
          title: `Provider credential expiring <24h: ${item.provider}`,
          body: `Connection ${item.id} (${item.email || "no email"}) expires at ${item.expiresAt}.`,
          payload: { connectionId: item.id, provider: item.provider, expiresAt: item.expiresAt },
        });
        alertsRaised += 1;
      }

      return jsonResponse(
        {
          ok: true,
          probedCount: probeReadyItems.length,
          expiringCount: expiringItems.length,
          alertsRaised,
          heatmap,
        },
        200
      );
    }

    return jsonResponse({ error: "Unsupported action" }, 400);
  } catch {
    return jsonResponse({ error: "Failed to process provider health action" }, 500);
  }
}
