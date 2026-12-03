import { describe, expect, it, vi } from "vitest";
import {
  clampToolCallId,
  ensureToolCallIds,
} from "../../open-sse/translator/concerns/toolCall.js";
import { sanitizeOpenAIToolSchema } from "../../open-sse/translator/formats/openai.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { createStitchingStream } from "../../open-sse/services/emptyFailover.js";
import { BaseExecutor } from "../../open-sse/executors/base.js";

const enc = new TextEncoder();
const stubVal = (tag) => `stub-${tag}`;

describe("Cross-family Tool-ID, Schema Sanitizer & Combo Isolation", () => {
  it("clamps over-40-char tool_call_id deterministically and remaps tool responses", () => {
    const longId = "call_very_long_antigravity_tool_identifier_exceeding_forty_chars_12345";
    expect(clampToolCallId(longId, 40).length).toBeLessThanOrEqual(40);
    expect(clampToolCallId(longId, 40)).toBe(clampToolCallId(longId, 40));

    const body = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: longId, type: "function", function: { name: "read_file", arguments: "{}" } },
          ],
        },
        {
          role: "tool",
          tool_call_id: longId,
          content: "ok",
        },
      ],
    };

    ensureToolCallIds(body, { maxIdLength: 40 });
    const clampedId = body.messages[0].tool_calls[0].id;
    expect(clampedId.length).toBeLessThanOrEqual(40);
    expect(clampedId).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(body.messages[1].tool_call_id).toBe(clampedId);
  });

  it("strips $schema/$id/$comment from OpenAI tool schemas during translation", () => {
    const cleaned = sanitizeOpenAIToolSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "urn:example:schema",
      $comment: "internal note",
      properties: {
        nested: {
          $comment: "drop me",
          properties: { value: { type: "string" } },
        },
      },
    });
    expect(cleaned.$schema).toBeUndefined();
    expect(cleaned.$id).toBeUndefined();
    expect(cleaned.$comment).toBeUndefined();
    expect(cleaned.type).toBe("object");
    expect(cleaned.properties.nested.$comment).toBeUndefined();
    expect(cleaned.properties.nested.type).toBe("object");

    const longId = "toolu_01ABCDefghIjKlMnOpQrStUvWxYz9876543210ExtraLongSuffix";
    const translated = translateRequest(
      FORMATS.CLAUDE,
      FORMATS.OPENAI,
      "gpt-4o",
      {
        model: "gpt-4o",
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: longId, name: "bash", input: { cmd: "ls" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: longId, content: "done" }],
          },
        ],
        tools: [
          {
            name: "bash",
            description: "run cmd",
            input_schema: {
              $schema: "https://json-schema.org/draft-07/schema#",
              properties: { cmd: { type: "string" } },
            },
          },
        ],
      },
      true
    );

    expect(translated.tools[0].function.parameters.$schema).toBeUndefined();
    expect(translated.messages[0].tool_calls[0].id.length).toBeLessThanOrEqual(40);
    expect(translated.messages[1].tool_call_id).toBe(translated.messages[0].tool_calls[0].id);

    const omittedParamsRes = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI,
      "gpt-4o",
      {
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "ping", description: "no params" } }],
      },
      false
    );
    expect(omittedParamsRes.tools[0].function).not.toHaveProperty("parameters");
  });

  it("uniquifies duplicate Claude tool_use ids in Antigravity Cloud Code translation", () => {
    const out = translateRequest(
      FORMATS.CLAUDE,
      FORMATS.ANTIGRAVITY,
      "claude-sonnet-4-5",
      {
        model: "claude-sonnet-4-5",
        messages: [
          { role: "user", content: "step 1" },
          { role: "assistant", content: [{ type: "tool_use", id: "dup_id", name: "bash", input: { a: 1 } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "dup_id", content: "1" }] },
          { role: "assistant", content: [{ type: "tool_use", id: "dup_id", name: "bash", input: { a: 2 } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "dup_id", content: "2" }] },
        ],
      },
      false,
      { projectId: "proj-test" }
    );

    const calls = [];
    const responses = [];
    for (const content of out.request.contents) {
      for (const part of content.parts) {
        if (part.functionCall) calls.push(part.functionCall.id);
        if (part.functionResponse) responses.push(part.functionResponse.id);
      }
    }
    expect(calls).toHaveLength(2);
    expect(new Set(calls).size).toBe(2);
    expect(responses).toEqual(calls);
  });

  it("clones request body per combo candidate so Candidate 1 mutations cannot leak", async () => {
    const seenModels = [];
    const body = {
      model: "combo-a",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };

    const res = await handleComboChat({
      body,
      models: ["prov1/m1", "prov2/m2"],
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      comboName: "combo-a",
      comboStrategy: "fallback",
      handleSingleModel: async (candidateBody, modelStr) => {
        seenModels.push({ modelStr, msgLen: candidateBody.messages.length });
        candidateBody.messages.push({ role: "assistant", content: "mutated-by-candidate-1" });
        if (modelStr === "prov1/m1") {
          return new Response(JSON.stringify({ error: { message: "upstream 503" } }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    expect(res.status).toBe(200);
    expect(seenModels).toEqual([
      { modelStr: "prov1/m1", msgLen: 1 },
      { modelStr: "prov2/m2", msgLen: 1 },
    ]);
    expect(body.messages).toHaveLength(1);
  });

  it("does not stitch text continuation after tool_calls stream drops mid-flight", async () => {
    let i = 0;
    const chunks = [
      'data: {"choices":[{"delta":{"content":"Checking... "}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"bash"}}]}}]}\n\n',
    ];
    const primary = new Response(
      new ReadableStream({
        pull(controller) {
          if (i >= chunks.length) {
            controller.error(new Error("socket reset during tool call"));
            return;
          }
          controller.enqueue(enc.encode(chunks[i++]));
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );

    const onMidStreamDrop = vi.fn();
    const stitched = createStitchingStream(primary, { onMidStreamDrop });
    const reader = stitched.body.getReader();

    let sawError = false;
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      sawError = true;
    }

    expect(sawError).toBe(true);
    expect(onMidStreamDrop).not.toHaveBeenCalled();
  });

  it("records upstreamTtfbMs from BaseExecutor.execute", async () => {
    const exec = new BaseExecutor("openai", { baseUrl: "https://api.example.com/v1/chat/completions" });
    exec.buildUrl = () => "https://api.example.com/v1/chat/completions";
    exec.buildHeaders = () => ({ "Content-Type": "application/json" });
    const res = await exec.execute({
      model: "gpt-4o",
      body: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: stubVal("key") },
      directFetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    expect(typeof res.upstreamTtfbMs).toBe("number");
    expect(res.upstreamTtfbMs).toBeGreaterThanOrEqual(0);
  });
});
