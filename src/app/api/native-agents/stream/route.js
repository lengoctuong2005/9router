import { authorizeAdminRequest } from "@/lib/auth/nativeAdminGuard";
import { getBoardRev, subscribeBoardEvents } from "@/lib/agents/boardEvents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_GUIDE_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "NATIVE_MCP_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const HEARTBEAT_MS = 25000;

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: false,
    dedicatedOriginKeys: DEDICATED_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const encoder = new TextEncoder();
  let cleanupFn = null;

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let timer = null;
      let unsubscribe = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        if (request?.signal && onAbort) {
          request.signal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = () => {
        cleanup();
        try {
          controller.close();
        } catch {
        }
      };

      cleanupFn = cleanup;

      const sendChunk = (text) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };

      sendChunk(`event: ready\ndata: ${JSON.stringify({ rev: getBoardRev(), ts: Date.now() })}\n\n`);

      unsubscribe = subscribeBoardEvents((evt) => {
        if (evt?.evicted) {
          onAbort();
          return;
        }
        sendChunk(`event: board\ndata: ${JSON.stringify(evt)}\n\n`);
      });

      timer = setInterval(() => {
        sendChunk(": ping\n\n");
      }, HEARTBEAT_MS);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      if (request?.signal) {
        if (request.signal.aborted) {
          onAbort();
        } else {
          request.signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    },
    cancel() {
      if (cleanupFn) cleanupFn();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
