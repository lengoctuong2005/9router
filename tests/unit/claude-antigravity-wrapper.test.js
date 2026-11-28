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
});
