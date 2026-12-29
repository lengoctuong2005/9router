import { describe, it, expect, vi, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  default: vi.fn(),
  proxyAwareFetch: vi.fn(async (_url, options) => {
    if (options?.directFetch) return options.directFetch(_url, options);
    throw new Error("Network disabled in payload-413-compaction test");
  }),
}));

vi.mock("../../open-sse/executors/index.js", async () => {
  const actual = await vi.importActual("../../open-sse/executors/index.js");
  return {
    ...actual,
    getExecutor: vi.fn((provider) => {
      if (provider === "openai" || provider === "claude") {
        return {
          noAuth: true,
          execute: executeMock,
          refreshCredentials: vi.fn().mockResolvedValue(null),
        };
      }
      return actual.getExecutor(provider);
    }),
  };
});

import {
  compactAntigravityBodyToLimit,
  downscaleAntigravityInlineMedia,
  downscalePayloadInlineMedia,
} from "../../open-sse/executors/base.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { compactBodyFor413Retry, dropHistoryMiddle, handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { ERROR_TYPES } from "../../open-sse/config/errorConfig.js";
import { resolveUpstreamHeadersTimeoutMs } from "../../open-sse/config/runtimeConfig.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { optimizeVisionPayload } from "../../open-sse/rtk/visionTileOptimizer.js";

function makeLargeWebpBase64(width = 2400, height = 1800) {
  const buf = execFileSync("ffmpeg", [
    "-nostdin", "-loglevel", "error",
    "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:duration=1`,
    "-frames:v", "1", "-c:v", "libwebp", "-lossless", "1", "-f", "webp", "pipe:1",
  ]);
  return buf.toString("base64");
}

describe("413 media compaction and headers timeout resilience", () => {
  beforeEach(() => {
    executeMock.mockReset();
  });

  it("downscales oversized Antigravity and Claude images via ffmpeg without corrupting mime keys", async () => {
    const origB64 = makeLargeWebpBase64();
    expect(origB64.length).toBeGreaterThan(45000);

    const agBody = {
      request: {
        contents: [
          { role: "user", parts: [{ inlineData: { mime_type: "image/webp", data: origB64 } }] },
        ],
      },
    };
    const agShrunk = await downscaleAntigravityInlineMedia(agBody, 10000);
    expect(agShrunk).toBe(true);
    const inline = agBody.request.contents[0].parts[0].inlineData;
    expect(inline.data.length).toBeLessThan(origB64.length);
    expect(inline.mime_type).toBe("image/webp");
    expect(inline.mimeType).toBeUndefined();

    const claudeBody = {
      messages: [
        {
          role: "user",
          content: [{ type: "image", source: { type: "base64", media_type: "image/webp", data: origB64 } }],
        },
      ],
    };
    const claudeShrunk = await downscalePayloadInlineMedia(claudeBody, 10000);
    expect(claudeShrunk).toBe(true);
    expect(claudeBody.messages[0].content[0].source.data.length).toBeLessThan(origB64.length);
  });

  it("preserves atomic functionCall/functionResponse pairs and strips historical attachments cleanly", () => {
    const body = {
      request: {
        contents: [
          { role: "user", parts: [{ text: "initial task" }] },
          { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "a.js" } } }] },
          { role: "user", parts: [{ functionResponse: { name: "read_file", response: { result: "A".repeat(12000) } } }] },
          { role: "model", parts: [{ functionCall: { name: "bash", args: { cmd: "ls" } } }] },
          { role: "user", parts: [{ functionResponse: { name: "bash", response: { result: "B".repeat(12000) } } }] },
        ],
      },
    };
    const mutated = compactAntigravityBodyToLimit(body, 10000);
    expect(mutated).toBe(true);
    const contents = body.request.contents;
    for (let i = 0; i < contents.length; i++) {
      const hasResp = contents[i]?.parts?.some((p) => p.functionResponse);
      if (hasResp && i > 0) {
        const prevHasCall = contents[i - 1]?.parts?.some((p) => p.functionCall);
        expect(prevHasCall).toBe(true);
      }
    }
    expect(contents.at(-1).parts[0].functionResponse.response.result.length).toBeLessThan(8500);
  });

  it("compacts historical images and attachments across Claude, OpenAI, Gemini, and Responses payloads", () => {
    const bigB64 = "A".repeat(12000);
    const claudeBody = {
      messages: [
        { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: bigB64 } }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: bigB64 } }] }],
        },
        { role: "assistant", content: [{ type: "text", text: "noted" }] },
        { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: bigB64 } }] },
      ],
    };
    expect(compactBodyFor413Retry(claudeBody)).toBe(true);
    expect(claudeBody.messages[0].content[0]).toEqual({ type: "text", text: "[omitted historical image]" });
    expect(claudeBody.messages[2].content[0].content[0]).toEqual({ type: "text", text: "[omitted historical document]" });
    expect(claudeBody.messages[4].content[0].type).toBe("image");

    const openaiBody = {
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${bigB64}` } }] },
        { role: "assistant", content: "reply" },
        { role: "user", content: [{ type: "text", text: "latest" }] },
      ],
    };
    expect(compactBodyFor413Retry(openaiBody)).toBe(true);
    expect(openaiBody.messages[0].content[0]).toEqual({ type: "text", text: "[omitted historical image]" });
  });

  it("proactively compacts oversized accumulated attachments before calling upstream", async () => {
    const prevThreshold = process.env.NINEROUTER_PROACTIVE_MEDIA_COMPACT_BYTES;
    process.env.NINEROUTER_PROACTIVE_MEDIA_COMPACT_BYTES = "50000";
    try {
      const largeImg = makeLargeWebpBase64();
      let sentBody = null;
      executeMock.mockImplementationOnce(async ({ body }) => {
        sentBody = structuredClone(body);
        return {
          response: new Response(JSON.stringify({
            id: "resp_1",
            object: "chat.completion",
            model: "gpt-4o",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }), { status: 200, headers: { "content-type": "application/json" } }),
          url: "https://api.openai.com/v1/chat/completions",
          headers: {},
          transformedBody: body,
        };
      });

      const res = await handleChatCore({
        body: {
          model: "openai/gpt-4o",
          stream: false,
          messages: [
            { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/webp;base64,${largeImg}` } }] },
            { role: "assistant", content: "seen" },
            { role: "user", content: [{ type: "text", text: "continue" }] },
          ],
        },
        modelInfo: { provider: "openai", model: "gpt-4o" },
        credentials: { apiKey: "test" },
        rtkEnabled: false,
      });

      expect(res.success).toBe(true);
      expect(executeMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sentBody).length).toBeLessThan(largeImg.length);
    } finally {
      if (prevThreshold === undefined) delete process.env.NINEROUTER_PROACTIVE_MEDIA_COMPACT_BYTES;
      else process.env.NINEROUTER_PROACTIVE_MEDIA_COMPACT_BYTES = prevThreshold;
    }
  });

  it("retries up to 2 tiers on upstream 413 with escalating compaction", async () => {
    const bigB64 = "A".repeat(12000);
    executeMock
      .mockResolvedValueOnce({
        response: new Response(JSON.stringify({ error: { message: "Payload too large" } }), { status: 413 }),
        url: "https://api.openai.com/v1/chat/completions",
        headers: {},
        transformedBody: {},
      })
      .mockResolvedValueOnce({
        response: new Response(JSON.stringify({ error: { message: "Still too large" } }), { status: 413 }),
        url: "https://api.openai.com/v1/chat/completions",
        headers: {},
        transformedBody: {},
      })
      .mockResolvedValueOnce({
        response: new Response(JSON.stringify({
          id: "resp_ok",
          object: "chat.completion",
          model: "gpt-4o",
          choices: [{ index: 0, message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }), { status: 200, headers: { "content-type": "application/json" } }),
        url: "https://api.openai.com/v1/chat/completions",
        headers: {},
        transformedBody: {},
      });

    const res = await handleChatCore({
      body: {
        model: "openai/gpt-4o",
        stream: false,
        messages: [
          { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${bigB64}` } }] },
          { role: "assistant", content: "a1" },
          { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${bigB64}` } }] },
          { role: "assistant", content: "a2" },
          { role: "user", content: [{ type: "text", text: "go" }] },
        ],
      },
      modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "test" },
      rtkEnabled: false,
    });

    expect(res.success).toBe(true);
    expect(executeMock).toHaveBeenCalledTimes(3);
  });

  it("handles Antigravity multi-turn image accumulation above 4 MiB without returning 413", async () => {
    const bigImg = makeLargeWebpBase64();
    const repeatCount = Math.ceil(4_500_000 / bigImg.length);
    const contents = [];
    for (let i = 0; i < repeatCount; i++) {
      contents.push({ role: "user", parts: [{ inlineData: { mime_type: "image/webp", data: bigImg } }] });
      contents.push({ role: "model", parts: [{ text: `turn ${i}` }] });
    }
    contents.push({ role: "user", parts: [{ text: "final question" }] });

    const executor = new AntigravityExecutor();
    const directFetch = vi.fn(async (_url, options) => {
      expect(Buffer.byteLength(options.body)).toBeLessThanOrEqual(4194304);
      return Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
    });

    const result = await executor.execute({
      model: "gemini-4-hydrogen-low",
      body: { model: "gemini-4-hydrogen-low", request: { contents } },
      stream: false,
      credentials: { projectId: "proj-1", connectionId: "conn-1" },
      directFetch,
    });

    expect(result.response.status).toBe(200);
    expect(directFetch).toHaveBeenCalledTimes(1);
  });

  it("maps 413 error config, wrapped request.contents vision inspection, and 504 headers timeout", async () => {
    expect(ERROR_TYPES[413]).toEqual({ type: "request_too_large", code: "request_too_large" });
    expect(resolveUpstreamHeadersTimeoutMs()).toBeGreaterThanOrEqual(15000);
    expect(checkFallbackError(504, "fetch headers timeout", 0, "antigravity")).toMatchObject({
      shouldFallback: false,
      cooldownMs: 0,
      requestScoped: true,
    });

    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const agBody = {
      request: {
        contents: [
          { role: "user", parts: [{ inlineData: { mime_type: "image/png", data: png1x1 } }] },
        ],
      },
    };
    const stats = await optimizeVisionPayload(agBody, { provider: "antigravity" });
    expect(stats.imagesInspected).toBe(1);
  });
});

describe("payload 413 compaction", () => {
  it("compactAntigravityBodyToLimit shrinks >4MB Gemini request.contents with historical inlineData while preserving last 2 turns", () => {
    const maxBytes = 4194304;
    const hugeBase64 = "A".repeat(5 * 1024 * 1024);
    const body = {
      request: {
        contents: [
          {
            role: "user",
            parts: [
              { text: "earlier turn" },
              { inlineData: { mimeType: "image/png", data: hugeBase64 } },
            ],
          },
          {
            role: "model",
            parts: [{ text: "x".repeat(6000) }],
          },
          {
            role: "user",
            parts: [
              { text: "latest turn with image" },
              { inlineData: { mimeType: "image/png", data: "KEEP_ME_LATEST" } },
            ],
          },
          {
            role: "model",
            parts: [{ text: "latest model reply" }],
          },
        ],
      },
    };

    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(maxBytes);
    const mutated = compactAntigravityBodyToLimit(body, maxBytes);
    expect(mutated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(maxBytes);
    expect(body.request.contents[0].parts[1]).toEqual({ text: "[omitted historical image/png]" });
    expect(body.request.contents[1].parts[0].text.length).toBeLessThan(4000);
    expect(body.request.contents[2].parts[1].inlineData.data).toBe("KEEP_ME_LATEST");
    expect(body.request.contents[3].parts[0].text).toBe("latest model reply");
  });

  it("compactAntigravityBodyToLimit drops oldest middle turns in pass 2 when pass 1 is still over limit", () => {
    const maxBytes = 1000;
    const body = {
      request: {
        contents: [
          { role: "user", parts: [{ text: "turn 0 " + "a".repeat(300) }] },
          { role: "model", parts: [{ text: "turn 1 " + "b".repeat(300) }] },
          { role: "user", parts: [{ text: "turn 2 " + "c".repeat(300) }] },
          { role: "model", parts: [{ text: "turn 3 " + "d".repeat(300) }] },
          { role: "user", parts: [{ text: "keep 4" }] },
          { role: "model", parts: [{ text: "keep 5" }] },
        ],
      },
    };

    const mutated = compactAntigravityBodyToLimit(body, maxBytes);
    expect(mutated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(maxBytes);
    expect(body.request.contents.at(-2).parts[0].text).toBe("keep 4");
    expect(body.request.contents.at(-1).parts[0].text).toBe("keep 5");
  });

  it("compactBodyFor413Retry strips historical base64 images/documents in Claude format while keeping latest turns", () => {
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "old prompt" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "OLD_IMG" } },
            { type: "document", source: { type: "base64", media_type: "application/pdf", data: "OLD_DOC" } },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "y".repeat(4500) }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", content: "z".repeat(4500) },
          ],
        },
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "LATEST_IMG" } },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "latest reply" }],
        },
      ],
    };

    expect(compactBodyFor413Retry(body)).toBe(true);
    expect(body.messages[0].content[1]).toEqual({ type: "text", text: "[omitted historical image]" });
    expect(body.messages[0].content[2]).toEqual({ type: "text", text: "[omitted historical document]" });
    expect(body.messages[1].content[0].text.length).toBeLessThan(3000);
    expect(body.messages[2].content[0].content.length).toBeLessThan(3000);
    expect(body.messages[3].content[0].source.data).toBe("LATEST_IMG");
    expect(body.messages[4].content[0].text).toBe("latest reply");
  });

  it("compactBodyFor413Retry strips historical data URI images and long tool messages in OpenAI format", () => {
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "see screenshot" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${"O".repeat(5000)}` } },
          ],
        },
        {
          role: "tool",
          content: "t".repeat(5000),
        },
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: "data:image/png;base64,KEEP_OPENAI_IMG" } },
          ],
        },
        {
          role: "assistant",
          content: "done",
        },
      ],
    };

    expect(compactBodyFor413Retry(body)).toBe(true);
    expect(body.messages[0].content[1]).toEqual({ type: "text", text: "[omitted historical image]" });
    expect(body.messages[1].content.length).toBeLessThan(3000);
    expect(body.messages[2].content[0].image_url.url).toBe("data:image/png;base64,KEEP_OPENAI_IMG");
    expect(body.messages[3].content).toBe("done");
  });

  it("compactBodyFor413Retry strips historical inlineData in Gemini format and drops middle turns only on the aggressive pass", () => {
    const geminiBody = {
      contents: [
        { role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: "OLD_GEMINI_IMG" } }] },
        { role: "model", parts: [{ text: "ok" }] },
        { role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: "KEEP_GEMINI_IMG" } }] },
        { role: "model", parts: [{ text: "latest" }] },
      ],
    };

    expect(compactBodyFor413Retry(geminiBody)).toBe(true);
    expect(geminiBody.contents[0].parts[0]).toEqual({ text: "[omitted historical image/jpeg]" });
    expect(geminiBody.contents[2].parts[0].inlineData.data).toBe("KEEP_GEMINI_IMG");

    const plainBody = {
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "m1" },
        { role: "assistant", content: "m2" },
        { role: "user", content: "m3" },
        { role: "assistant", content: "m4" },
        { role: "user", content: "m5" },
      ],
    };

    expect(compactBodyFor413Retry(plainBody)).toBe(false);
    expect(compactBodyFor413Retry(plainBody, { aggressive: true })).toBe(true);
    expect(plainBody.messages.length).toBeLessThan(6);
    expect(plainBody.messages[0].content).toBe("sys");
    expect(plainBody.messages.at(-1).content).toBe("m5");
  });

  it("dropHistoryMiddle never leaves a tool result without its tool call", () => {
    const toolCallTurn = {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "a", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "b", arguments: "{}" } },
        { id: "c3", type: "function", function: { name: "c", arguments: "{}" } },
      ],
    };
    const items = [
      { role: "system", content: "sys" },
      { role: "user", content: "m1" },
      toolCallTurn,
      { role: "tool", tool_call_id: "c1", content: "r1" },
      { role: "tool", tool_call_id: "c2", content: "r2" },
      { role: "tool", tool_call_id: "c3", content: "r3" },
    ];

    expect(dropHistoryMiddle(items, 3)).toBe(true);
    expect(items[0].content).toBe("sys");
    expect(items.map((m) => m.role)).toEqual(["system", "assistant", "tool", "tool", "tool"]);
    items.forEach((message, index) => {
      if (message.role !== "tool") return;
      const previous = items[index - 1];
      const hasCall = previous?.role === "assistant" && Array.isArray(previous.tool_calls);
      const followsResult = previous?.role === "tool";
      expect(hasCall || followsResult).toBe(true);
    });
  });
});
