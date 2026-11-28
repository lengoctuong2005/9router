import { describe, expect, it } from "vitest";
import pollinations from "../../open-sse/providers/registry/pollinations.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

const anonymousModels = new Set(["openai-fast", "openai", "gpt-oss", "gpt-oss-20b", "ovh-reasoning"]);

describe("Pollinations anonymous endpoint contract", () => {
  it("discovers models on the same service used for inference", () => {
    const inference = new URL(pollinations.transport.baseUrl);
    const discovery = new URL(pollinations.transport.modelsUrl);
    expect(discovery.origin).toBe(inference.origin);
    expect(discovery.pathname).toBe("/models");
  });

  it("advertises only canonical models and documented free aliases", () => {
    expect(pollinations.models.map(({ id }) => id)).toContain("openai-fast");
    for (const { id } of pollinations.models) expect(anonymousModels.has(id)).toBe(true);
    expect(pollinations.passthroughModels).toBe(true);
  });

  it("does not forward the gateway public placeholder as upstream authorization", () => {
    const executor = new DefaultExecutor("pollinations");
    expect(executor.buildUrl("openai-fast", true, 0)).toBe(pollinations.transport.baseUrl);
    expect(executor.buildHeaders({ accessToken: "public" }, true)).not.toHaveProperty("Authorization");
  });
});
