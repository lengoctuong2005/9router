export function makeSseResponse(lines, status = 200, extraHeaders = {}) {
  const encoder = new TextEncoder();
  const payload = lines.map((line) => `${line}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream", ...extraHeaders },
  });
}

export function makeJsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

export async function readStreamText(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

export function createNoopLogger() {
  return {
    info() {},
    warn() {},
    error() {},
    debug() {},
  };
}

export function calculateGoldenMetrics(runs) {
  let pass = 0;
  let fail = 0;
  let skip = 0;
  let totalCostUsd = 0;
  let totalInputTokens = 0;
  let cachedInputTokens = 0;
  const ttfts = [];

  for (const run of runs) {
    if (run.status === "PASS") pass += 1;
    else if (run.status === "FAIL") fail += 1;
    else if (run.status === "SKIP") skip += 1;

    if (run.status !== "SKIP") {
      totalCostUsd += Number(run.costUsd || 0);
      totalInputTokens += Number(run.inputTokens || 0);
      cachedInputTokens += Number(run.cachedInputTokens || 0);
      if (typeof run.ttftMs === "number" && Number.isFinite(run.ttftMs) && run.ttftMs >= 0) {
        ttfts.push(run.ttftMs);
      }
    }
  }

  const evaluated = pass + fail;
  const passRate = evaluated > 0 ? pass / evaluated : 0;
  const costPerPass = pass > 0 ? totalCostUsd / pass : null;
  const cacheHitPct = totalInputTokens > 0 ? (cachedInputTokens / totalInputTokens) * 100 : 0;

  let ttftP95Ms = null;
  if (ttfts.length > 0) {
    ttfts.sort((a, b) => a - b);
    const idx = Math.ceil(0.95 * ttfts.length) - 1;
    ttftP95Ms = ttfts[Math.max(0, Math.min(idx, ttfts.length - 1))];
  }

  return {
    pass,
    fail,
    skip,
    evaluated,
    total: pass + fail + skip,
    passRate,
    costPerPass,
    cacheHitPct,
    ttftP95Ms,
  };
}
