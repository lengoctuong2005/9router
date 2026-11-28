import fs from "node:fs";
import { authorizeAdminRequest } from "@/lib/auth/nativeAdminGuard";
import { readActivity, resolveActivityPath } from "@/lib/activity/activityStore";
import { getControlState } from "@/lib/control/controlRegistry";
import {
  getFullTopologyGraph,
  getRecentMeshSignals,
  guideTelemetryEmitter,
} from "@/lib/knowledge/knowledgeBroker";
import { getActiveRequests, statsEmitter } from "@/lib/usageDb";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_TOPOLOGY_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

function readActivitySnapshot() {
  try {
    const act = readActivity({ limit: 10 });
    return {
      summary: act.summary,
      latest: Array.isArray(act.events) ? act.events.slice(0, 6) : [],
    };
  } catch {
    return { summary: null, latest: [] };
  }
}

function getActivityMtimeMs() {
  try {
    return fs.statSync(resolveActivityPath()).mtimeMs;
  } catch {
    return 0;
  }
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      let keepaliveTimer = null;
      let activityTimer = null;
      let trafficThrottleTimer = null;
      let trafficPending = false;
      let lastTrafficAt = 0;
      let snapshotDebounceTimer = null;
      let lastActivityMtime = getActivityMtimeMs();

      const enqueue = (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          cleanup();
        }
      };

      const sendEvent = (event, data) => {
        enqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const pushSnapshot = async () => {
        if (closed) return;
        try {
          const [topology, control] = await Promise.all([
            getFullTopologyGraph(),
            getControlState().catch(() => ({})),
          ]);
          const traffic = topology.traffic || (await getActiveRequests().catch(() => ({})));
          const signals = topology.signals || getRecentMeshSignals();
          const activity = readActivitySnapshot();
          sendEvent("snapshot", { topology, control, traffic, signals, activity });
        } catch {
        }
      };

      const pushTraffic = async () => {
        if (closed) return;
        lastTrafficAt = Date.now();
        try {
          const { activeRequests, recentRequests, errorProvider } = await getActiveRequests();
          sendEvent("traffic", {
            ts: new Date().toISOString(),
            activeRequests: Array.isArray(activeRequests) ? activeRequests : [],
            recentRequests: Array.isArray(recentRequests) ? recentRequests.slice(0, 12) : [],
            errorProvider: errorProvider || null,
          });
        } catch {
        }
      };

      const onTraffic = () => {
        if (closed) return;
        const elapsed = Date.now() - lastTrafficAt;
        if (elapsed >= 200 && !trafficThrottleTimer) {
          void pushTraffic();
          return;
        }
        trafficPending = true;
        if (!trafficThrottleTimer) {
          trafficThrottleTimer = setTimeout(() => {
            trafficThrottleTimer = null;
            if (trafficPending && !closed) {
              trafficPending = false;
              void pushTraffic();
            }
          }, Math.max(0, 200 - elapsed));
        }
      };

      const onSignal = (signal) => {
        if (closed || !signal) return;
        const kind = signal.kind;
        if (kind === "guide" || kind === "inspect") {
          sendEvent("guide", signal);
        } else if (kind === "control" || kind === "vault-mutate") {
          sendEvent("control", signal);
          if (snapshotDebounceTimer) clearTimeout(snapshotDebounceTimer);
          snapshotDebounceTimer = setTimeout(() => {
            snapshotDebounceTimer = null;
            void pushSnapshot();
          }, 300);
        } else {
          sendEvent("guide", signal);
        }
      };

      cleanup = () => {
        if (closed) return;
        closed = true;
        request.signal?.removeEventListener("abort", cleanup);
        statsEmitter.off("update", onTraffic);
        statsEmitter.off("pending", onTraffic);
        guideTelemetryEmitter.off("signal", onSignal);
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        if (activityTimer) clearInterval(activityTimer);
        if (trafficThrottleTimer) clearTimeout(trafficThrottleTimer);
        if (snapshotDebounceTimer) clearTimeout(snapshotDebounceTimer);
        keepaliveTimer = null;
        activityTimer = null;
        trafficThrottleTimer = null;
        snapshotDebounceTimer = null;
      };

      request.signal?.addEventListener("abort", cleanup, { once: true });

      if (closed || request.signal?.aborted) {
        cleanup();
        return;
      }

      await pushSnapshot();

      if (closed || request.signal?.aborted) {
        cleanup();
        return;
      }

      statsEmitter.on("update", onTraffic);
      statsEmitter.on("pending", onTraffic);
      guideTelemetryEmitter.on("signal", onSignal);

      activityTimer = setInterval(() => {
        if (closed) return;
        const mtime = getActivityMtimeMs();
        if (mtime && mtime !== lastActivityMtime) {
          lastActivityMtime = mtime;
          sendEvent("activity", readActivitySnapshot());
        }
      }, 4000);

      keepaliveTimer = setInterval(() => {
        enqueue(": ping\n\n");
      }, 25000);
    },

    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
