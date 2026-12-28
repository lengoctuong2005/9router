import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { tempDir, executeMock } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-signed-calls-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubGlobal("_dbAdapter", undefined);
  return { tempDir: dir, executeMock: vi.fn() };
});

vi.mock("../../open-sse/executors/index.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

import "../translator/registerAll.js";
import { getAdapter } from "../../src/lib/db/driver.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { GEMINI_IMPORTED_HISTORY } from "../../open-sse/config/defaultThinkingSignature.js";

const PROVIDER_SIGNATURE = "signed-by-provider";
const SYSTEM = "Follow the repository conventions before you answer. ".repeat(500);
const TOOL_NAMES = ["ls", "read", "write", "grep", "find", "move", "copy", "stat"];

let db;
beforeAll(async () => {
  const { DATA_DIR } = await import("../../src/lib/dataDir.js");
  expect(DATA_DIR).toBe(tempDir);
  db = await getAdapter();
});
beforeEach(() => {
  executeMock.mockReset();
  db.run("DELETE FROM thinkingCache");
});
afterAll(async () => {
  db?.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const fs = await import("node:fs");
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function tools(names) {
  return names.map((name) => ({
    type: "function",
    function: { name, description: `${name} a path`, parameters: { type: "object", properties: { path: { type: "string" } } } },
  }));
}

function reply(parts) {
  const body = { response: { candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } } };
  executeMock.mockImplementationOnce(async ({ body: sent }) => ({
    response: new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { "content-type": "text/event-stream" } }),
    url: "https://example.invalid/v1internal:streamGenerateContent",
    headers: {},
    transformedBody: sent,
  }));
}

async function send({ model, messages, system = SYSTEM, toolNames = TOOL_NAMES }) {
  const result = await handleChatCore({
    body: { model, stream: true, messages: [{ role: "system", content: system }, ...messages], tools: tools(toolNames) },
    modelInfo: { provider: "antigravity", model },
    credentials: { projectId: "demo-project", connectionId: "conn-a", providerSpecificData: {} },
    connectionId: "conn-a",
    ponytailEnabled: true,
    ponytailLevel: "ultra",
    toolPruningEnabled: true,
    toolPruningMaxTools: 4,
    clientRawRequest: { endpoint: "/v1/chat/completions", body: {}, headers: { accept: "text/event-stream", "x-session-id": "client-session" } },
  });
  expect(result.success).toBe(true);
  await result.response.text();
  return executeMock.mock.lastCall[0].body.request;
}

function calls(request) {
  return request.contents.flatMap((turn) => turn.parts || []).filter((part) => part.functionCall).map((part) => part.thoughtSignature);
}

const question = { role: "user", content: "list files" };
const toolTurn = (id) => [
  question,
  { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "ls", arguments: "{}" } }] },
  { role: "tool", tool_call_id: id, content: "a.txt" },
];

async function toolLoop(model, changes) {
  reply([{ functionCall: { id: "call-1", name: "ls", args: {} }, thoughtSignature: PROVIDER_SIGNATURE }]);
  await send({ model, messages: [question] });
  reply([{ text: "a.txt" }]);
  return send({ model, messages: toolTurn("call-1"), ...changes });
}

describe("Gemini tool signatures survive the token savers", () => {
  it("replays the provider signature with the prompt tail and tool pruning on", async () => {
    const request = await toolLoop("gemini-4-hydrogen-medium");
    expect(request.tools[0].functionDeclarations.length).toBeLessThan(TOOL_NAMES.length);
    expect(JSON.stringify(request.contents)).toMatch(/ponytail/i);
    expect(calls(request)).toEqual([PROVIDER_SIGNATURE]);
  });

  it.each([
    ["tool list", { toolNames: [...TOOL_NAMES, "chmod"] }],
    ["system prompt", { system: `${SYSTEM}Today is Monday.` }],
  ])("replays the provider signature when the client changes its %s", async (_label, changes) => {
    expect(calls(await toolLoop("gemini-4-hydrogen-medium", changes))).toEqual([PROVIDER_SIGNATURE]);
  });

  it("keeps strict history matching for Claude behind Antigravity", async () => {
    expect(calls(await toolLoop("claude-opus-4-6-thinking"))).toEqual([PROVIDER_SIGNATURE]);
    expect(calls(await toolLoop("claude-opus-4-6-thinking", { system: `${SYSTEM}Today is Monday.` }))).toEqual([undefined]);
  });

  it.each(["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon", "gemini-4-hydrogen-medium"])(
    "marks imported tool history for %s", async (model) => {
      reply([{ text: "a.txt" }]);
      expect(calls(await send({ model, messages: toolTurn("imported") }))).toEqual([GEMINI_IMPORTED_HISTORY]);
    });
});
