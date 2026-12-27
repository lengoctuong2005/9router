import { describe, expect, it } from "vitest";

import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { GeminiCLIExecutor } from "../../open-sse/executors/gemini-cli.js";
import { VertexExecutor } from "../../open-sse/executors/vertex.js";
import { getCapabilitiesForModel, isGemini4Model } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { scoreModelTier, selectGearboxModels } from "../../open-sse/services/gearbox.js";
import {
  GEMINI4_QUOTA_WEIGHTS as WEEKLY_QUOTA_WEIGHTS,
  getGemini4QuotaWeight as getWeeklyQuotaWeight,
  parseWeeklyQuotaSummary,
} from "../../open-sse/services/usage/antigravity-weekly.js";
import {
  GEMINI4_BANNED_SAMPLING_KEYS,
  GEMINI4_QUOTA_WEIGHTS,
  cloneGemini4Containers,
  getGemini4QuotaWeight,
  getGemini4ThinkingBounds,
  sanitizeGemini4Request,
} from "../../open-sse/translator/concerns/gemini4Guard.js";
import { injectDynamicTailSystemPrompt } from "../../open-sse/rtk/systemInject.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { normalizeGeminiContents } from "../../open-sse/translator/formats/gemini.js";
import { openaiToGeminiRequest } from "../../open-sse/translator/request/openai-to-gemini.js";

describe("Gemini 4 capabilities and thinking levels", () => {
  it("recognizes gemini-4, gemini-pro-orchestrator, and gemini-decision-1 families", () => {
    expect(isGemini4Model("gemini-4-hydrogen")).toBe(true);
    expect(isGemini4Model("gemini-4-neon-xhigh")).toBe(true);
    expect(isGemini4Model("gemini-4-carbon")).toBe(true);
    expect(isGemini4Model("gemini-pro-orchestrator")).toBe(true);
    expect(isGemini4Model("gemini-pro-orchestrator-neon")).toBe(true);
    expect(isGemini4Model("gemini-decision-1")).toBe(true);
    expect(isGemini4Model("gemini-decision-1-fast")).toBe(true);
    expect(isGemini4Model("google/gemini-decision-1")).toBe(true);
    expect(isGemini4Model("gemini-decision-1(low)")).toBe(true);
    expect(isGemini4Model("gemini-3.8-flash")).toBe(false);
    expect(isGemini4Model("gemini-2.5-pro")).toBe(false);
    expect(isGemini4Model("")).toBe(false);
  });

  it("advertises valid Gemini 4 thinking levels without minimal for orchestrator and decision-1", () => {
    expect(getCapabilitiesForModel("antigravity", "gemini-decision-1").thinkingFormat).toBe("gemini-level");
    expect(getThinkingLevels("antigravity", "gemini-decision-1")).toEqual(["low"]);
    expect(getThinkingLevels("antigravity", "gemini-pro-orchestrator")).toEqual(["low", "medium", "high"]);
    expect(getThinkingLevels("antigravity", "gemini-pro-orchestrator-argon")).toEqual(["low", "medium", "high"]);
    expect(getThinkingLevels("antigravity", "gemini-pro-orchestrator-neon")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(getThinkingLevels("antigravity", "gemini-decision-1")).not.toContain("minimal");
    expect(getThinkingLevels("antigravity", "gemini-pro-orchestrator")).not.toContain("minimal");
  });
});

describe("gemini4Guard sanitizer and bounds", () => {
  it("exports banned sampling keys and thinking bounds", () => {
    expect(GEMINI4_BANNED_SAMPLING_KEYS).toEqual(["temperature", "topP", "top_p", "topK", "top_k"]);
    expect(getGemini4ThinkingBounds("gemini-4-carbon")).toEqual({
      allowed: ["low", "medium", "high"],
      maxLevel: "high",
      minLevel: "low",
    });
    expect(getGemini4ThinkingBounds("gemini-4-argon")).toEqual({
      allowed: ["low", "medium", "high"],
      maxLevel: "high",
      minLevel: "low",
    });
    expect(getGemini4ThinkingBounds("gemini-4-neon")).toEqual({
      allowed: ["low", "medium", "high", "xhigh"],
      maxLevel: "xhigh",
      minLevel: "low",
    });
    expect(getGemini4ThinkingBounds("gemini-4-hydrogen")).toEqual({
      allowed: ["low", "medium", "high", "xhigh"],
      maxLevel: "xhigh",
      minLevel: "low",
    });
    expect(getGemini4ThinkingBounds("gemini-decision-1")).toEqual({
      allowed: ["low"],
      maxLevel: "low",
      minLevel: "low",
    });
  });

  it("no-ops on non-Gemini-4 models and non-object bodies", () => {
    const body = {
      cachedContent: "cachedContents/123",
      temperature: 0.7,
      generationConfig: { topP: 0.9, thinkingConfig: { thinkingLevel: "minimal", thinkingBudget: 1024 } },
    };
    const res = sanitizeGemini4Request(body, "gemini-3.8-flash");
    expect(res.stripped).toEqual([]);
    expect(res.clamped).toEqual([]);
    expect(body.cachedContent).toBe("cachedContents/123");
    expect(body.temperature).toBe(0.7);
    expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe("minimal");
    expect(sanitizeGemini4Request(null, "gemini-4-neon")).toEqual({ body: null, stripped: [], clamped: [] });
  });

  it("strips banned keys across top-level, request, generationConfig, and thinkingConfig", () => {
    const body = {
      cachedContent: "cachedContents/top",
      cachedContents: ["cachedContents/list"],
      thinking_budget: 2048,
      thinkingBudget: 1024,
      temperature: 0.5,
      topP: 0.9,
      top_p: 0.8,
      topK: 40,
      top_k: 20,
      generationConfig: {
        cachedContent: "cachedContents/gc",
        temperature: 0.4,
        topP: 0.95,
        topK: 32,
        maxOutputTokens: 8192,
        thinkingConfig: {
          thinkingBudget: 4096,
          thinking_budget: 4096,
          thinkingLevel: "minimal",
        },
      },
      request: {
        cachedContent: "cachedContents/req",
        cachedContents: ["cachedContents/req-list"],
        temperature: 0.3,
        top_p: 0.7,
        top_k: 10,
        generationConfig: {
          temperature: 0.2,
          topP: 0.85,
          topK: 16,
          thinking_budget: 512,
          thinkingConfig: {
            thinkingBudget: 512,
            thinkingLevel: "none",
          },
        },
      },
    };

    const res = sanitizeGemini4Request(body, "gemini-4-neon");
    expect(res.stripped.length).toBeGreaterThanOrEqual(15);
    expect(body.cachedContent).toBeUndefined();
    expect(body.cachedContents).toBeUndefined();
    expect(body.thinking_budget).toBeUndefined();
    expect(body.thinkingBudget).toBeUndefined();
    expect(body.temperature).toBeUndefined();
    expect(body.topP).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.topK).toBeUndefined();
    expect(body.top_k).toBeUndefined();
    expect(body.generationConfig.maxOutputTokens).toBe(8192);
    expect(body.generationConfig.temperature).toBeUndefined();
    expect(body.generationConfig.topP).toBeUndefined();
    expect(body.generationConfig.topK).toBeUndefined();
    expect(body.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(body.generationConfig.thinkingConfig.thinking_budget).toBeUndefined();
    expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe("low");
    expect(body.request.cachedContent).toBeUndefined();
    expect(body.request.cachedContents).toBeUndefined();
    expect(body.request.generationConfig.temperature).toBeUndefined();
    expect(body.request.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(body.request.generationConfig.thinkingConfig.thinkingLevel).toBe("low");
    expect(res.clamped).toEqual([
      { field: "generationConfig.thinkingConfig.thinkingLevel", from: "minimal", to: "low" },
      { field: "request.generationConfig.thinkingConfig.thinkingLevel", from: "none", to: "low" },
    ]);
  });

  it("clamps Carbon and Argon xhigh/max to high, allows Neon/Hydrogen xhigh, and clamps decision-1 to low", () => {
    const carbonBody = {
      thinking_level: "xhigh",
      generationConfig: { thinkingConfig: { thinkingLevel: "max" } },
    };
    const carbonRes = sanitizeGemini4Request(carbonBody, "gemini-4-carbon");
    expect(carbonBody.thinking_level).toBe("high");
    expect(carbonBody.generationConfig.thinkingConfig.thinkingLevel).toBe("high");
    expect(carbonRes.clamped).toHaveLength(2);

    const argonBody = {
      request: { generationConfig: { thinkingConfig: { thinkingLevel: "xhigh" } } },
    };
    sanitizeGemini4Request(argonBody, "gemini-4-argon");
    expect(argonBody.request.generationConfig.thinkingConfig.thinkingLevel).toBe("high");

    const neonBody = {
      generationConfig: { thinkingConfig: { thinkingLevel: "xhigh" } },
    };
    const neonRes = sanitizeGemini4Request(neonBody, "gemini-4-neon");
    expect(neonBody.generationConfig.thinkingConfig.thinkingLevel).toBe("xhigh");
    expect(neonRes.clamped).toEqual([]);

    const decisionBody = {
      thinkingLevel: "high",
      generationConfig: { thinkingConfig: { thinkingLevel: "medium" } },
      request: { generationConfig: { thinkingConfig: { thinking_level: "xhigh" } } },
    };
    const decisionRes = sanitizeGemini4Request(decisionBody, "gemini-decision-1");
    expect(decisionBody.thinkingLevel).toBe("low");
    expect(decisionBody.generationConfig.thinkingConfig.thinkingLevel).toBe("low");
    expect(decisionBody.request.generationConfig.thinkingConfig.thinking_level).toBe("low");
    expect(decisionRes.clamped).toHaveLength(3);
  });

  it("strips snake_case cached_content and generation_config/thinking_config keys and normalizes or deletes invalid thinking levels", () => {
    const body = {
      cached_content: "cachedContents/snake-top",
      cached_contents: ["cachedContents/snake-arr"],
      thinking_level: "  xhigh  ",
      generation_config: {
        cached_content: "cachedContents/snake-gc",
        temperature: 0.7,
        top_p: 0.9,
        top_k: 32,
        thinking_config: {
          thinking_budget: 2048,
          thinking_level: "HIGH",
        },
      },
      thinking_config: {
        thinkingBudget: 512,
        thinkingLevel: "   ",
      },
      request: {
        cached_contents: ["cachedContents/snake-req"],
        generation_config: {
          temperature: 0.2,
          thinking_config: {
            thinking_budget: 1024,
            thinking_level: 123,
          },
        },
        thinking_config: {
          thinking_level: " xhigh ",
        },
      },
    };

    const res = sanitizeGemini4Request(body, "gemini-4-carbon");
    expect(body.cached_content).toBeUndefined();
    expect(body.cached_contents).toBeUndefined();
    expect(body.thinking_level).toBe("high");
    expect(body.generation_config.cached_content).toBeUndefined();
    expect(body.generation_config.temperature).toBeUndefined();
    expect(body.generation_config.top_p).toBeUndefined();
    expect(body.generation_config.top_k).toBeUndefined();
    expect(body.generation_config.thinking_config.thinking_budget).toBeUndefined();
    expect(body.generation_config.thinking_config.thinking_level).toBe("high");
    expect(body.thinking_config.thinkingBudget).toBeUndefined();
    expect("thinkingLevel" in body.thinking_config).toBe(false);
    expect(body.request.cached_contents).toBeUndefined();
    expect(body.request.generation_config.temperature).toBeUndefined();
    expect(body.request.generation_config.thinking_config.thinking_budget).toBeUndefined();
    expect("thinking_level" in body.request.generation_config.thinking_config).toBe(false);
    expect(body.request.thinking_config.thinking_level).toBe("high");
    expect(res.stripped).toContain("cached_content");
    expect(res.stripped).toContain("thinking_config.thinkingLevel");
    expect(res.stripped).toContain("request.generation_config.thinking_config.thinking_level");
    expect(res.clamped).toEqual(
      expect.arrayContaining([
        { field: "thinking_level", from: "  xhigh  ", to: "high" },
        { field: "generation_config.thinking_config.thinking_level", from: "HIGH", to: "high" },
        { field: "request.thinking_config.thinking_level", from: " xhigh ", to: "high" },
      ])
    );
  });

  it("clones camelCase and snake_case containers without mutating caller inputs in executors", () => {
    const baseInput = {
      model: "gemini-4-carbon",
      cached_content: "cachedContents/orig",
      generation_config: {
        temperature: 0.6,
        thinking_config: { thinking_budget: 1024, thinking_level: "xhigh" },
      },
      generationConfig: {
        temperature: 0.5,
        thinkingConfig: { thinkingBudget: 512, thinkingLevel: "xhigh" },
      },
      request: {
        cached_content: "cachedContents/req",
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        generation_config: {
          temperature: 0.4,
          thinking_config: { thinking_budget: 256, thinking_level: "xhigh" },
        },
        generationConfig: {
          temperature: 0.3,
          thinkingConfig: { thinkingBudget: 128, thinkingLevel: "xhigh" },
        },
      },
    };
    const snapshot = structuredClone(baseInput);

    const cloned = cloneGemini4Containers(baseInput);
    sanitizeGemini4Request(cloned, "gemini-4-carbon");
    expect(baseInput).toEqual(snapshot);

    const agyOut = new AntigravityExecutor().transformRequest("gemini-4-carbon", baseInput, true, {
      projectId: "proj-clone",
      connectionId: "conn-clone",
    });
    expect(agyOut.cached_content).toBeUndefined();
    expect(agyOut.request.generation_config.temperature).toBeUndefined();
    expect(agyOut.request.generation_config.thinking_config.thinking_level).toBe("high");
    expect(baseInput).toEqual(snapshot);

    const cliOut = new GeminiCLIExecutor().transformRequest("gemini-4-carbon", baseInput, true, {
      projectId: "proj-cli",
    });
    expect(cliOut.cached_content).toBeUndefined();
    expect(cliOut.request.generationConfig.thinkingConfig.thinkingLevel).toBe("high");
    expect(baseInput).toEqual(snapshot);

    const vertexOut = new VertexExecutor("vertex").transformRequest("gemini-4-carbon", baseInput);
    expect(vertexOut.cached_content).toBeUndefined();
    expect(vertexOut.generation_config.thinking_config.thinking_level).toBe("high");
    expect(baseInput).toEqual(snapshot);
  });

  it("injects Gemini tail prompt into trailing user turn before functionResponse without mutating caller arrays", () => {
    const fnResp = { functionResponse: { id: "call-1", name: "lookup", response: { ok: true } } };
    const originalParts = [{ text: "context" }, fnResp];
    const originalContents = [
      { role: "user", parts: [{ text: "start" }] },
      { role: "model", parts: [{ functionCall: { id: "call-1", name: "lookup", args: {} } }] },
      { role: "user", parts: originalParts },
    ];
    const originalRequest = { contents: originalContents };
    const body = { request: originalRequest };

    injectDynamicTailSystemPrompt(body, FORMATS.ANTIGRAVITY, "STEERING_DIRECTIVE");

    expect(body.request).not.toBe(originalRequest);
    expect(body.request.contents).not.toBe(originalContents);
    expect(originalContents[2].parts).toEqual([{ text: "context" }, fnResp]);
    expect(body.request.contents).toHaveLength(3);
    expect(body.request.contents[2].role).toBe("user");
    expect(body.request.contents[2].parts).toEqual([
      { text: "context" },
      { text: "STEERING_DIRECTIVE" },
      fnResp,
    ]);
  });
});

describe("Translator, concern, and executor Gemini 4 hardening", () => {
  it("concatenates multiple system and developer messages into systemInstruction parts", () => {
    const req = openaiToGeminiRequest("gemini-4-neon", {
      temperature: 0.8,
      top_p: 0.9,
      top_k: 40,
      cachedContent: "cachedContents/explicit",
      cachedContents: ["cachedContents/a"],
      messages: [
        { role: "system", content: "System rule one." },
        { role: "developer", content: "Developer rule two." },
        { role: "system", content: "System rule three." },
        { role: "user", content: "Hello" },
      ],
    }, true);

    expect(req.systemInstruction).toEqual({
      role: "user",
      parts: [
        { text: "System rule one." },
        { text: "Developer rule two." },
        { text: "System rule three." },
      ],
    });
    expect(req.generationConfig.temperature).toBeUndefined();
    expect(req.generationConfig.topP).toBeUndefined();
    expect(req.generationConfig.topK).toBeUndefined();
    expect(req.cachedContent).toBeUndefined();
    expect(req.cachedContents).toBeUndefined();
  });

  it("reorders functionResponse last when adjacent user turns merge for Gemini 4", () => {
    const contents = [
      { role: "user", parts: [{ text: "run tool" }] },
      { role: "model", parts: [{ functionCall: { id: "c1", name: "lookup", args: {} } }] },
      {
        role: "user",
        parts: [{ functionResponse: { id: "c1", name: "lookup", response: { result: "ok" } } }],
      },
      {
        role: "user",
        parts: [{ text: "Now summarize." }],
      },
    ];

    const g4 = normalizeGeminiContents(contents, "gemini-4-neon");
    expect(g4[2].parts).toEqual([
      { text: "Now summarize." },
      { functionResponse: { id: "c1", name: "lookup", response: { result: "ok" } } },
    ]);

    const g3 = normalizeGeminiContents(contents, "gemini-3.8-flash");
    expect(g3[2].parts[0].functionResponse).toBeDefined();
    expect(g3[2].parts[1].text).toBe("Now summarize.");
  });

  it("strips bare top-level thinking_budget without enable_thinking in applyThinking for Gemini 4", () => {
    const body = {
      thinking_budget: 4096,
      cachedContent: "cachedContents/x",
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    };
    applyThinking("gemini", "gemini-4-carbon", body, "vertex");
    expect(body.thinking_budget).toBeUndefined();
    expect(body.cachedContent).toBeUndefined();
  });

  it("strips banned Gemini 4 params in paramSupport", () => {
    const body = {
      cachedContent: "cachedContents/1",
      cachedContents: ["cachedContents/2"],
      thinking_budget: 1024,
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
      max_tokens: 1024,
    };
    stripUnsupportedParams("vertex", "gemini-4-hydrogen", body);
    expect(body).toEqual({ max_tokens: 1024 });
  });

  it("sanitizes translated and passthrough paths in AntigravityExecutor", () => {
    const executor = new AntigravityExecutor();
    const out = executor.transformRequest(
      "gemini-4-carbon",
      {
        model: "gemini-4-carbon",
        cachedContent: "cachedContents/top",
        cachedContents: ["cachedContents/top-arr"],
        temperature: 0.9,
        top_p: 0.8,
        thinking_level: "xhigh",
        request: {
          cachedContent: "cachedContents/req",
          contents: [
            { role: "user", parts: [{ text: "start" }] },
            { role: "model", parts: [{ functionCall: { id: "t1", name: "read", args: {} } }] },
            {
              role: "user",
              parts: [
                { functionResponse: { id: "t1", name: "read", response: { result: "data" } } },
                { text: "extra context" },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.6,
            topP: 0.95,
            topK: 40,
            thinkingConfig: {
              thinkingBudget: 2048,
              thinkingLevel: "xhigh",
            },
          },
        },
      },
      true,
      { projectId: "proj-1", connectionId: "conn-1" }
    );

    expect(out.cachedContent).toBeUndefined();
    expect(out.cachedContents).toBeUndefined();
    expect(out.temperature).toBeUndefined();
    expect(out.top_p).toBeUndefined();
    expect(out.thinking_level).toBe("high");
    expect(out.request.cachedContent).toBeUndefined();
    expect(out.request.generationConfig.temperature).toBeUndefined();
    expect(out.request.generationConfig.topP).toBeUndefined();
    expect(out.request.generationConfig.topK).toBeUndefined();
    expect(out.request.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(out.request.generationConfig.thinkingConfig.thinkingLevel).toBe("high");
    const lastTurnParts = out.request.contents.at(-1).parts;
    expect(lastTurnParts.some((p) => Boolean(p.functionResponse))).toBe(true);
  });

  it("sanitizes requests in GeminiCLIExecutor and VertexExecutor transformRequest", () => {
    const cli = new GeminiCLIExecutor();
    const cliOut = cli.transformRequest(
      "gemini-4-carbon",
      {
        cachedContent: "cachedContents/cli",
        generationConfig: {
          temperature: 0.7,
          topP: 0.9,
          thinkingConfig: { thinkingBudget: 1000, thinkingLevel: "xhigh" },
        },
      },
      true,
      { projectId: "p-cli" }
    );
    expect(cliOut.request.cachedContent).toBeUndefined();
    expect(cliOut.request.generationConfig.temperature).toBeUndefined();
    expect(cliOut.request.generationConfig.topP).toBeUndefined();
    expect(cliOut.request.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(cliOut.request.generationConfig.thinkingConfig.thinkingLevel).toBe("high");

    const vertex = new VertexExecutor("vertex");
    const vertexOut = vertex.transformRequest("gemini-decision-1", {
      cachedContents: ["cachedContents/v"],
      generationConfig: {
        topK: 20,
        thinkingConfig: { thinkingLevel: "high", thinkingBudget: 500 },
      },
    });
    expect(vertexOut.cachedContents).toBeUndefined();
    expect(vertexOut.generationConfig.topK).toBeUndefined();
    expect(vertexOut.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(vertexOut.generationConfig.thinkingConfig.thinkingLevel).toBe("low");
  });
});

describe("Gemini 4 pricing, quota weights, and Gearbox classification", () => {
  it("resolves Gemini 4, Claude Fable, and GPT-6 pricing patterns accurately", () => {
    expect(getPricingForModel("antigravity", "gemini-4-neon-high")).toEqual({
      input: 3.0,
      output: 15.0,
      cached: 0.15,
      reasoning: 15.0,
      cache_creation: 3.0,
    });
    expect(getPricingForModel("antigravity", "gemini-4-carbon-high")).toEqual({
      input: 4.0,
      output: 20.0,
      cached: 0.2,
      reasoning: 20.0,
      cache_creation: 4.0,
    });
    expect(getPricingForModel("antigravity", "gemini-decision-1")).toEqual({
      input: 0.15,
      output: 0.6,
      cached: 0.015,
      reasoning: 0.6,
      cache_creation: 0.15,
    });
    expect(getPricingForModel("antigravity", "gemini-4-argon")).toEqual({
      input: 2.0,
      output: 10.0,
      cached: 0.1,
      reasoning: 10.0,
      cache_creation: 2.0,
    });
    expect(getPricingForModel("claude", "claude-fable-6-preview")).toEqual({
      input: 10.0,
      output: 50.0,
      cached: 1.0,
      reasoning: 50.0,
      cache_creation: 12.5,
    });
    expect(getPricingForModel("openai", "gpt-6.1-pro")).toEqual({
      input: 3.0,
      output: 15.0,
      cached: 0.3,
      reasoning: 15.0,
      cache_creation: 3.0,
    });
    expect(getPricingForModel("openai", "gpt-6-pro")).toEqual({
      input: 3.0,
      output: 15.0,
      cached: 0.3,
      reasoning: 15.0,
      cache_creation: 3.0,
    });
  });

  it("exports Gemini 4 quota weights and attaches metadata on weekly summary without breaking fields", () => {
    expect(WEEKLY_QUOTA_WEIGHTS).toEqual(GEMINI4_QUOTA_WEIGHTS);
    expect(getGemini4QuotaWeight("gemini-4-carbon-high")).toBe(2.7);
    expect(getGemini4QuotaWeight("gemini-4-neon")).toBe(2.0);
    expect(getGemini4QuotaWeight("gemini-pro-orchestrator")).toBe(2.0);
    expect(getGemini4QuotaWeight("gemini-pro-orchestrator-argon")).toBe(1.0);
    expect(getGemini4QuotaWeight("gemini-4-hydrogen")).toBe(1.0);
    expect(getGemini4QuotaWeight("gemini-4-argon")).toBe(1.0);
    expect(getGemini4QuotaWeight("gemini-decision-1")).toBe(0.5);
    expect(getWeeklyQuotaWeight("unknown-model")).toBe(1.0);

    expect(getPricingForModel("antigravity", "gemini-pro-orchestrator-neon")).toEqual({
      input: 3.0,
      output: 15.0,
      cached: 0.15,
      reasoning: 15.0,
      cache_creation: 3.0,
    });
    expect(getPricingForModel("antigravity", "gemini-pro-orchestrator-argon")).toEqual({
      input: 2.0,
      output: 10.0,
      cached: 0.1,
      reasoning: 10.0,
      cache_creation: 2.0,
    });
    expect(getPricingForModel("antigravity", "gemini-pro-orchestrator-g1-pro")).toEqual({
      input: 2.0,
      output: 10.0,
      cached: 0.1,
      reasoning: 10.0,
      cache_creation: 2.0,
    });
    expect(getPricingForModel("antigravity", "gemini-pro-orchestrator")).toEqual({
      input: 4.0,
      output: 20.0,
      cached: 0.2,
      reasoning: 20.0,
      cache_creation: 4.0,
    });

    const parsed = parseWeeklyQuotaSummary({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            {
              bucketId: "gemini-weekly-bucket",
              displayName: "Weekly Limit",
              remainingFraction: 0.75,
              resetTime: "2026-09-15T00:00:00Z",
            },
          ],
        },
      ],
    });
    expect(parsed.gemini_weekly).toMatchObject({
      used: 250,
      total: 1000,
      remainingPercentage: 75,
      displayName: "Gemini (Weekly)",
      unlimited: false,
      quotaWeights: GEMINI4_QUOTA_WEIGHTS,
    });
    expect(parseWeeklyQuotaSummary(null)).toEqual({});
  });

  it("classifies Gemini 4 models accurately in Gearbox tiers and selection", () => {
    expect(scoreModelTier("ag/gemini-decision-1")).toBe(0);
    expect(scoreModelTier("ag/gemini-4-hydrogen-xhigh")).toBe(1);
    expect(scoreModelTier("ag/gemini-4-hydrogen-medium")).toBe(1);
    expect(scoreModelTier("ag/gemini-4-argon-high")).toBe(2);
    expect(scoreModelTier("ag/gemini-4-neon-high")).toBe(3);
    expect(scoreModelTier("ag/gemini-4-carbon-high")).toBe(4);

    const crew = [
      "ag/gemini-4-carbon",
      "ag/gemini-4-neon",
      "ag/gemini-4-hydrogen",
      "ag/gemini-decision-1",
    ];
    expect(selectGearboxModels({ models: crew, level: "L0" })[0]).toBe("ag/gemini-decision-1");
    expect(selectGearboxModels({ models: crew, level: "L1" })[0]).toBe("ag/gemini-4-hydrogen");
    expect(selectGearboxModels({ models: crew, level: "L2" })[0]).toBe("ag/gemini-4-neon");
    expect(selectGearboxModels({ models: crew, level: "L3" })[0]).toBe("ag/gemini-4-neon");
    expect(selectGearboxModels({ models: crew, level: "L4" })[0]).toBe("ag/gemini-4-carbon");
  });
});
