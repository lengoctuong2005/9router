import { describe, it, expect, vi } from "vitest";
import {
  extractTextFromSSELine,
  buildContinuationBody,
  createStitchingStream,
  raceHedgedCandidates,
} from "../../open-sse/services/emptyFailover.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

const enc = new TextEncoder();

function makeSSEResponse(chunks, { errorAfter = null, status = 200 } = {}) {
  let i = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (errorAfter !== null && i >= errorAfter) {
        controller.error(new Error("upstream reset"));
        return;
      }
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(enc.encode(chunks[i++]));
    },
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } });
}

async function readAllText(response) {
  const reader = response.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

function extractCombinedSSEText(raw) {
  return raw
    .split("\n")
    .map((line) => extractTextFromSSELine(line))
    .join("");
}

describe("P3-2 extractTextFromSSELine & buildContinuationBody", () => {
  it("extracts text from OpenAI, Claude, and Responses SSE lines", () => {
    expect(extractTextFromSSELine('data: {"choices":[{"delta":{"content":"hello"}}]}')).toBe("hello");
    expect(extractTextFromSSELine('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}')).toBe("world");
    expect(extractTextFromSSELine('data: {"type":"response.output_text.delta","delta":"resp"}')).toBe("resp");
    expect(extractTextFromSSELine("data: [DONE]")).toBe("");
  });

  it("builds non-mutating continuation bodies across formats", () => {
    const origOpenAI = { model: "gpt-4o", messages: [{ role: "user", content: "Hi" }] };
    const contOpenAI = buildContinuationBody(origOpenAI, "Hello ", { format: "openai" });
    expect(origOpenAI.messages).toHaveLength(1);
    expect(contOpenAI.messages).toHaveLength(3);
    expect(contOpenAI.messages[1]).toEqual({ role: "assistant", content: "Hello " });

    const origResp = { model: "gpt-5", input: [{ role: "user", content: "Hi" }] };
    const contResp = buildContinuationBody(origResp, "Part", { format: "responses" });
    expect(contResp.input).toHaveLength(3);
    expect(contResp.input[1].role).toBe("assistant");

    const origGem = { contents: [{ role: "user", parts: [{ text: "Hi" }] }] };
    const contGem = buildContinuationBody(origGem, "Part", { format: "gemini" });
    expect(contGem.contents).toHaveLength(3);
    expect(contGem.contents[1].role).toBe("model");
  });
});

describe("P3-2 createStitchingStream", () => {
  it("stitches fallback stream on mid-stream drop without repeating overlapping prefix", async () => {
    const primary = makeSSEResponse(
      [
        'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
      ],
      { errorAfter: 2 }
    );

    const onMidStreamDrop = vi.fn(async ({ accumulatedText }) => {
      expect(accumulatedText).toBe("Hello world");
      return makeSSEResponse([
        'data: {"choices":[{"delta":{"content":"wor"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ld! Next"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      ]);
    });

    const stitched = createStitchingStream(primary, { onMidStreamDrop });
    const raw = await readAllText(stitched);

    expect(onMidStreamDrop).toHaveBeenCalledTimes(1);
    expect(extractCombinedSSEText(raw)).toBe("Hello world! Next");
    expect(raw).toContain("data: [DONE]");
  });

  it("stitches when primary closes without terminal frame after emitting content", async () => {
    const primary = makeSSEResponse([
      'data: {"choices":[{"delta":{"content":"Alpha "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Beta"}}]}\n\n',
    ]);

    const onMidStreamDrop = vi.fn(async ({ accumulatedText }) => {
      expect(accumulatedText).toBe("Alpha Beta");
      return makeSSEResponse([
        'data: {"choices":[{"delta":{"content":" Gamma"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const stitched = createStitchingStream(primary, { onMidStreamDrop });
    const raw = await readAllText(stitched);

    expect(onMidStreamDrop).toHaveBeenCalledTimes(1);
    expect(extractCombinedSSEText(raw)).toBe("Alpha Beta Gamma");
    expect(raw.match(/data: \[DONE\]/g)).toHaveLength(1);
  });

  it("does not call onMidStreamDrop when primary completes cleanly with [DONE]", async () => {
    const primary = makeSSEResponse([
      'data: {"choices":[{"delta":{"content":"Clean "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"finish"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]);

    const onMidStreamDrop = vi.fn();
    const stitched = createStitchingStream(primary, { onMidStreamDrop });
    const raw = await readAllText(stitched);

    expect(onMidStreamDrop).not.toHaveBeenCalled();
    expect(extractCombinedSSEText(raw)).toBe("Clean finish");
  });

  it("handles onMidStreamDrop throwing without crashing stream", async () => {
    const primary = makeSSEResponse(
      ['data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n'],
      { errorAfter: 1 }
    );
    const onMidStreamDrop = vi.fn(async () => {
      throw new Error("backup unavailable");
    });

    const stitched = createStitchingStream(primary, { onMidStreamDrop });
    const raw = await readAllText(stitched);

    expect(raw).toContain("Partial");
    expect(raw).toContain("backup unavailable");
    expect(raw).toContain("data: [DONE]");
  });

  it("disables stitching when primary drops or closes with an unterminated trailing SSE fragment", async () => {
    const primaryErrorDrop = makeSSEResponse(
      [
        'data: {"choices":[{"delta":{"content":"Working"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read"',
      ],
      { errorAfter: 2 }
    );
    const onMidStreamDropErr = vi.fn();
    const stitchedErr = createStitchingStream(primaryErrorDrop, { onMidStreamDrop: onMidStreamDropErr });
    await expect(readAllText(stitchedErr)).rejects.toThrow("upstream reset");
    expect(onMidStreamDropErr).not.toHaveBeenCalled();

    const primaryTruncatedEof = makeSSEResponse([
      'data: {"choices":[{"delta":{"content":"Working"}}]}\n\n',
      'data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"tu_1"',
    ]);
    const onMidStreamDropEof = vi.fn();
    const stitchedEof = createStitchingStream(primaryTruncatedEof, { onMidStreamDrop: onMidStreamDropEof });
    const eofRaw = await readAllText(stitchedEof);
    expect(onMidStreamDropEof).not.toHaveBeenCalled();
    expect(eofRaw).not.toContain("data: [DONE]");
  });

  it("disables stitching when primary emits a Claude server_tool_use block before dropping", async () => {
    const primary = makeSSEResponse(
      [
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Searching"}}\n\n',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"srv_1","name":"web_search"}}\n\n',
      ],
      { errorAfter: 2 }
    );
    const onMidStreamDrop = vi.fn();
    const stitched = createStitchingStream(primary, { onMidStreamDrop });
    await expect(readAllText(stitched)).rejects.toThrow("upstream reset");
    expect(onMidStreamDrop).not.toHaveBeenCalled();
  });
});

describe("P3-2 raceHedgedCandidates", () => {
  it("never dispatches hedged backup when primary resolves before hedgeDelayMs", async () => {
    const dispatchCandidate = vi.fn(async (model) => {
      await new Promise((r) => setTimeout(r, 15));
      return new Response(model, { status: 200 });
    });

    const result = await raceHedgedCandidates({
      models: ["primary", "backup"],
      dispatchCandidate,
      hedgeDelayMs: 120,
    });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("primary");
    expect(result.dispatchedCount).toBe(1);
    expect(dispatchCandidate).toHaveBeenCalledTimes(1);
  });

  it("dispatches hedged backup after hedgeDelayMs, wins with faster backup, and aborts slow primary", async () => {
    let primaryAborted = false;
    const dispatchCandidate = vi.fn((model, signal) => {
      if (model === "primary") {
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            primaryAborted = true;
            reject(new Error("aborted"));
          });
          setTimeout(() => resolve(new Response("slow", { status: 200 })), 500);
        });
      }
      return new Promise((resolve) => {
        setTimeout(() => resolve(new Response("fast-backup", { status: 200 })), 10);
      });
    });

    const result = await raceHedgedCandidates({
      models: ["primary", "backup"],
      dispatchCandidate,
      hedgeDelayMs: 30,
    });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("backup");
    expect(result.dispatchedCount).toBe(2);
    expect(primaryAborted).toBe(true);
  });

  it("dispatches backup immediately on fast primary failure without waiting full hedgeDelayMs", async () => {
    const start = Date.now();
    const dispatchCandidate = vi.fn(async (model) => {
      if (model === "primary") {
        return new Response("bad", { status: 502 });
      }
      return new Response("recovered", { status: 200 });
    });

    const result = await raceHedgedCandidates({
      models: ["primary", "backup"],
      dispatchCandidate,
      hedgeDelayMs: 1000,
    });

    const elapsed = Date.now() - start;
    expect(result.ok).toBe(true);
    expect(result.model).toBe("backup");
    expect(result.dispatchedCount).toBe(2);
    expect(elapsed).toBeLessThan(200);
  });

  it("wires mid-stream stitching and hedgedRacing inside handleComboChat", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const seenBodies = [];
    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "Write a story" }] },
      models: ["openai/m0", "openai/m1"],
      comboName: "stitch-combo",
      comboStrategy: "fallback",
      streamStitching: true,
      log,
      handleSingleModel: async (b, m) => {
        seenBodies.push({ m, msgs: b.messages });
        if (m === "openai/m0") {
          return makeSSEResponse(
            [
              'data: {"choices":[{"delta":{"content":"Once upon "}}]}\n\n',
              'data: {"choices":[{"delta":{"content":"a time"}}]}\n\n',
            ],
            { errorAfter: 1 }
          );
        }
        return makeSSEResponse([
          'data: {"choices":[{"delta":{"content":"a time in space."},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });
    const out = await readAllText(res);
    expect(out).toContain("Once upon ");
    expect(out).toContain("a time in space.");
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[1].msgs.some((m) => m.role === "assistant" && m.content === "Once upon ")).toBe(true);

    const hedgeRes = await handleComboChat({
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["openai/slow", "openai/fast"],
      comboName: "hedge-combo",
      comboStrategy: "fallback",
      hedgedRacing: true,
      hedgeDelayMs: 25,
      log,
      handleSingleModel: async (_b, m, opts) => {
        if (m === "openai/slow") {
          return await new Promise((resolve) => {
            const t = setTimeout(() => resolve(Response.json({ choices: [{ message: { content: "slow" } }] })), 400);
            opts?.signal?.addEventListener("abort", () => { clearTimeout(t); resolve(new Response("aborted", { status: 499 })); }, { once: true });
          });
        }
        return Response.json({ choices: [{ message: { content: "fast" } }] });
      },
    });
    const hedgeJson = await hedgeRes.json();
    expect(hedgeJson.choices[0].message.content).toBe("fast");
  });

  it("flushes partial fbBuf line on overlap resolution, cancels fbReader cleanly, and avoids hedged double-dispatch", async () => {
    const primary = makeSSEResponse(
      ['data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n'],
      { errorAfter: 1 }
    );
    let fbCancelled = false;
    const fbStream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hello world."}}]}\n\ndata: {"choices":[{"delta":{"co'));
        controller.enqueue(enc.encode('ntent":" Done"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
      cancel() {
        fbCancelled = true;
      },
    });
    const stitched = createStitchingStream(primary, {
      onMidStreamDrop: async () => new Response(fbStream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    const full = await readAllText(stitched);
    expect(full).toContain("world.");
    expect(full).toContain("Done");
    expect(full).toContain("[DONE]");

    let activeFbCancelled = false;
    const slowPrimary = makeSSEResponse(['data: {"choices":[{"delta":{"content":"Start"}}]}\n\n'], { errorAfter: 1 });
    const hangingFb = new Response(
      new ReadableStream({
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          activeFbCancelled = true;
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
    const cancellable = createStitchingStream(slowPrimary, {
      onMidStreamDrop: async () => hangingFb,
    });
    const r = cancellable.body.getReader();
    await r.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await r.cancel("client-closed");
    expect(activeFbCancelled).toBe(true);
    expect(fbCancelled).toBe(false);

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const dispatchCounts = { m0: 0, m1: 0 };
    const failHedgeRes = await handleComboChat({
      body: { messages: [{ role: "user", content: "ping" }] },
      models: ["openai/m0", "openai/m1"],
      comboName: "hedge-fail-combo",
      comboStrategy: "fallback",
      hedgedRacing: true,
      hedgeDelayMs: 5,
      log,
      handleSingleModel: async (_b, m) => {
        if (m === "openai/m0") dispatchCounts.m0++;
        if (m === "openai/m1") dispatchCounts.m1++;
        return new Response(JSON.stringify({ error: { message: "down" } }), { status: 503 });
      },
    });
    expect(failHedgeRes.status).toBe(503);
    expect(dispatchCounts).toEqual({ m0: 1, m1: 1 });

    const throwRace = await raceHedgedCandidates({
      models: ["a", "b"],
      hedgeDelayMs: 1,
      dispatchCandidate: async () => new Response("ok", { status: 200 }),
      isSuccessResponse: () => {
        throw new Error("validator exploded");
      },
    });
    expect(throwRace.ok).toBe(false);
    expect(throwRace.errors).toHaveLength(2);
  });

  it("waits for meaningful SSE content when primary flushes 200 headers, lets alternate win, replays bytes once, and cancels abandoned reader", async () => {
    let primaryReaderCancelled = false;
    let primarySignalAborted = false;
    const dispatchCandidate = vi.fn(async (model, signal) => {
      if (model === "primary") {
        signal.addEventListener("abort", () => { primarySignalAborted = true; }, { once: true });
        let sentHead = false;
        const stream = new ReadableStream({
          pull(controller) {
            if (!sentHead) {
              sentHead = true;
              controller.enqueue(enc.encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
              return;
            }
            return new Promise(() => {});
          },
          cancel() {
            primaryReaderCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      await new Promise((r) => setTimeout(r, 15));
      return makeSSEResponse([
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const result = await raceHedgedCandidates({
      models: ["primary", "backup"],
      dispatchCandidate,
      hedgeDelayMs: 25,
    });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("backup");
    expect(result.dispatchedCount).toBe(2);
    expect(result.peeked?.outcome).toBe("content");
    expect(primarySignalAborted).toBe(true);
    expect(primaryReaderCancelled).toBe(true);
    const bodyText = await readAllText(result.response);
    expect(extractCombinedSSEText(bodyText)).toBe("hello world");
    expect(bodyText.match(/"role":"assistant"/g)).toHaveLength(1);
  });

  it("handles hedged SSE header-flush stall inside handleComboChat without double-dispatch", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const dispatchCounts = { m0: 0, m1: 0 };
    let m0Cancelled = false;

    const res = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
      models: ["openai/m0", "openai/m1"],
      comboName: "hedge-sse-combo",
      comboStrategy: "fallback",
      hedgedRacing: true,
      hedgeDelayMs: 20,
      streamStitching: false,
      log,
      handleSingleModel: async (_b, m) => {
        if (m === "openai/m0") {
          dispatchCounts.m0++;
          let pushed = false;
          return new Response(
            new ReadableStream({
              pull(controller) {
                if (!pushed) {
                  pushed = true;
                  controller.enqueue(enc.encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
                  return;
                }
                return new Promise(() => {});
              },
              cancel() {
                m0Cancelled = true;
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } }
          );
        }
        dispatchCounts.m1++;
        return makeSSEResponse([
          'data: {"choices":[{"delta":{"content":"from-m1"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });

    const out = await readAllText(res);
    expect(extractCombinedSSEText(out)).toBe("from-m1");
    expect(dispatchCounts).toEqual({ m0: 1, m1: 1 });
    expect(m0Cancelled).toBe(true);
  });

  it("lets content candidate win when other hedged candidate returns terminal empty SSE and disposes losing reader", async () => {
    const result = await raceHedgedCandidates({
      models: ["empty-primary", "content-backup"],
      hedgeDelayMs: 1000,
      dispatchCandidate: async (model) => {
        if (model === "empty-primary") {
          return makeSSEResponse([
            'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSSEResponse([
          'data: {"choices":[{"delta":{"content":"winner"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("content-backup");
    expect(result.dispatchedCount).toBe(2);
    expect(extractCombinedSSEText(await readAllText(result.response))).toBe("winner");

    const slowContentWin = await raceHedgedCandidates({
      models: ["slow-content", "fast-empty"],
      hedgeDelayMs: 15,
      dispatchCandidate: async (model) => {
        if (model === "slow-content") {
          await new Promise((r) => setTimeout(r, 60));
          return makeSSEResponse([
            'data: {"choices":[{"delta":{"content":"slow-winner"}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSSEResponse([
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });

    expect(slowContentWin.ok).toBe(true);
    expect(slowContentWin.model).toBe("slow-content");
    expect(extractCombinedSSEText(await readAllText(slowContentWin.response))).toBe("slow-winner");
  });

  it("preserves terminal empty SSE on all-empty hedged pair and falls through to tail models when present", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const allEmptyRes = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
      models: ["openai/m0", "openai/m1"],
      comboName: "all-empty-hedge",
      comboStrategy: "fallback",
      hedgedRacing: true,
      hedgeDelayMs: 10,
      log,
      handleSingleModel: async () =>
        makeSSEResponse([
          'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
    });

    expect(allEmptyRes.status).toBe(200);
    const allEmptyRaw = await readAllText(allEmptyRes);
    expect(allEmptyRaw).toContain('"finish_reason":"stop"');
    expect(allEmptyRaw).toContain("data: [DONE]");

    let tailTried = false;
    const tailWinsRes = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
      models: ["openai/m0", "openai/m1", "openai/m2"],
      comboName: "empty-plus-tail-win",
      comboStrategy: "fallback",
      hedgedRacing: true,
      hedgeDelayMs: 10,
      log,
      handleSingleModel: async (_b, m) => {
        if (m === "openai/m2") {
          tailTried = true;
          return makeSSEResponse([
            'data: {"choices":[{"delta":{"content":"tail-content"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSSEResponse([
          'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });

    expect(tailTried).toBe(true);
    expect(tailWinsRes.status).toBe(200);
    expect(extractCombinedSSEText(await readAllText(tailWinsRes))).toBe("tail-content");

    const allThreeEmptyRes = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }], stream: true },
      models: ["openai/m0", "openai/m1", "openai/m2"],
      comboName: "empty-plus-tail-empty",
      comboStrategy: "fallback",
      hedgedRacing: true,
      hedgeDelayMs: 10,
      log,
      handleSingleModel: async (_b, m) =>
        makeSSEResponse([
          `data: {"id":"${m}","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n`,
          "data: [DONE]\n\n",
        ]),
    });

    expect(allThreeEmptyRes.status).toBe(200);
    const allThreeRaw = await readAllText(allThreeEmptyRes);
    expect(allThreeRaw).toContain('"id":"openai/m2"');
    expect(allThreeRaw).toContain("data: [DONE]");
  });

  it("aborts cleanly when signal cancels while an empty candidate is held", async () => {
    const ac = new AbortController();
    let secondAborted = false;
    const racePromise = raceHedgedCandidates({
      models: ["empty-first", "slow-second"],
      hedgeDelayMs: 1000,
      signal: ac.signal,
      dispatchCandidate: async (model, signal) => {
        if (model === "empty-first") {
          return makeSSEResponse([
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            secondAborted = true;
            reject(new Error("aborted"));
          }, { once: true });
        });
      },
    });

    await new Promise((r) => setTimeout(r, 25));
    ac.abort(new Error("client-abort"));
    const res = await racePromise;

    expect(res.ok).toBe(false);
    expect(secondAborted).toBe(true);
  });
});
