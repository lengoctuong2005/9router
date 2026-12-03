import { describe, expect, it } from "vitest";
import { createRequire } from "module";
import { normalizeClaudeCodePayload } from "../../open-sse/services/claudeAntigravityWrapper.js";
import { claudeToOpenAIRequest } from "../../open-sse/translator/request/claude-to-openai.js";
import { antigravityToOpenAIRequest } from "../../open-sse/translator/request/antigravity-to-openai.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { isGemini4Model, getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

const require = createRequire(import.meta.url);
const mitmConfig = require("../../src/mitm/config.js");

describe("Claude Code 1:1 Antigravity wrapper and MITM orchestrator parity", () => {
  it("prunes unreferenced defer_loading MCP tools while keeping referenced and core tools", () => {
    const tools = [
      { name: "Bash", description: "Run shell", input_schema: { type: "object", properties: { command: { type: "string" } } } },
      { name: "ToolSearch", description: "Search deferred tools", input_schema: { type: "object", properties: { query: { type: "string" } } } },
      { type: "web_search_20250305", name: "web_search" },
      ...Array.from({ length: 50 }, (_, idx) => ({
        name: `mcp__plugin_${idx}`,
        description: `Deferred tool ${idx}`,
        defer_loading: true,
        input_schema: { type: "object", properties: { q: { type: "string" } } },
      })),
    ];

    const body = {
      model: "claude-sonnet-5-5",
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
      tools,
      messages: [
        { role: "user", content: "Search docs" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Need ToolSearch first" },
            { type: "tool_use", id: "toolu_1", name: "ToolSearch", input: { query: "plugin_7" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [
                { type: "text", text: "Found tool" },
                { type: "tool_reference", tool_name: "mcp__plugin_7" },
              ],
            },
          ],
        },
      ],
    };

    normalizeClaudeCodePayload(body, { "anthropic-version": "2023-06-01" });
    const names = body.tools.map((t) => t.name);
    expect(names).toEqual(["Bash", "ToolSearch", "mcp__plugin_7"]);
    expect(body.tools.every((t) => !("defer_loading" in t))).toBe(true);

    const openaiReq = claudeToOpenAIRequest("gemini-4-hydrogen-high", body, true, {});
    expect(openaiReq.reasoning_effort).toBe("xhigh");
    const assistantMsg = openaiReq.messages.find((m) => m.role === "assistant");
    expect(assistantMsg.reasoning_content).toBe("Need ToolSearch first");
    const toolMsg = openaiReq.messages.find((m) => m.role === "tool");
    expect(toolMsg.content).toContain("[Tool available: mcp__plugin_7]");
  });

  it("coerces string integer bounds like maxItems '12' in antigravityToOpenAIRequest", () => {
    const converted = antigravityToOpenAIRequest("gpt-6.1-terra", {
      request: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        tools: [{
          functionDeclarations: [{
            name: "update_steps",
            description: "Checklist",
            parameters: {
              type: "OBJECT",
              properties: {
                steps: {
                  type: "ARRAY",
                  maxItems: "12",
                  minItems: "1",
                  items: { type: "OBJECT", properties: { title: { type: "STRING", maxLength: "80" } } },
                },
              },
            },
          }],
        }],
      },
    }, true);

    const stepsSchema = converted.tools[0].function.parameters.properties.steps;
    expect(stepsSchema.maxItems).toBe(12);
    expect(stepsSchema.minItems).toBe(1);
    expect(stepsSchema.items.properties.title.maxLength).toBe(80);
  });

  it("drops temperature, topP, and topK for Gemini 4 and Orchestrator models in AntigravityExecutor", () => {
    const executor = new AntigravityExecutor("agy");
    for (const targetModel of ["gemini-4-hydrogen-high", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]) {
      expect(isGemini4Model(targetModel)).toBe(true);
      expect(getCapabilitiesForModel("agy", targetModel).reasoning).toBe(true);
      const out = executor.transformRequest(targetModel, {
        model: targetModel,
        request: {
          contents: [{ role: "user", parts: [{ text: "ping" }] }],
          generationConfig: { temperature: 0.7, maxOutputTokens: 4096 },
        },
      }, true, { accessToken: "tok", projectId: "proj-1" });
      expect(out.request.generationConfig.temperature).toBeUndefined();
      expect(out.request.generationConfig.topP).toBeUndefined();
      expect(out.request.generationConfig.topK).toBeUndefined();
    }
  });

  it("maps all 4 Antigravity orchestrator models distinctly in MITM config", () => {
    const patterns = mitmConfig.MODEL_PATTERNS.antigravity;
    const matchAlias = (raw) => mitmConfig.MODEL_SYNONYMS.antigravity[raw]
      || patterns.find((p) => p.match.test(raw))?.alias;

    expect(matchAlias("gemini-pro-orchestrator")).toBe("gemini-pro-orchestrator");
    expect(matchAlias("gemini-pro-orchestrator-argon")).toBe("gemini-pro-orchestrator-argon");
    expect(matchAlias("gemini-pro-orchestrator-g1-pro")).toBe("gemini-pro-orchestrator-g1-pro");
    expect(matchAlias("gemini-pro-orchestrator-neon")).toBe("gemini-pro-orchestrator-neon");
    expect(matchAlias("claude-opus-5-5-max")).toBe("claude-opus-5-5-max");
    expect(matchAlias("claude-sonnet-5-5-max")).toBe("claude-sonnet-5-5-max");
  });

  it("strips historical base64 image/document/image_url blocks over 780KB while keeping last 6 messages", () => {
    const bigB64 = "A".repeat(420000);
    const smallB64 = "B".repeat(2000);
    const body = {
      model: "claude-sonnet-4-5",
      messages: [
        { role: "user", content: [{ type: "text", text: "turn 0" }] },
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: bigB64 } },
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,${smallB64}` } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_hist",
              content: [
                { type: "document", source: { type: "base64", media_type: "application/pdf", data: bigB64 } },
                { type: "text", text: "doc caption" },
              ],
            },
          ],
        },
        { role: "assistant", content: "ok 1" },
        { role: "user", content: "msg -5" },
        { role: "assistant", content: "ok 2" },
        { role: "user", content: "msg -3" },
        { role: "assistant", content: "ok 3" },
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/webp", data: smallB64 } },
          ],
        },
      ],
    };

    normalizeClaudeCodePayload(body, { "anthropic-version": "2023-06-01" });

    expect(body.messages[1].content[0]).toEqual({
      type: "text",
      text: `[omitted historical image: image/png, ~${Math.max(1, Math.round(bigB64.length / 1024))}KB]`,
    });
    expect(body.messages[1].content[1]).toEqual({
      type: "text",
      text: "[omitted historical image_url]",
    });
    expect(body.messages[2].content[0].content[0]).toEqual({
      type: "text",
      text: `[omitted historical document: application/pdf, ~${Math.max(1, Math.round(bigB64.length / 1024))}KB]`,
    });
    expect(body.messages[2].content[0].content[1]).toEqual({ type: "text", text: "doc caption" });
    expect(body.messages[8].content[0].type).toBe("image");
    expect(body.messages[8].content[0].source.data).toBe(smallB64);
  });

  it("runs second pass over 3.5MB to strip media and truncate tool_result up to last 2 messages", () => {
    const hugeB64 = "C".repeat(1900000);
    const tailB64 = "D".repeat(4096);
    const longToolText = "x".repeat(5000);
    const body = {
      model: "claude-sonnet-4-5",
      messages: [
        {
          role: "user",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: hugeB64 } }],
        },
        { role: "assistant", content: "ack" },
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: hugeB64 } },
            { type: "tool_result", tool_use_id: "toolu_tail", content: longToolText },
          ],
        },
        { role: "assistant", content: "ack 2" },
        {
          role: "user",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: tailB64 } }],
        },
      ],
    };

    normalizeClaudeCodePayload(body, { "anthropic-version": "2023-06-01" });

    expect(body.messages[0].content[0].type).toBe("text");
    expect(body.messages[0].content[0].text).toContain("[omitted historical image: image/png");
    expect(body.messages[2].content[0].type).toBe("text");
    expect(body.messages[2].content[0].text).toContain("[omitted historical image: image/jpeg");
    expect(body.messages[2].content[1].content).toContain("...[truncated 2500 chars from historical tool output]...");
    expect(body.messages[4].content[0].type).toBe("image");
    expect(body.messages[4].content[0].source.data).toBe(tailB64);
  });
});
