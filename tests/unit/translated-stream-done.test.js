import { describe, expect, it, vi } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/utils/usageTracking.js", async (importOriginal) => ({
  ...await importOriginal(),
  logUsage: vi.fn(),
}));

const frame = (data) => `data: ${JSON.stringify(data)}\n\n`;
const gemini = (parts, finishReason = "STOP") => frame({
  response: {
    responseId: "probe-response",
    candidates: [{ content: { role: "model", parts }, finishReason }],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
  },
});

async function translate(input, upstream = FORMATS.ANTIGRAVITY, client = FORMATS.OPENAI, fragmented = false) {
  const bytes = new TextEncoder().encode(input);
  const stream = new ReadableStream({
    start(controller) {
      if (fragmented) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      } else {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
  return new Response(stream.pipeThrough(createSSETransformStreamWithLogger(
    upstream, client, "antigravity", null, null, "gemini-4-hydrogen-low",
  ))).text();
}

const events = (text) => text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());

function expectOneDone(text) {
  expect(events(text).filter((event) => event === "[DONE]")).toHaveLength(1);
  expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
}

describe("translated OpenAI stream termination", () => {
  it.each(["", "data: [DONE]\n\n", "data: [DONE]", "data: [DONE]\n\ndata: [DONE]\n\n"])(
    "emits exactly one sentinel for upstream suffix %j", async (suffix) => {
      const text = await translate(gemini([{ text: "ROUTER_OK" }]) + suffix);
      expect(text).toContain('"content":"ROUTER_OK"');
      expect(text).toContain('"finish_reason":"stop"');
      expectOneDone(text);
    },
  );

  it("preserves UTF-8 text across single-byte chunks", async () => {
    const text = await translate(gemini([{ text: "kiểm tra" }]), FORMATS.ANTIGRAVITY, FORMATS.OPENAI, true);
    expect(text).toContain('"content":"kiểm tra"');
    expectOneDone(text);
  });

  it("preserves tool calls before the sentinel", async () => {
    const text = await translate(gemini([{ functionCall: { id: "call_probe", name: "lookup_probe", args: { key: "probe" } } }]));
    const parsed = events(text).filter((event) => event !== "[DONE]").map((event) => JSON.parse(event));
    const call = parsed.flatMap((event) => event.choices?.[0]?.delta?.tool_calls || [])[0];
    expect(call).toMatchObject({ id: "call_probe", function: { name: "lookup_probe" } });
    expect(JSON.parse(call.function.arguments)).toEqual({ key: "probe" });
    expect(parsed.at(-1).choices[0].finish_reason).toBe("tool_calls");
    expectOneDone(text);
  });

  it("preserves an unterminated final Gemini event", async () => {
    const text = await translate(gemini([{ text: "tail" }]).trimEnd());
    expect(text).toContain('"content":"tail"');
    expectOneDone(text);
  });

  it.each(["", "data: [DONE]\n\n", "data: [DONE]"])("keeps same-format OpenAI framing for suffix %j", async (suffix) => {
    const text = await translate(frame({ choices: [{ index: 0, delta: { content: "same" }, finish_reason: "stop" }] }) + suffix, FORMATS.OPENAI);
    expect(text).toContain('"content":"same"');
    expectOneDone(text);
  });

  it("does not add the OpenAI sentinel to Claude client output", async () => {
    const text = await translate(gemini([{ text: "CLAUDE_OK" }]), FORMATS.ANTIGRAVITY, FORMATS.CLAUDE);
    expect(text).toContain("CLAUDE_OK");
    expect(text).toContain("message_stop");
    expect(text).not.toContain("[DONE]");
  });

  it("does not add the sentinel to native Gemini output", async () => {
    const text = await translate(gemini([{ text: "NATIVE_OK" }]), FORMATS.ANTIGRAVITY, FORMATS.ANTIGRAVITY);
    expect(text).toContain("NATIVE_OK");
    expect(text).not.toContain("[DONE]");
  });

  it("propagates transport failure without a successful terminal marker", async () => {
    const failure = new Error("synthetic transport failure");
    const stream = new ReadableStream({ start(controller) { controller.error(failure); } });
    const output = stream.pipeThrough(createSSETransformStreamWithLogger(FORMATS.ANTIGRAVITY, FORMATS.OPENAI, "antigravity"));
    await expect(new Response(output).text()).rejects.toBe(failure);
  });
});
