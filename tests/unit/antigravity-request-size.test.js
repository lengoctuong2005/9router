import { describe, expect, it, vi } from "vitest";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: async (_url, options) => {
    if (!options.directFetch) throw new Error("Network disabled in request-size tests");
    return options.directFetch(_url, options);
  },
}));

const credentials = { projectId: "synthetic-project", connectionId: "synthetic-connection" };
const model = "gemini-4-hydrogen-low";
const tools = [{ functionDeclarations: Array.from({ length: 384 }, (_, i) => ({
  name: `tool_${i}`, description: "X".repeat(1175), parameters: { type: "object", properties: {} },
})) }];

function request(text) {
  return { model, request: { contents: [{ role: "user", parts: [{ text }] }], tools: structuredClone(tools) } };
}

describe("Antigravity request-size boundary", () => {
  it("rejects oversize after transformation without dropping tools or caller text", async () => {
    const prevLimit = process.env.ANTIGRAVITY_MAX_REQUEST_BYTES;
    process.env.ANTIGRAVITY_MAX_REQUEST_BYTES = "4194304";
    try {
      const executor = new AntigravityExecutor();
      const body = request("Z".repeat(4_000_000));
      const snapshot = structuredClone(body);
      const directFetch = vi.fn();
      const result = await executor.execute({ model, body, stream: false, credentials, directFetch });
      expect(result.response.status).toBe(413);
      expect(result.localPreflight413).toBe(true);
      expect(directFetch).not.toHaveBeenCalled();
      expect(result.transformedBody.request.tools[0].functionDeclarations).toHaveLength(384);
      expect(result.transformedBody.request.contents[0].parts[0].text).toBe(snapshot.request.contents[0].parts[0].text);
      expect(body.request).toEqual(snapshot.request);
      const error = (await result.response.json()).error;
      expect(checkFallbackError(413, error.message, 0, "antigravity")).toMatchObject({ shouldFallback: false, cooldownMs: 0, requestScoped: true });
    } finally {
      if (prevLimit === undefined) delete process.env.ANTIGRAVITY_MAX_REQUEST_BYTES;
      else process.env.ANTIGRAVITY_MAX_REQUEST_BYTES = prevLimit;
    }
  });

  it("allows a 5 MiB request under the default 16 MiB ceiling", async () => {
    const prevLimit = process.env.ANTIGRAVITY_MAX_REQUEST_BYTES;
    delete process.env.ANTIGRAVITY_MAX_REQUEST_BYTES;
    try {
      const executor = new AntigravityExecutor();
      const directFetch = vi.fn(async () => Response.json({ ok: true }));
      const result = await executor.execute({ model, body: request("Z".repeat(4_900_000)), stream: false, credentials, directFetch });
      expect(result.response.status).toBe(200);
      expect(directFetch).toHaveBeenCalledTimes(1);
    } finally {
      if (prevLimit !== undefined) process.env.ANTIGRAVITY_MAX_REQUEST_BYTES = prevLimit;
    }
  });

  it("preserves every tool for a 1.1 MiB request that fits the 4 MiB ceiling", async () => {
    const executor = new AntigravityExecutor();
    const directFetch = vi.fn(async (_url, options) => {
      const sent = JSON.parse(options.body);
      expect(sent.request.tools[0].functionDeclarations.map(fn => fn.name)).toEqual(tools[0].functionDeclarations.map(fn => fn.name));
      return Response.json({ ok: true });
    });
    const result = await executor.execute({ model, body: request("Z".repeat(650_000)), stream: false, credentials, directFetch });
    expect(result.response.status).toBe(200);
    expect(directFetch).toHaveBeenCalledTimes(1);
  });
});
