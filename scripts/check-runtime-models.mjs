import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const build = resolve(process.argv[2]);
const require = createRequire(import.meta.url);
require(resolve(build, "server/app/api/v1/chat/completions/route.js"));
const runtime = require(resolve(build, "server/webpack-runtime.js"));
const mapper = runtime(57247);
const thinking = runtime(52136).z;
const before = mapper.kt("ag", "gemini-4-hydrogen-low");
if (process.argv.includes("--expect-unpatched")) {
  assert.equal(before, "gemini-4-hydrogen-low");
  assert.equal(mapper.kt("ag", "gemini-4-hydrogen-extra"), "gemini-4-hydrogen-extra");
  const body = { request: { generationConfig: {} } };
  thinking("antigravity", before, body, "antigravity", { mode: "max" });
  assert.equal(body.request.generationConfig.thinkingConfig.thinkingLevel, "high");
  console.log("PASS: reproduced missing Hydrogen preset and legacy extra mapping");
} else {
  for (const tier of ["low", "medium", "high"]) {
    const id = `gemini-4-hydrogen-${tier}`;
    const upstream = mapper.kt("ag", id);
    assert.equal(upstream, `${id}(${tier})`);
    const body = { request: { generationConfig: {} } };
    thinking("antigravity", upstream, body, "antigravity", { mode: "max" });
    assert.equal(body.request.generationConfig.thinkingConfig.thinkingLevel, tier);
  }
  for (const family of ["hydrogen", "neon"]) {
    const upstream = mapper.kt("ag", `gemini-4-${family}-extra`);
    assert.equal(upstream, `gemini-4-${family}-xhigh(high)`);
    assert.equal(runtime(52136).kD(upstream), `gemini-4-${family}-xhigh`);
  }
  assert.equal(mapper.kt("ag", "gemini-4-hydrogen-xhigh"), "gemini-4-hydrogen-xhigh(high)");
  assert.equal(mapper.kt("ag", "gemini-4-hydrogen"), "gemini-4-hydrogen-high(high)");
  assert.equal(mapper.kt("ag", "gemini-4-neon-xhigh"), "gemini-4-neon-xhigh(xhigh)");
  assert.equal(mapper.kt("ag", "gemini-4-argon-low"), "gemini-4-argon-low(low)");
  assert.equal(mapper.kt("ag", "gemini-3.8-flash-high"), "gemini-3.8-flash-high(high)");
  assert.equal(mapper.kt("ag", "gemini-future-unknown"), "gemini-future-unknown");
  assert.equal(mapper.kt("ag", "gemini-4-hydrogen-high(low)"), "gemini-4-hydrogen-high(low)");
  console.log("PASS: compiled Hydrogen tiers, legacy extra aliases and existing model preservation");
}
