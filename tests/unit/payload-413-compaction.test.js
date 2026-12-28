import { describe, it, expect } from "vitest";
import { compactAntigravityBodyToLimit } from "../../open-sse/executors/base.js";
import { compactBodyFor413Retry } from "../../open-sse/handlers/chatCore.js";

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
    expect(body.request.contents[0].parts[1]).toEqual({ text: "[omitted historical media]" });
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
            { type: "image_url", image_url: { url: "data:image/png;base64,OLD_OPENAI_IMG" } },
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

  it("compactBodyFor413Retry strips historical inlineData in Gemini format and drops middle turns when nothing else shrinks", () => {
    const geminiBody = {
      contents: [
        { role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: "OLD_GEMINI_IMG" } }] },
        { role: "model", parts: [{ text: "ok" }] },
        { role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: "KEEP_GEMINI_IMG" } }] },
        { role: "model", parts: [{ text: "latest" }] },
      ],
    };

    expect(compactBodyFor413Retry(geminiBody)).toBe(true);
    expect(geminiBody.contents[0].parts[0]).toEqual({ text: "[omitted historical media]" });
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

    expect(compactBodyFor413Retry(plainBody)).toBe(true);
    expect(plainBody.messages).toHaveLength(4);
    expect(plainBody.messages[0].content).toBe("sys");
    expect(plainBody.messages[3].content).toBe("m5");
  });
});
