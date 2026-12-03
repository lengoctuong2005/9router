import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { captureTapRequest } from "@/lib/netTap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const MAX_TAP_REQUEST_BYTES = 64 * 1024;

async function readBoundedBodyText(request, maxBytes = MAX_TAP_REQUEST_BYTES) {
  if (request?.body && typeof request.body.getReader === "function") {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let out = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const remaining = maxBytes - totalBytes;
          if (remaining <= 0) {
            await reader.cancel().catch(() => {});
            break;
          }
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          totalBytes += slice.byteLength;
          out += decoder.decode(slice, { stream: true });
          if (value.byteLength > remaining || totalBytes >= maxBytes) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
      out += decoder.decode();
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return out;
  }
  return (await request.text()).slice(0, maxBytes);
}

async function handleTap(request, context) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: request.method !== "GET" && request.method !== "HEAD",
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const resolvedParams = context?.params ? await context.params : {};
  const slugParts = Array.isArray(resolvedParams?.slug) ? resolvedParams.slug : [];
  const tapPath = `/${slugParts.join("/")}`;

  const query = {};
  for (const [k, v] of url.searchParams.entries()) {
    query[k] = v;
  }

  const headers = {};
  if (request.headers && typeof request.headers.forEach === "function") {
    request.headers.forEach((val, key) => {
      headers[key] = val;
    });
  }

  let bodyText = "";
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      bodyText = await readBoundedBodyText(request);
    } catch {
      bodyText = "";
    }
  }

  let parsedBody = bodyText;
  if (bodyText && (headers["content-type"] || "").toLowerCase().includes("application/json")) {
    try {
      parsedBody = JSON.parse(bodyText);
    } catch {
      parsedBody = bodyText;
    }
  }

  const entry = captureTapRequest({
    method: request.method,
    tapPath,
    query,
    headers,
    body: parsedBody,
  });

  return jsonResponse({ ok: true, capturedId: entry.id, path: entry.path, capturedAt: entry.capturedAt }, 200);
}

export async function GET(request, context) {
  return handleTap(request, context);
}

export async function POST(request, context) {
  return handleTap(request, context);
}

export async function PUT(request, context) {
  return handleTap(request, context);
}

export async function PATCH(request, context) {
  return handleTap(request, context);
}

export async function DELETE(request, context) {
  return handleTap(request, context);
}
