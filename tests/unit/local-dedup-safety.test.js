import { describe, it, expect, beforeEach } from "vitest";

import {
  buildRequestDedupKey,
  clearLocalDedupCache,
  getCachedOrExecute,
  getLocalDedupStats,
} from "../../open-sse/services/localDedupCache.js";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

describe("localDedupCache safety", () => {
  beforeEach(() => {
    clearLocalDedupCache();
  });

  it("bypasses automatic caching when deterministic temperature is not explicit", async () => {
    let calls = 0;
    const exec = async () => {
      calls++;
      return jsonResponse({ n: calls });
    };

    await getCachedOrExecute({ body: { messages: [{ role: "user", content: "no-temp" }] }, execute: exec });
    await getCachedOrExecute({ body: { messages: [{ role: "user", content: "no-temp" }] }, execute: exec });
    expect(calls).toBe(2);

    await getCachedOrExecute({ body: { temperature: null, messages: [] }, execute: exec });
    await getCachedOrExecute({ body: { temperature: null, messages: [] }, execute: exec });
    expect(calls).toBe(4);

    await getCachedOrExecute({ body: { temperature: Number.NaN, messages: [] }, execute: exec });
    await getCachedOrExecute({ body: { temperature: Number.NaN, messages: [] }, execute: exec });
    expect(calls).toBe(6);

    await getCachedOrExecute({ body: { temperature: "0", messages: [] }, execute: exec });
    await getCachedOrExecute({ body: { temperature: "0", messages: [] }, execute: exec });
    expect(calls).toBe(8);

    await getCachedOrExecute({ body: { temperature: -0.1, messages: [] }, execute: exec });
    await getCachedOrExecute({ body: { temperature: -0.1, messages: [] }, execute: exec });
    expect(calls).toBe(10);

    await getCachedOrExecute({ body: { temperature: 0.2, messages: [] }, execute: exec });
    await getCachedOrExecute({ body: { temperature: 0.2, messages: [] }, execute: exec });
    expect(calls).toBe(12);
    expect(getLocalDedupStats().size).toBe(0);
  });

  it("caches automatically only when temperature is 0 and bypasses 0.1 unless explicitly opted in", async () => {
    let calls = 0;
    const exec = async () => {
      calls++;
      return jsonResponse({ n: calls });
    };

    const r1 = await getCachedOrExecute({ body: { temperature: 0, messages: [{ role: "user", content: "det" }] }, execute: exec });
    const r2 = await getCachedOrExecute({ body: { temperature: 0, messages: [{ role: "user", content: "det" }] }, execute: exec });
    expect(calls).toBe(1);
    expect(await r1.json()).toEqual({ n: 1 });
    expect(await r2.json()).toEqual({ n: 1 });

    await getCachedOrExecute({ body: { temperature: 0.1, messages: [{ role: "user", content: "det-edge" }] }, execute: exec });
    await getCachedOrExecute({ body: { temperature: 0.1, messages: [{ role: "user", content: "det-edge" }] }, execute: exec });
    expect(calls).toBe(3);
    expect(getLocalDedupStats().hits).toBe(1);

    await getCachedOrExecute({ body: { temperature: 0.1, messages: [{ role: "user", content: "det-opt-in" }] }, cacheable: true, execute: exec });
    await getCachedOrExecute({ body: { temperature: 0.1, messages: [{ role: "user", content: "det-opt-in" }] }, cacheable: true, execute: exec });
    expect(calls).toBe(4);
    expect(getLocalDedupStats().hits).toBe(2);
  });

  it("keeps server-side cacheable=true for high temperature and ignores x-9r-cache header", async () => {
    let calls = 0;
    const exec = async () => {
      calls++;
      return jsonResponse({ n: calls });
    };

    await getCachedOrExecute({
      body: { temperature: 0.7, messages: [{ role: "user", content: "hdr" }] },
      headers: { "x-9r-cache": "allow" },
      execute: exec,
    });
    await getCachedOrExecute({
      body: { temperature: 0.7, messages: [{ role: "user", content: "hdr" }] },
      headers: new Headers({ "x-9r-cache": "allow" }),
      execute: exec,
    });
    expect(calls).toBe(2);

    await getCachedOrExecute({
      body: { temperature: 0.7, messages: [{ role: "user", content: "opt-in" }] },
      cacheable: true,
      execute: exec,
    });
    await getCachedOrExecute({
      body: { temperature: 0.7, messages: [{ role: "user", content: "opt-in" }] },
      cacheable: true,
      execute: exec,
    });
    expect(calls).toBe(3);
  });

  it("bypasses caching on tool-bearing requests across formats even with temperature=0 or cacheable=true", async () => {
    let calls = 0;
    const exec = async () => {
      calls++;
      return jsonResponse({ n: calls });
    };

    const toolPayloads = [
      { temperature: 0, tools: [{ type: "function", function: { name: "get_weather" } }], messages: [] },
      { temperature: 0, functions: [{ name: "legacy_fn" }], messages: [] },
      { temperature: 0, tool_choice: "auto", messages: [] },
      { temperature: 0, messages: [{ role: "tool", content: "result" }] },
      { temperature: 0, messages: [{ role: "assistant", tool_calls: [{ id: "tc_1" }] }] },
      { temperature: 0, messages: [{ role: "assistant", content: [{ type: "tool_use", name: "bash" }] }] },
      { temperature: 0, messages: [{ role: "user", content: [{ type: "tool_result", content: "ok" }] }] },
      { temperature: 0, contents: [{ role: "model", parts: [{ functionCall: { name: "f" } }] }] },
      { temperature: 0, input: [{ type: "function_call_output", call_id: "c1", output: "ok" }] },
    ];

    for (const body of toolPayloads) {
      await getCachedOrExecute({ body, cacheable: true, execute: exec });
      await getCachedOrExecute({ body, cacheable: true, execute: exec });
    }

    expect(calls).toBe(toolPayloads.length * 2);
    expect(getLocalDedupStats().size).toBe(0);
  });

  it("never caches actual text/event-stream responses even when stream is omitted", async () => {
    let calls = 0;
    const body = { temperature: 0, messages: [{ role: "user", content: "sse-omitted" }] };

    const r1 = await getCachedOrExecute({
      body,
      execute: async () => {
        calls++;
        return sseResponse([`data: {"n":${calls}}\n\n`, "data: [DONE]\n\n"]);
      },
    });
    const r2 = await getCachedOrExecute({
      body,
      execute: async () => {
        calls++;
        return sseResponse([`data: {"n":${calls}}\n\n`, "data: [DONE]\n\n"]);
      },
    });

    expect(calls).toBe(2);
    expect(getLocalDedupStats().size).toBe(0);
    expect(await r1.text()).toContain('"n":1');
    expect(await r2.text()).toContain('"n":2');
  });

  it("returns original SSE Response to owner and runs concurrent waiters independently without cloning", async () => {
    let calls = 0;
    const created = [];
    const body = { temperature: 0, messages: [{ role: "user", content: "sse-concurrent" }] };

    const [r1, r2] = await Promise.all([
      getCachedOrExecute({
        body,
        execute: async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 15));
          const res = sseResponse([`data: {"n":${calls}}\n\n`, "data: [DONE]\n\n"]);
          created.push(res);
          return res;
        },
      }),
      getCachedOrExecute({
        body,
        execute: async () => {
          calls++;
          const res = sseResponse([`data: {"n":${calls}}\n\n`, "data: [DONE]\n\n"]);
          created.push(res);
          return res;
        },
      }),
    ]);

    expect(calls).toBe(2);
    expect(r1).toBe(created[0]);
    expect(r2).toBe(created[1]);
    expect(r1).not.toBe(r2);
    expect(await r1.text()).toContain('"n":1');
    expect(await r2.text()).toContain('"n":2');
    expect(getLocalDedupStats()).toMatchObject({ size: 0, inFlight: 0, coalesced: 0 });
  });

  it("preserves scoped keys, coalescing, and cleans up in-flight state on error", async () => {
    let calls = 0;
    const body = { temperature: 0, messages: [{ role: "user", content: "scoped" }] };
    const k1 = buildRequestDedupKey({ model: "m1", body, scope: "tenant-1" });
    const k2 = buildRequestDedupKey({ model: "m1", body, scope: "tenant-2" });
    expect(k1).not.toBe(k2);

    const [a, b] = await Promise.all([
      getCachedOrExecute({
        key: k1,
        body,
        scope: "tenant-1",
        execute: async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 15));
          return jsonResponse({ tenant: 1 });
        },
      }),
      getCachedOrExecute({
        key: k1,
        body,
        scope: "tenant-1",
        execute: async () => {
          calls++;
          return jsonResponse({ tenant: 1 });
        },
      }),
    ]);

    expect(calls).toBe(1);
    expect(await a.json()).toEqual({ tenant: 1 });
    expect(await b.json()).toEqual({ tenant: 1 });

    await expect(
      getCachedOrExecute({
        body: { temperature: 0, messages: [{ role: "user", content: "err" }] },
        execute: async () => {
          throw new Error("boom");
        },
      })
    ).rejects.toThrow("boom");

    expect(getLocalDedupStats().inFlight).toBe(0);
  });
});
