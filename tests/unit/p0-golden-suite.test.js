import { beforeEach, describe, expect, it } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { initState, translateRequest, translateResponse } from "../../open-sse/translator/index.js";
import { fixMissingToolResponses } from "../../open-sse/translator/concerns/toolCall.js";
import { anchorClaudeCache, normalizeClaudePassthrough } from "../../open-sse/translator/formats/claude.js";
import { compressMessages } from "../../open-sse/rtk/index.js";
import { isNoRetryFinish, peekStreamForContent, reconstructStream } from "../../open-sse/services/emptyFailover.js";
import {
  detectRequiredCapabilities,
  getRotatedModels,
  handleComboChat,
  recordComboModelFailure,
  reorderByCapabilities,
  resetComboCircuitsForTests,
  resetComboRotation,
} from "../../open-sse/services/combo.js";
import { getModelInfoCore, parseModel } from "../../open-sse/services/model.js";
import { stripModelContextMarker } from "../../open-sse/utils/modelMarkers.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { extractThinking, stripThinkingSuffix } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { checkFallbackError, getQuotaCooldown } from "../../open-sse/services/accountFallback.js";
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../../open-sse/config/defaultThinkingSignature.js";
import {
  calculateGoldenMetrics,
  createNoopLogger,
  makeJsonResponse,
  makeSseResponse,
  readStreamText,
} from "../fixtures/golden-suite-fixtures.js";

describe("P0 Golden Suite (Offline & Contract Fixtures)", () => {
  beforeEach(() => {
    resetComboCircuitsForTests();
    resetComboRotation();
  });

  it("1. handles single tool call round-trip (OpenAI <-> Claude)", () => {
    const openaiReq = {
      model: "claude-sonnet-4-6",
      messages: [
        { role: "user", content: "What is the weather in Hanoi?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_weather_1",
              type: "function",
              function: { name: "get_weather", arguments: JSON.stringify({ city: "Hanoi" }) },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_weather_1", content: "28C sunny" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Fetch weather",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
      ],
    };

    const claudeReq = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-4-6", structuredClone(openaiReq), true);
    expect(claudeReq.tools).toHaveLength(1);
    expect(claudeReq.tools[0].name).toBe("get_weather");
    expect(claudeReq.tools[0].input_schema.properties.city.type).toBe("string");

    const assistantMsg = claudeReq.messages.find((m) => m.role === "assistant");
    expect(assistantMsg.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_use",
          id: "call_weather_1",
          name: "get_weather",
          input: { city: "Hanoi" },
        }),
      ])
    );

    const toolResultMsg = claudeReq.messages[claudeReq.messages.length - 1];
    expect(toolResultMsg.role).toBe("user");
    expect(toolResultMsg.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "call_weather_1",
      content: "28C sunny",
    });

    const state = initState(FORMATS.OPENAI);
    const chunks = [
      { type: "message_start", message: { id: "msg_1", model: "claude-sonnet-4-6", usage: { input_tokens: 10 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":"Hanoi"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } },
    ];
    const emitted = chunks.flatMap((c) => translateResponse(FORMATS.CLAUDE, FORMATS.OPENAI, c, state));
    expect(emitted.some((e) => e.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "get_weather")).toBe(true);
    expect(emitted.some((e) => e.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments?.includes("Hanoi"))).toBe(true);
    expect(emitted.some((e) => e.choices?.[0]?.finish_reason === "tool_calls")).toBe(true);
  });

  it("2. translates parallel tool calls (3 tools) with all results present", () => {
    const req = {
      model: "claude-sonnet-4-6",
      messages: [
        { role: "user", content: "Run 3 checks" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "t1", arguments: '{"a":1}' } },
            { id: "call_2", type: "function", function: { name: "t2", arguments: '{"b":2}' } },
            { id: "call_3", type: "function", function: { name: "t3", arguments: '{"c":3}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "r1" },
        { role: "tool", tool_call_id: "call_2", content: "r2" },
        { role: "tool", tool_call_id: "call_3", content: "r3" },
      ],
    };

    const claudeReq = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-4-6", req, false);
    const assistant = claudeReq.messages.find((m) => m.role === "assistant");
    const toolUseIds = assistant.content.filter((b) => b.type === "tool_use").map((b) => b.id);
    expect(toolUseIds).toEqual(["call_1", "call_2", "call_3"]);

    const lastUser = claudeReq.messages[claudeReq.messages.length - 1];
    expect(lastUser.role).toBe("user");
    const resultIds = lastUser.content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
    expect(resultIds).toEqual(["call_1", "call_2", "call_3"]);
  });

  it("3. documents current fixMissingToolResponses contract when 1 result is missing from parallel batch vs all missing", () => {
    const partialMissing = {
      messages: [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_a", type: "function", function: { name: "fn_a", arguments: "{}" } },
            { id: "call_b", type: "function", function: { name: "fn_b", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_a", content: "ok" },
        { role: "user", content: "continue" },
      ],
    };
    fixMissingToolResponses(partialMissing);
    const injectedIdsPartial = partialMissing.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(injectedIdsPartial).toEqual(["call_a"]);

    const allMissing = {
      messages: [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_x", type: "function", function: { name: "fn_x", arguments: "{}" } },
            { id: "call_y", type: "function", function: { name: "fn_y", arguments: "{}" } },
          ],
        },
        { role: "user", content: "continue" },
      ],
    };
    fixMissingToolResponses(allMissing);
    const injectedIdsAll = allMissing.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(injectedIdsAll).toEqual(["call_x", "call_y"]);
  });

  it("4. preserves tool_result with is_error: true (RTK skips error traces)", () => {
    const errorTrace = "Error: ENOENT: no such file or directory\n" + "    at Object.<anonymous> (/app/index.js:12:5)\n".repeat(25);
    const normalOutput = "PASS tests/a.test.js\n".repeat(40);
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_err", is_error: true, content: errorTrace },
            { type: "tool_result", tool_use_id: "call_ok", is_error: false, content: normalOutput },
          ],
        },
      ],
    };

    compressMessages(body, true);
    expect(body.messages[0].content[0].is_error).toBe(true);
    expect(body.messages[0].content[0].content).toBe(errorTrace);
    expect(body.messages[0].content[1].is_error).toBe(false);
    expect(body.messages[0].content[1].content.length).toBeLessThanOrEqual(normalOutput.length);
  });

  it("5. handles mid-stream SSE truncation before [DONE] / message_stop", async () => {
    const truncatedContentRes = makeSseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}',
      'data: {"choices":[{"delta":{"content":"partial text"}}]}',
    ]);
    const contentPeek = await peekStreamForContent(truncatedContentRes.body, { deadlineMs: 500 });
    expect(contentPeek.outcome).toBe("content");
    expect(contentPeek.finishReason).toBeNull();
    const replayed = await readStreamText(reconstructStream(contentPeek.head, contentPeek.reader, contentPeek.pendingRead));
    expect(replayed).toContain("partial text");

    const truncatedEmptyRes = makeSseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}',
    ]);
    const emptyPeek = await peekStreamForContent(truncatedEmptyRes.body, { deadlineMs: 500 });
    expect(emptyPeek.outcome).toBe("empty");
    expect(emptyPeek.finishReason).toBeNull();
    expect(isNoRetryFinish(emptyPeek.finishReason)).toBe(false);
  });

  it("6. detects HTTP 200 SSE stream with empty content / MALFORMED_FUNCTION_CALL and fails over", async () => {
    const emptyRes = makeSseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
    ]);
    const peeked = await peekStreamForContent(emptyRes.body, { deadlineMs: 500 });
    expect(peeked.outcome).toBe("empty");
    expect(peeked.finishReason).toBe("stop");
    expect(isNoRetryFinish(peeked.finishReason)).toBe(false);

    const tried = [];
    const res = await handleComboChat({
      body: { model: "test-combo", messages: [{ role: "user", content: "hi" }], stream: true },
      models: ["gemini/gemini-2.5-pro", "openai/gpt-4o"],
      autoSwitch: false,
      log: createNoopLogger(),
      handleSingleModel: async (_body, modelStr) => {
        tried.push(modelStr);
        if (modelStr === "gemini/gemini-2.5-pro") {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"role":"assistant"}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
            "data: [DONE]",
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"recovered"}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
          "data: [DONE]",
        ]);
      },
    });
    expect(tried).toEqual(["gemini/gemini-2.5-pro", "openai/gpt-4o"]);
    const bodyText = await readStreamText(res.body);
    expect(bodyText).toContain("recovered");
  });

  it("7. treats HTTP 200 SSE stream with content_filter / refusal as no-retry", async () => {
    expect(isNoRetryFinish("content_filter")).toBe(true);
    expect(isNoRetryFinish("CONTENT_FILTER")).toBe(true);
    expect(isNoRetryFinish("stop")).toBe(false);

    const claudeRefusalRes = makeSseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_r","role":"assistant","content":[]}}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ]);
    const peeked = await peekStreamForContent(claudeRefusalRes.body, { deadlineMs: 500 });
    expect(peeked.outcome).toBe("empty");
    expect(peeked.finishReason).toBe("content_filter");
    expect(isNoRetryFinish(peeked.finishReason)).toBe(true);

    const tried = [];
    const res = await handleComboChat({
      body: { model: "test-combo", messages: [{ role: "user", content: "blocked" }], stream: true },
      models: ["claude/claude-sonnet-4-6", "openai/gpt-4o"],
      autoSwitch: false,
      log: createNoopLogger(),
      handleSingleModel: async (_body, modelStr) => {
        tried.push(modelStr);
        return makeSseResponse([
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}',
        ]);
      },
    });
    expect(tried).toEqual(["claude/claude-sonnet-4-6"]);
    expect(res.status).toBe(200);
  });

  it("8. executes cross-family fallback (OpenAI -> Claude -> Gemini)", async () => {
    expect(parseModel("openai/gpt-4o")).toMatchObject({ provider: "openai", model: "gpt-4o" });
    expect(parseModel("claude/claude-sonnet-4-6")).toMatchObject({ provider: "claude", model: "claude-sonnet-4-6" });
    expect(parseModel("gemini/gemini-2.5-pro")).toMatchObject({ provider: "gemini", model: "gemini-2.5-pro" });
    await expect(getModelInfoCore("claude-sonnet-4-6", {})).resolves.toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });

    const tried = [];
    const res = await handleComboChat({
      body: { model: "cross-family", messages: [{ role: "user", content: "hello" }], stream: false },
      models: ["openai/gpt-4o", "claude/claude-sonnet-4-6", "gemini/gemini-2.5-pro"],
      autoSwitch: false,
      log: createNoopLogger(),
      handleSingleModel: async (_body, modelStr) => {
        tried.push(modelStr);
        if (modelStr === "openai/gpt-4o") return makeJsonResponse({ error: "overloaded" }, 503);
        if (modelStr === "claude/claude-sonnet-4-6") return makeJsonResponse({ error: "internal" }, 500);
        return makeJsonResponse({ id: "g-1", choices: [{ message: { role: "assistant", content: "from gemini" }, finish_reason: "stop" }] }, 200);
      },
    });
    expect(tried).toEqual(["openai/gpt-4o", "claude/claude-sonnet-4-6", "gemini/gemini-2.5-pro"]);
    const json = await res.json();
    expect(json.choices[0].message.content).toBe("from gemini");
  });

  it("9. detects vision/image URL & base64 payloads on current turn only", () => {
    const urlCaps = detectRequiredCapabilities({
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
      ],
    });
    expect(urlCaps.has("vision")).toBe(true);

    const b64Caps = detectRequiredCapabilities({
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] },
      ],
    });
    expect(b64Caps.has("vision")).toBe(true);

    const claudeImgCaps = detectRequiredCapabilities({
      messages: [
        { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } }] },
      ],
    });
    expect(claudeImgCaps.has("vision")).toBe(true);

    const historyOnlyCaps = detectRequiredCapabilities({
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/old.png" } }] },
        { role: "assistant", content: "Saw it" },
        { role: "user", content: "Now summarize in text" },
      ],
    });
    expect(historyOnlyCaps.has("vision")).toBe(false);
  });

  it("10. detects PDF modality capability and reorders combo candidates", () => {
    const claudePdfCaps = detectRequiredCapabilities({
      messages: [
        { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } }] },
      ],
    });
    expect(claudePdfCaps.has("pdf")).toBe(true);

    const openaiPdfCaps = detectRequiredCapabilities({
      messages: [
        { role: "user", content: [{ type: "file", file: { file_data: "data:application/pdf;base64,JVBERi0=" } }] },
      ],
    });
    expect(openaiPdfCaps.has("pdf")).toBe(true);

    const reordered = reorderByCapabilities(
      ["deepseek/deepseek-chat", "claude/claude-sonnet-4-6"],
      new Set(["pdf"])
    );
    expect(reordered[0]).toBe("claude/claude-sonnet-4-6");
  });

  it("11. preserves and caps Claude cache_control markers in long multi-turn sessions", () => {
    const body = {
      system: [
        { type: "text", text: "Base instructions", cache_control: { type: "ephemeral" } },
        { type: "text", text: "Project rules" },
      ],
      tools: [
        { name: "tool_a", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
        { name: "tool_b", input_schema: { type: "object" } },
        { name: "tool_deferred", input_schema: { type: "object" }, defer_loading: true, cache_control: { type: "ephemeral" } },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "Turn 1", cache_control: { type: "ephemeral" } }] },
        { role: "assistant", content: [{ type: "text", text: "Ans 1", cache_control: { type: "ephemeral" } }] },
        { role: "user", content: [{ type: "text", text: "Turn 2", cache_control: { type: "ephemeral" } }] },
        { role: "assistant", content: [{ type: "text", text: "Ans 2", cache_control: { type: "ephemeral" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "done" }] },
      ],
    };

    const anchored = anchorClaudeCache(body);
    expect(anchored.system[0].cache_control).toBeUndefined();
    expect(anchored.system[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(anchored.tools[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(anchored.tools[2].cache_control).toBeUndefined();

    let markerCount = 0;
    for (const b of anchored.system) if (b.cache_control) markerCount += 1;
    for (const t of anchored.tools) if (t.cache_control) markerCount += 1;
    for (const m of anchored.messages) {
      for (const b of m.content) if (b.cache_control) markerCount += 1;
    }
    expect(markerCount).toBeLessThanOrEqual(4);
  });

  it("12. strips [1m] model context marker and resolves 1M capability routing", () => {
    expect(stripModelContextMarker("claude-opus-5[1m]")).toEqual({
      model: "claude-opus-5",
      contextMarker: "1m",
    });
    expect(stripModelContextMarker("gpt-6.2-sol[1M]")).toEqual({
      model: "gpt-6.2-sol",
      contextMarker: "1m",
    });
    expect(stripModelContextMarker("claude-sonnet-4-6")).toEqual({
      model: "claude-sonnet-4-6",
      contextMarker: null,
    });

    const codex1mCaps = getCapabilitiesForModel("codex", "gpt-6-astra[1m]");
    expect(codex1mCaps.contextWindow).toBe(872000);
  });

  it("13. enforces combo sticky round-robin and fallback ordering", () => {
    const models = ["openai/gpt-4o", "claude/claude-sonnet-4-6", "gemini/gemini-2.5-pro"];
    expect(getRotatedModels(models, "rr-combo", "round-robin", 2)).toEqual([
      "openai/gpt-4o",
      "claude/claude-sonnet-4-6",
      "gemini/gemini-2.5-pro",
    ]);
    expect(getRotatedModels(models, "rr-combo", "round-robin", 2)).toEqual([
      "openai/gpt-4o",
      "claude/claude-sonnet-4-6",
      "gemini/gemini-2.5-pro",
    ]);
    expect(getRotatedModels(models, "rr-combo", "round-robin", 2)).toEqual([
      "claude/claude-sonnet-4-6",
      "gemini/gemini-2.5-pro",
      "openai/gpt-4o",
    ]);

    expect(getRotatedModels(models, "fb-combo", "fallback", 2)).toEqual(models);
    expect(getRotatedModels(models, "fb-combo", "fallback", 2)).toEqual(models);
  });

  it("14. validates non-streaming JSON response contract for OpenAI & Claude", () => {
    const openaiCompletion = {
      id: "chatcmpl-123",
      object: "chat.completion",
      created: 1700000000,
      model: "gpt-4o",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello world" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
    };

    const passthrough = translateNonStreamingResponse(openaiCompletion, FORMATS.OPENAI, FORMATS.OPENAI);
    expect(passthrough).toEqual(openaiCompletion);

    const claudeMessage = translateNonStreamingResponse(openaiCompletion, FORMATS.OPENAI, FORMATS.CLAUDE);
    expect(claudeMessage.type).toBe("message");
    expect(claudeMessage.role).toBe("assistant");
    expect(claudeMessage.stop_reason).toBe("end_turn");
    expect(claudeMessage.content).toEqual([{ type: "text", text: "Hello world" }]);
    expect(claudeMessage.usage).toMatchObject({ input_tokens: 15, output_tokens: 5 });
  });

  it("15. validates OpenAI Responses API input/output format contract", () => {
    const responsesReq = {
      model: "gpt-4o",
      instructions: "Be concise.",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Check status" }] },
        { type: "function_call", call_id: "call_r1", name: "get_status", arguments: '{"id":7}' },
        { type: "function_call_output", call_id: "call_r1", output: "healthy" },
      ],
    };

    const openaiReq = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "gpt-4o", responsesReq, false);
    expect(openaiReq.messages.some((m) => m.role === "system" && m.content === "Be concise.")).toBe(true);
    expect(openaiReq.messages.some((m) => m.role === "assistant" && m.tool_calls?.[0]?.id === "call_r1")).toBe(true);
    expect(openaiReq.messages.some((m) => m.role === "tool" && m.tool_call_id === "call_r1" && m.content === "healthy")).toBe(true);

    const completion = {
      id: "chatcmpl-resp-1",
      created: 1700000100,
      model: "gpt-4o",
      choices: [
        {
          message: {
            role: "assistant",
            content: "Checking now.",
            tool_calls: [{ id: "call_out_1", type: "function", function: { name: "ping", arguments: '{"host":"localhost"}' } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
    };

    const responsesOut = translateNonStreamingResponse(completion, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES);
    expect(responsesOut.object).toBe("response");
    expect(responsesOut.status).toBe("completed");
    expect(responsesOut.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "message", role: "assistant" }),
        expect.objectContaining({ type: "function_call", call_id: "call_out_1", name: "ping" }),
      ])
    );
  });

  it("16. preserves valid reasoning / thinking blocks and strips foreign signatures", () => {
    const body = {
      model: "claude-sonnet-4-6",
      thinking: { type: "enabled", budget_tokens: 4096 },
      messages: [
        { role: "user", content: [{ type: "text", text: "Solve this" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Valid chain", signature: DEFAULT_THINKING_CLAUDE_SIGNATURE },
            { type: "thinking", thinking: "Foreign chain", signature: "invalid_sig" },
            { type: "text", text: "Done" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Next" }] },
      ],
    };

    const normalized = normalizeClaudePassthrough(body, "claude-sonnet-4-6");
    const assistantContent = normalized.messages[1].content;
    expect(assistantContent).toEqual([
      { type: "thinking", thinking: "Valid chain", signature: DEFAULT_THINKING_CLAUDE_SIGNATURE },
      { type: "text", text: "Done" },
    ]);

    expect(extractThinking({ reasoning_effort: "high" })).toEqual({ mode: "level", level: "high" });
    expect(stripThinkingSuffix("gemini-2.5-pro(high)")).toBe("gemini-2.5-pro");
  });

  it("17. computes 429 rate-limit backoff cooldown and skips open-circuit candidates", async () => {
    const first = checkFallbackError(429, "Rate limit exceeded", 0);
    expect(first.shouldFallback).toBe(true);
    expect(first.newBackoffLevel).toBe(1);
    expect(first.cooldownMs).toBe(getQuotaCooldown(1));
    expect(getQuotaCooldown(2)).toBe(getQuotaCooldown(1) * 2);
    expect(getQuotaCooldown(3)).toBe(getQuotaCooldown(1) * 4);

    const client400 = checkFallbackError(400, "invalid parameter", 0);
    expect(client400).toEqual({ shouldFallback: false, cooldownMs: 0, requestScoped: true });

    recordComboModelFailure("openai/gpt-4o");
    recordComboModelFailure("openai/gpt-4o");
    recordComboModelFailure("openai/gpt-4o");

    const tried = [];
    const res = await handleComboChat({
      body: { model: "cb-combo", messages: [{ role: "user", content: "hi" }], stream: false },
      models: ["openai/gpt-4o", "claude/claude-sonnet-4-6"],
      autoSwitch: false,
      log: createNoopLogger(),
      handleSingleModel: async (_body, modelStr) => {
        tried.push(modelStr);
        return makeJsonResponse({ id: "c-1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }, 200);
      },
    });
    expect(tried).toEqual(["claude/claude-sonnet-4-6"]);
    expect(res.status).toBe(200);
  });

  it("18. computes strict PASS / FAIL / SKIP accounting and baseline metrics", () => {
    const metrics = calculateGoldenMetrics([
      { status: "PASS", costUsd: 0.012, inputTokens: 1000, cachedInputTokens: 800, ttftMs: 120 },
      { status: "PASS", costUsd: 0.008, inputTokens: 1000, cachedInputTokens: 200, ttftMs: 250 },
      { status: "FAIL", costUsd: 0.010, inputTokens: 500, cachedInputTokens: 0, ttftMs: 900 },
      { status: "SKIP", costUsd: 99, inputTokens: 9999, cachedInputTokens: 9999, ttftMs: 9999 },
    ]);

    expect(metrics.pass).toBe(2);
    expect(metrics.fail).toBe(1);
    expect(metrics.skip).toBe(1);
    expect(metrics.evaluated).toBe(3);
    expect(metrics.total).toBe(4);
    expect(metrics.passRate).toBeCloseTo(2 / 3, 6);
    expect(metrics.costPerPass).toBeCloseTo(0.015, 6);
    expect(metrics.cacheHitPct).toBeCloseTo(40, 6);
    expect(metrics.ttftP95Ms).toBe(900);

    const zeroPass = calculateGoldenMetrics([
      { status: "FAIL", costUsd: 0.02, inputTokens: 0, cachedInputTokens: 0, ttftMs: 400 },
      { status: "SKIP" },
    ]);
    expect(zeroPass.passRate).toBe(0);
    expect(zeroPass.costPerPass).toBeNull();
    expect(zeroPass.cacheHitPct).toBe(0);
    expect(zeroPass.ttftP95Ms).toBe(400);
  });
});
