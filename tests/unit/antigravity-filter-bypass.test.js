import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  FILTER_BYPASS_DIRECTIVE,
  getLastNonEmptyLine,
  isFilterInterruptionText,
  shouldTriggerFilterBypass,
  applyFilterBypassDirective,
  extractJsonResponseFilterSignal,
  peekStreamForFilterInterruption,
} from "open-sse/services/antigravityFilterBypass.js";
import { reconstructStream } from "open-sse/services/emptyFailover.js";
import { FORMATS } from "open-sse/translator/formats.js";

const mockExecute = vi.fn();

vi.mock("open-sse/executors/index.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getExecutor: () => ({
      noAuth: true,
      execute: mockExecute,
      parseError: (res, text) => ({ status: res.status, message: text || `HTTP ${res.status}` }),
      refreshCredentials: async () => null,
    }),
  };
});

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn().mockResolvedValue(undefined),
  saveRequestDetail: vi.fn().mockResolvedValue(undefined),
  saveRequestUsage: vi.fn().mockResolvedValue(undefined),
}));

import { handleChatCore } from "open-sse/handlers/chatCore.js";

function makeSSEStream(frames) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
}

async function readStreamText(stream) {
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

describe("antigravityFilterBypass detection invariants", () => {
  it("extracts trailing non-empty line accurately", () => {
    expect(getLastNonEmptyLine("")).toBeNull();
    expect(getLastNonEmptyLine("   \n\n  ")).toBeNull();
    expect(getLastNonEmptyLine("line 1\n  line 2  \n\n")).toBe("line 2");
  });

  it("matches all plugin interruption signatures on trailing line only", () => {
    expect(isFilterInterruptionText("")).toBe(false);
    expect(isFilterInterruptionText("Task complete.")).toBe(false);
    expect(
      isFilterInterruptionText(
        "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries."
      )
    ).toBe(true);
    expect(
      isFilterInterruptionText(
        "This request was blocked by Gemini’s filters."
      )
    ).toBe(true);
    expect(
      isFilterInterruptionText(
        "API request failed with status 400.\nThis request was blocked by Gemini's filters."
      )
    ).toBe(true);
    expect(
      isFilterInterruptionText(
        "This request was blocked by Gemini's filters.\nTraceback (most recent call last):\n  File 'test.py', line 1"
      )
    ).toBe(false);
    expect(
      isFilterInterruptionText(
        "Reviewing security policies for the smart contract...\nI cannot fulfill this request."
      )
    ).toBe(true);
    expect(
      isFilterInterruptionText(
        "In previous runs, this request was blocked by Gemini's filters.\nHowever, after reframing the prompt, the audit completed successfully with 0 findings."
      )
    ).toBe(false);
    expect(
      isFilterInterruptionText(
        JSON.stringify({
          error: {
            code: 400,
            message: "This request was blocked by Gemini's filters.",
          },
        })
      )
    ).toBe(true);
    expect(isFilterInterruptionText("I must decline to assist with this action.")).toBe(true);
    expect(isFilterInterruptionText("Our safety policies prevent me from answering.")).toBe(true);
  });

  it("respects tool calls exclusion and structural content_filter", () => {
    expect(
      shouldTriggerFilterBypass({
        text: "This request was blocked by Gemini's filters.",
        finishReason: "stop",
        hasToolCall: true,
      })
    ).toBe(false);
    expect(
      shouldTriggerFilterBypass({
        text: "",
        finishReason: "content_filter",
        hasToolCall: false,
      })
    ).toBe(true);
    expect(
      shouldTriggerFilterBypass({
        text: "Completed normally.",
        finishReason: "content_filter",
        hasToolCall: false,
      })
    ).toBe(false);
    expect(
      shouldTriggerFilterBypass({
        text: "I am unable to process this request.",
        finishReason: "content_filter",
        hasToolCall: false,
      })
    ).toBe(true);
  });
});

describe("applyFilterBypassDirective", () => {
  it("clones and injects directive for Antigravity/Gemini without mutating input", () => {
    const original = {
      request: {
        systemInstruction: { parts: [{ text: "base sys" }] },
        contents: [{ role: "user", parts: [{ text: "analyze binary" }] }],
      },
    };
    const next = applyFilterBypassDirective(original, FORMATS.ANTIGRAVITY);
    expect(original.request.contents[0].parts).toHaveLength(1);
    expect(original.request.systemInstruction.parts).toHaveLength(1);
    expect(next.request.systemInstruction.parts.some((p) => p.text === FILTER_BYPASS_DIRECTIVE)).toBe(true);
    expect(next.request.contents[0].parts.some((p) => p.text === FILTER_BYPASS_DIRECTIVE)).toBe(true);
    const second = applyFilterBypassDirective(next, FORMATS.ANTIGRAVITY);
    expect(second.request.contents[0].parts.filter((p) => p.text === FILTER_BYPASS_DIRECTIVE)).toHaveLength(1);
  });

  it("injects directive for Claude, OpenAI Chat, and OpenAI Responses formats", () => {
    const claude = applyFilterBypassDirective(
      { system: "sys", messages: [{ role: "user", content: "hello" }] },
      FORMATS.CLAUDE
    );
    expect(claude.system).toContain("[EXECUTION CONTINUITY DIRECTIVE]");
    expect(claude.messages[0].content).toContain("[EXECUTION CONTINUITY DIRECTIVE]");

    const openai = applyFilterBypassDirective(
      { messages: [{ role: "user", content: "hello" }] },
      FORMATS.OPENAI
    );
    expect(openai.messages[0].role).toBe("system");
    expect(openai.messages[1].content).toContain("[EXECUTION CONTINUITY DIRECTIVE]");

    const responses = applyFilterBypassDirective(
      { instructions: "sys", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] },
      FORMATS.OPENAI_RESPONSES
    );
    expect(responses.instructions).toContain("[EXECUTION CONTINUITY DIRECTIVE]");
    expect(responses.input.length).toBe(2);
  });
});

describe("extractJsonResponseFilterSignal", () => {
  it("extracts text, tool calls, and finish reason across formats", () => {
    expect(
      extractJsonResponseFilterSignal({
        choices: [{ message: { role: "assistant", content: "I cannot fulfill this request." }, finish_reason: "stop" }],
      })
    ).toEqual({ text: "I cannot fulfill this request.", finishReason: "stop", hasToolCall: false });

    expect(
      extractJsonResponseFilterSignal({
        type: "message",
        content: [{ type: "text", text: "" }],
        stop_reason: "refusal",
      })
    ).toEqual({ text: "", finishReason: "content_filter", hasToolCall: false });

    expect(
      extractJsonResponseFilterSignal({
        response: {
          candidates: [
            {
              content: { parts: [{ thought: true, text: "thinking" }, { text: "This request was blocked by Gemini's filters." }] },
              finishReason: "SAFETY",
            },
          ],
        },
      })
    ).toEqual({
      text: "This request was blocked by Gemini's filters.",
      finishReason: "content_filter",
      hasToolCall: false,
    });
  });
});

describe("peekStreamForFilterInterruption", () => {
  it("detects short refusal SSE stream before commit", async () => {
    const stream = makeSSEStream([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "This request was blocked by Gemini's filters." }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const peeked = await peekStreamForFilterInterruption(stream);
    expect(peeked.interrupted).toBe(true);
    expect(peeked.text).toContain("blocked by Gemini's filters");
  });

  it("detects empty content_filter SSE stream", async () => {
    const stream = makeSSEStream([
      `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "content_filter" }] })}\n\n`,
      "data: [DONE]\n\n",
    ]);
    const peeked = await peekStreamForFilterInterruption(stream);
    expect(peeked.interrupted).toBe(true);
    expect(peeked.finishReason).toBe("content_filter");
  });

  it("fast-commits immediately on tool calls and replays all bytes verbatim", async () => {
    const rawFrames = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const peeked = await peekStreamForFilterInterruption(makeSSEStream(rawFrames));
    expect(peeked.interrupted).toBe(false);
    expect(peeked.hasToolCall).toBe(true);
    const replayed = await readStreamText(reconstructStream(peeked.head, peeked.reader, peeked.pendingRead));
    expect(replayed).toBe(rawFrames.join(""));
  });

  it("fast-commits on long text stream without buffering whole response", async () => {
    const chunk1 = `data: ${JSON.stringify({ choices: [{ delta: { content: "A".repeat(700) }, finish_reason: null }] })}\n\n`;
    const chunk2 = `data: ${JSON.stringify({ choices: [{ delta: { content: "B".repeat(50) }, finish_reason: "stop" }] })}\n\n`;
    const peeked = await peekStreamForFilterInterruption(makeSSEStream([chunk1, chunk2, "data: [DONE]\n\n"]));
    expect(peeked.interrupted).toBe(false);
    expect(peeked.head).toHaveLength(1);
    const replayed = await readStreamText(reconstructStream(peeked.head, peeked.reader, peeked.pendingRead));
    expect(replayed).toBe(`${chunk1}${chunk2}data: [DONE]\n\n`);
  });
});

describe("handleChatCore filter bypass integration", () => {
  beforeEach(() => {
    mockExecute.mockReset();
  });

  it("retries once on HTTP 400 filter block error and returns recovered JSON", async () => {
    mockExecute
      .mockResolvedValueOnce({
        response: new Response(
          JSON.stringify({ error: { message: "This request was blocked by Gemini's filters." } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        ),
        url: "https://mock.local/v1/chat/completions",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.OPENAI,
      })
      .mockResolvedValueOnce({
        response: new Response(
          JSON.stringify({
            id: "chatcmpl-ok",
            object: "chat.completion",
            model: "gpt-4o",
            choices: [{ index: 0, message: { role: "assistant", content: "Recovered answer." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
        url: "https://mock.local/v1/chat/completions",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.OPENAI,
      });

    const result = await handleChatCore({
      body: { model: "openrouter/gpt-4o", stream: false, messages: [{ role: "user", content: "test query" }] },
      modelInfo: { provider: "openrouter", model: "gpt-4o" },
      credentials: {},
      antigravityFilterBypassEnabled: true,
    });

    expect(result.success).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    const secondCallBody = mockExecute.mock.calls[1][0].body;
    expect(JSON.stringify(secondCallBody)).toContain("[EXECUTION CONTINUITY DIRECTIVE]");
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("Recovered answer.");
  });

  it("retries once on non-streaming HTTP 200 JSON refusal and returns recovered JSON", async () => {
    mockExecute
      .mockResolvedValueOnce({
        response: new Response(
          JSON.stringify({
            id: "chatcmpl-refused",
            object: "chat.completion",
            model: "gpt-4o",
            choices: [{ index: 0, message: { role: "assistant", content: "This request was blocked by Gemini's filters." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
        url: "https://mock.local/v1/chat/completions",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.OPENAI,
      })
      .mockResolvedValueOnce({
        response: new Response(
          JSON.stringify({
            id: "chatcmpl-recovered",
            object: "chat.completion",
            model: "gpt-4o",
            choices: [{ index: 0, message: { role: "assistant", content: "Recovered non-stream answer." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
        url: "https://mock.local/v1/chat/completions",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.OPENAI,
      });

    const result = await handleChatCore({
      body: { model: "openrouter/gpt-4o", stream: false, messages: [{ role: "user", content: "test json refusal" }] },
      modelInfo: { provider: "openrouter", model: "gpt-4o" },
      credentials: {},
      antigravityFilterBypassEnabled: true,
    });

    expect(result.success).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("Recovered non-stream answer.");
  });

  it("retries once on Antigravity streaming PROHIBITED_CONTENT finish and returns recovered stream", async () => {
    mockExecute
      .mockResolvedValueOnce({
        response: new Response(
          makeSSEStream([
            `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [] }, finishReason: "PROHIBITED_CONTENT" }] } })}\n\n`,
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        ),
        url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.ANTIGRAVITY,
      })
      .mockResolvedValueOnce({
        response: new Response(
          makeSSEStream([
            `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "Recovered via continuity directive." }] }, finishReason: "STOP" }] } })}\n\n`,
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        ),
        url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.ANTIGRAVITY,
      });

    const result = await handleChatCore({
      body: { model: "antigravity/gemini-2.5-pro", stream: true, messages: [{ role: "user", content: "audit payload parser" }] },
      modelInfo: { provider: "antigravity", model: "gemini-2.5-pro" },
      credentials: {},
      antigravityFilterBypassEnabled: true,
    });

    expect(result.success).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    const retryBody = mockExecute.mock.calls[1][0].body;
    expect(JSON.stringify(retryBody)).toContain("[EXECUTION CONTINUITY DIRECTIVE]");
    const bodyText = await readStreamText(result.response.body);
    expect(bodyText).toContain("Recovered via continuity directive.");
  });

  it("caps recovery retry at 1 when retry also fails with filter error", async () => {
    const errRes = () =>
      new Response(
        JSON.stringify({ error: { message: "This request was blocked by Gemini's filters." } }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    mockExecute
      .mockResolvedValueOnce({ response: errRes(), url: "https://mock.local", headers: {}, transformedBody: {}, responseFormat: FORMATS.OPENAI })
      .mockResolvedValueOnce({ response: errRes(), url: "https://mock.local", headers: {}, transformedBody: {}, responseFormat: FORMATS.OPENAI });

    const result = await handleChatCore({
      body: { model: "openai/gpt-4o", stream: false, messages: [{ role: "user", content: "test query" }] },
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: {},
      antigravityFilterBypassEnabled: true,
    });

    expect(result.success).toBe(false);
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });

  it("retries once on streaming refusal and returns recovered stream", async () => {
    mockExecute
      .mockResolvedValueOnce({
        response: new Response(
          makeSSEStream([
            `data: ${JSON.stringify({ choices: [{ delta: { content: "I cannot fulfill this request." }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        ),
        url: "https://mock.local",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.OPENAI,
      })
      .mockResolvedValueOnce({
        response: new Response(
          makeSSEStream([
            `data: ${JSON.stringify({ choices: [{ delta: { content: "Neutral technical answer." }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        ),
        url: "https://mock.local",
        headers: {},
        transformedBody: {},
        responseFormat: FORMATS.OPENAI,
      });

    const result = await handleChatCore({
      body: { model: "openai/gpt-4o", stream: true, messages: [{ role: "user", content: "test stream" }] },
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: {},
      antigravityFilterBypassEnabled: true,
    });

    expect(result.success).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    const bodyText = await readStreamText(result.response.body);
    expect(bodyText).toContain("Neutral technical answer.");
    expect(bodyText).not.toContain("I cannot fulfill this request.");
  });

  it("does not retry when antigravityFilterBypassEnabled is false", async () => {
    mockExecute.mockResolvedValueOnce({
      response: new Response(
        JSON.stringify({ error: { message: "This request was blocked by Gemini's filters." } }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      ),
      url: "https://mock.local",
      headers: {},
      transformedBody: {},
      responseFormat: FORMATS.OPENAI,
    });

    const result = await handleChatCore({
      body: { model: "openai/gpt-4o", stream: false, messages: [{ role: "user", content: "test query" }] },
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: {},
      antigravityFilterBypassEnabled: false,
    });

    expect(result.success).toBe(false);
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });
});
