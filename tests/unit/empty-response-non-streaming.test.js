import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

import { handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

beforeEach(() => vi.clearAllMocks());

const empty = { content: {} };
const envelope = (candidate = empty, fields = {}) => ({
  response: {
    responseId: "fixture",
    createTime: "2026-01-01T00:00:00Z",
    candidates: [candidate],
    usageMetadata: { promptTokenCount: 23, totalTokenCount: 23 },
    ...fields,
  },
});

async function runCase(payload, overrides = {}) {
  const statuses = [];
  let successes = 0;
  const result = await handleNonStreamingResponse({
    providerResponse: Response.json(payload),
    provider: "antigravity",
    model: "fixture",
    sourceFormat: FORMATS.CLAUDE,
    targetFormat: FORMATS.ANTIGRAVITY,
    body: { max_tokens: 32000 },
    stream: false,
    requestStartTime: Date.now(),
    trackDone() {},
    appendLog: (entry) => statuses.push(entry.status),
    onRequestSuccess: () => {
      successes += 1;
    },
    reqLogger: { logProviderResponse() {}, logConvertedResponse() {} },
    ...overrides,
  });
  const body = await result.response.json();
  return { status: result.response.status, success: result.success, body, statuses, successes };
}

describe("antigravity non-streaming empty candidate guard", () => {
  it("returns 502 for empty candidates across all client formats, zero candidates, role/parts:[], and missing usage", async () => {
    for (const provider of ["antigravity", "agy"]) {
      for (const sourceFormat of [FORMATS.CLAUDE, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, FORMATS.ANTIGRAVITY]) {
        const result = await runCase(envelope(), { provider, sourceFormat });
        expect(result.status).toBe(502);
        expect(result.success).toBe(false);
        expect(result.statuses).toEqual(["FAILED 502"]);
        expect(result.successes).toBe(0);
      }
    }
    for (const payload of [
      envelope({ index: 0, content: { role: "model", parts: [] } }),
      envelope(empty, { candidates: [] }),
      { response: { candidates: [{ content: {} }] } },
    ]) {
      const result = await runCase(payload);
      expect(result.status).toBe(502);
      expect(result.success).toBe(false);
      expect(result.successes).toBe(0);
    }
  });

  it.each([
    ["text", envelope({ content: { parts: [{ text: "ok" }] } }), {}],
    ["tool only", envelope({ content: { parts: [{ functionCall: { name: "lookup", args: {} } }] } }), {}],
    ["thinking only", envelope({ content: { parts: [{ thought: true, text: "fixture" }] } }), {}],
    ["explicit stop", envelope({ ...empty, finishReason: "STOP" }), {}],
    ["safety finish", envelope({ ...empty, finishReason: "SAFETY" }), {}],
    ["safety ratings", envelope({ ...empty, safetyRatings: [{ blocked: true }] }), {}],
    ["prompt block", envelope(empty, { promptFeedback: { blockReason: "SAFETY" } }), {}],
    ["wrapper prompt block", { ...envelope(), promptFeedback: { blockReason: "SAFETY" } }, {}],
    ["output limit", envelope({ ...empty, finishReason: "MAX_TOKENS" }), {}],
    [
      "multiple candidates",
      envelope(empty, { candidates: [empty, { content: { parts: [{ text: "ok" }] } }] }),
      {},
    ],
    ["zero output budget", envelope(), { body: { max_tokens: 0 } }],
    ["another provider", envelope(), { provider: "another-gateway" }],
  ])("preserves 200 behavior for %s", async (_label, payload, overrides) => {
    const result = await runCase(payload, overrides);
    expect(result.status).toBe(200);
    expect(result.success).toBe(true);
    expect(result.statuses).toEqual(["200 OK"]);
    expect(result.successes).toBe(1);
  });
});
