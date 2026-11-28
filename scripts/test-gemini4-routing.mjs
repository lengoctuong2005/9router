import assert from "node:assert/strict";
import { getModelMeta, getModelUpstreamId, isValidModel } from "../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../open-sse/providers/thinkingLevels.js";
import { applyThinking, stripThinkingSuffix } from "../open-sse/translator/concerns/thinkingUnified.js";

let checks = 0;
for (const family of ["hydrogen", "neon"]) {
  for (const tier of ["low", "medium", "high", "xhigh"]) {
    const id = `gemini-4-${family}-${tier}`;
    const level = tier === "xhigh" ? "high" : tier;
    assert.ok(isValidModel("ag", id), `${id} is missing from the registry`);
    assert.equal(getModelUpstreamId("ag", id), `${id}(${level})`);
    const body = { model: id, request: { generationConfig: {} } };
    applyThinking("antigravity", getModelUpstreamId("ag", id), body, "antigravity");
    assert.equal(body.request.generationConfig.thinkingConfig.thinkingLevel, level);
    assert.equal(stripThinkingSuffix(getModelUpstreamId("ag", id)), id);
    assert.equal(getCapabilitiesForModel("antigravity", id).thinkingFormat, "gemini-level");
    assert.deepEqual(getThinkingLevels("antigravity", id), ["low", "medium", "high"]);
    checks++;
  }
  assert.equal(getModelUpstreamId("ag", `gemini-4-${family}`), `gemini-4-${family}-high(high)`);
  assert.equal(getModelUpstreamId("ag", `gemini-4-${family}-extra`), `gemini-4-${family}-xhigh(high)`);
  assert.equal(getModelUpstreamId("ag", `gemini-4-${family}-low`, { reasoning_effort: "xhigh" }), `gemini-4-${family}-low(high)`);
  assert.equal(getModelUpstreamId("ag", `gemini-4-${family}-high(low)`), `gemini-4-${family}-high(low)`);
  assert.equal(getModelMeta("ag", `gemini-4-${family}-extra`).upstreamModelId, `gemini-4-${family}-xhigh(high)`);
  checks += 5;
}
assert.equal(getModelUpstreamId("ag", "gemini-4-argon-low"), "gemini-4-argon-low(low)");
assert.equal(getModelUpstreamId("ag", "gemini-3.8-flash-high"), "gemini-3.8-flash-high(high)");
assert.equal(getModelUpstreamId("ag", "gemini-4-future-low"), "gemini-4-future-low");
console.log(`PASS: ${checks + 3} Gemini 4 routing cases`);
