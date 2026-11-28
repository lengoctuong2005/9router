import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const cases = [
  { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/image" } }] }] },
  { messages: [{ role: "user", content: "hello", images: ["image"] }] },
  { messages: [{ role: "user", content: "hello", attachments: [{ url: "https://example.invalid/image" }] }] },
  { messages: [{ role: "user", content: "hello" }], tools: [{ type: "function", function: { name: "run" } }] },
  { messages: [{ role: "user", content: "hello" }], functions: [{ name: "run" }] },
  { messages: [{ role: "assistant", content: "", tool_calls: [{}] }] },
  { messages: [{ role: "tool", content: "result" }] },
  { input: "hello" },
];

describe("AGY CLI original request boundary", () => {
  it.each(cases)("rejects unsupported content before translation or media stripping: %j", async (body) => {
    const result = await handleChatCore({ body, modelInfo: { provider: "agy-cli", model: "gemini-4-hydrogen-low" } });
    expect(result.success).toBe(false);
    expect(result.status).toBe(422);
    expect(result.error).toContain("text-only");
  });
});
