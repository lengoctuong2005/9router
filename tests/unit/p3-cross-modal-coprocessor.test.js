import { describe, expect, it, vi } from "vitest";
import {
  detectUnsupportedMediaBlocks,
  runCrossModalCoprocessor,
} from "../../open-sse/services/capacityAdapter.js";

const BASE_SETTINGS = {
  capacityAdapter: {
    vision: { enabled: true, models: ["openai/gpt-4o-mini"] },
    pdf: { enabled: true, models: ["anthropic/claude-3-5-haiku"] },
    audioInput: { enabled: true, models: ["google/gemini-2.5-flash"] },
  },
};

describe("P3-3 Cross-Modal Virtual Co-Processor in capacityAdapter", () => {
  it("detects and converts OpenAI image_url, Claude document, Gemini inlineData audio, and Responses input_image", async () => {
    const invokeCoprocessor = vi.fn(async ({ cap, coprocessorModel }) => {
      return `Extracted ${cap} via ${coprocessorModel}`;
    });

    const openaiBody = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this image" },
            { type: "image_url", image_url: { url: "https://example.com/chart.png" } },
          ],
        },
      ],
    };
    const rOpenai = await runCrossModalCoprocessor(openaiBody, {
      format: "openai",
      targetCaps: { vision: false },
      settings: BASE_SETTINGS,
      invokeCoprocessor,
    });
    expect(rOpenai.processed).toBe(true);
    expect(rOpenai.convertedCount).toBe(1);
    expect(rOpenai.handledCaps).toEqual(["vision"]);
    expect(openaiBody.messages[0].content[1]).toEqual({
      type: "text",
      text: "Extracted vision via openai/gpt-4o-mini",
    });

    const claudeBody = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              title: "spec.pdf",
              source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQ=" },
            },
          ],
        },
      ],
    };
    const rClaude = await runCrossModalCoprocessor(claudeBody, {
      format: "claude",
      targetCaps: { pdf: false },
      settings: BASE_SETTINGS,
      invokeCoprocessor,
    });
    expect(rClaude.processed).toBe(true);
    expect(rClaude.handledCaps).toEqual(["pdf"]);
    expect(claudeBody.messages[0].content[0]).toEqual({
      type: "text",
      text: "Extracted pdf via anthropic/claude-3-5-haiku",
    });

    const geminiBody = {
      contents: [
        {
          role: "user",
          parts: [
            { text: "Transcribe:" },
            { inlineData: { mimeType: "audio/mp3", data: "SUQz" } },
          ],
        },
      ],
    };
    const rGemini = await runCrossModalCoprocessor(geminiBody, {
      format: "gemini",
      targetCaps: { audioInput: false },
      settings: BASE_SETTINGS,
      invokeCoprocessor,
    });
    expect(rGemini.processed).toBe(true);
    expect(rGemini.handledCaps).toEqual(["audioInput"]);
    expect(geminiBody.contents[0].parts[1]).toEqual({
      text: "Extracted audioInput via google/gemini-2.5-flash",
    });

    const responsesBody = {
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Check screenshot" },
            { type: "input_image", image_url: "https://example.com/screen.png" },
          ],
        },
      ],
    };
    const rResponses = await runCrossModalCoprocessor(responsesBody, {
      format: "openai-responses",
      targetCaps: { vision: false },
      settings: BASE_SETTINGS,
      invokeCoprocessor,
    });
    expect(rResponses.processed).toBe(true);
    expect(responsesBody.input[0].content[1]).toEqual({
      type: "input_text",
      text: "Extracted vision via openai/gpt-4o-mini",
    });
    expect(invokeCoprocessor).toHaveBeenCalledTimes(4);
  });

  it("redacts secrets in extracted text and fallback URL descriptors", async () => {
    const bodyWithSecretReply = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://cdn.example.com/a.png?token=sk-1234567890" } }],
        },
      ],
    };

    const detected = detectUnsupportedMediaBlocks(bodyWithSecretReply, "openai", { vision: false });
    expect(detected).toHaveLength(1);
    expect(detected[0].summaryHint).not.toContain("sk-1234567890");
    expect(detected[0].summaryHint).toContain("[REDACTED]");

    await runCrossModalCoprocessor(bodyWithSecretReply, {
      format: "openai",
      targetCaps: { vision: false },
      settings: BASE_SETTINGS,
      invokeCoprocessor: async () => "Found Bearer secret-token-999 and sk-live-abcdef12345",
    });
    const replaced = bodyWithSecretReply.messages[0].content[0].text;
    expect(replaced).not.toContain("secret-token-999");
    expect(replaced).not.toContain("sk-live-abcdef12345");
    expect(replaced).toContain("[REDACTED]");
  });

  it("falls back to deterministic synthetic descriptor when invokeCoprocessor throws or is omitted", async () => {
    const bodyThrow = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://example.com/img.png?token=sk-1234567890" } }],
        },
      ],
    };

    const resThrow = await runCrossModalCoprocessor(bodyThrow, {
      format: "openai",
      targetCaps: { vision: false },
      settings: BASE_SETTINGS,
      invokeCoprocessor: async () => {
        throw new Error("upstream timeout");
      },
    });
    expect(resThrow.processed).toBe(true);
    expect(resThrow.convertedCount).toBe(1);
    expect(resThrow.syntheticBlocks[0].fallback).toBe(true);
    expect(bodyThrow.messages[0].content[0].text).toContain("[VIRTUAL_COPROCESSOR:vision]");
    expect(bodyThrow.messages[0].content[0].text).not.toContain("sk-1234567890");
    expect(bodyThrow.messages[0].content[0].text).toContain("[REDACTED]");

    const bodyOmitted = {
      messages: [
        {
          role: "user",
          content: [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }],
        },
      ],
    };
    const resOmitted = await runCrossModalCoprocessor(bodyOmitted, {
      format: "openai",
      targetCaps: { audioInput: false },
      settings: BASE_SETTINGS,
    });
    expect(resOmitted.processed).toBe(true);
    expect(resOmitted.syntheticBlocks[0].fallback).toBe(true);
    expect(bodyOmitted.messages[0].content[0].text).toContain("[VIRTUAL_COPROCESSOR:audioInput]");
  });

  it("is a no-op when targetCaps already supports modality or coprocessor is disabled", async () => {
    const invokeCoprocessor = vi.fn(async () => "should not run");
    const body = {
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://example.com/pic.png" } }],
        },
      ],
    };

    const resSupported = await runCrossModalCoprocessor(body, {
      format: "openai",
      targetCaps: { vision: true },
      settings: BASE_SETTINGS,
      invokeCoprocessor,
    });
    expect(resSupported).toEqual({
      processed: false,
      convertedCount: 0,
      handledCaps: [],
      fallbackStripped: 0,
    });
    expect(body.messages[0].content[0].type).toBe("image_url");

    const resDisabled = await runCrossModalCoprocessor(body, {
      format: "openai",
      targetCaps: { vision: false },
      settings: { ...BASE_SETTINGS, crossModalCoprocessor: { enabled: false } },
      invokeCoprocessor,
    });
    expect(resDisabled).toEqual({
      processed: false,
      convertedCount: 0,
      handledCaps: [],
      fallbackStripped: 0,
    });
    expect(invokeCoprocessor).not.toHaveBeenCalled();
  });

  it("wraps top-level Responses input[] media items in a message item and scans Antigravity request.contents", async () => {
    const respBody = {
      input: [{ type: "input_image", image_url: "https://example.com/top.png" }],
    };
    const r1 = await runCrossModalCoprocessor(respBody, {
      format: "openai-responses",
      targetCaps: { vision: false },
      settings: BASE_SETTINGS,
    });
    expect(r1.convertedCount).toBe(1);
    expect(respBody.input[0]).toMatchObject({
      type: "message",
      role: "user",
      content: [{ type: "input_text" }],
    });

    const agyBody = {
      request: {
        contents: [
          {
            role: "user",
            parts: [{ inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQK" } }],
          },
        ],
      },
    };
    const r2 = await runCrossModalCoprocessor(agyBody, {
      format: "antigravity",
      targetCaps: { pdf: false },
      settings: BASE_SETTINGS,
    });
    expect(r2.convertedCount).toBe(1);
    expect(agyBody.request.contents[0].parts[0].text).toContain("[VIRTUAL_COPROCESSOR:pdf]");
  });
});
