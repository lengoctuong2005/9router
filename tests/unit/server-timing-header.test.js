import { describe, expect, it, vi } from "vitest";

const stubVal = (tag) => `stub-${tag}`;

const mocks = vi.hoisted(() => ({
  handleChatCore: vi.fn(),
  getProviderCredentials: vi.fn(),
  getSettings: vi.fn(),
  getModelInfo: vi.fn(),
  getComboModels: vi.fn(),
  checkAndRefreshToken: vi.fn(),
}));

vi.mock("../../src/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(async () => true),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));

vi.mock("../../src/sse/services/model.js", () => ({
  getModelInfo: mocks.getModelInfo,
  getComboModels: mocks.getComboModels,
}));

vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: mocks.handleChatCore,
}));

vi.mock("../../src/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(async () => {}),
  checkAndRefreshToken: mocks.checkAndRefreshToken,
}));

vi.mock("../../src/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(async () => null),
  enforceKeyAccess: vi.fn(async () => null),
  filterAdapterModels: vi.fn(async (_ctx, models) => models),
}));

vi.mock("@/lib/agents/agentBoard.js", () => ({
  applyChronosComboWeights: vi.fn(async (models) => models),
}));

vi.mock("@/lib/knowledge/dejaVuHint.js", () => ({
  syncDejaVuHintsToRtk: vi.fn(),
}));

vi.mock("@/lib/providers/healthHeatmap.js", () => ({
  getQuarantineState: vi.fn(async () => ({})),
  recordProviderAuthOutcome: vi.fn(async () => {}),
}));

vi.mock("@/lib/agents/orchestrator.js", () => ({
  raiseRemoteAlert: vi.fn(async () => {}),
}));

vi.mock("@/shared/services/quotaAutoPark", () => ({
  parkSessionOnQuotaWall: vi.fn(async () => {}),
}));

describe("Server-Timing gateway telemetry", () => {
  it("emits Server-Timing with ingress, account, budget, oauth, core, and total hops", async () => {
    mocks.getSettings.mockResolvedValue({ requireApiKey: false });
    mocks.getComboModels.mockResolvedValue(null);
    mocks.getModelInfo.mockResolvedValue({ provider: "openai", model: "gpt-4o" });
    mocks.getProviderCredentials.mockResolvedValue({
      connectionId: "conn-timing-1",
      connectionName: "timing-test",
      apiKey: stubVal("key"),
    });
    mocks.checkAndRefreshToken.mockImplementation(async (_p, c) => c);
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      status: 200,
      response: new Response(JSON.stringify({ id: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    });

    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    const req = new Request("http://localhost:20128/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-4o",
        messages: [{ role: "user", content: "ping" }],
      }),
    });

    const res = await handleChat(req);
    expect(res.status).toBe(200);
    const serverTiming = res.headers.get("Server-Timing") || "";
    expect(serverTiming).toContain("ingress;dur=");
    expect(serverTiming).toContain("account;dur=");
    expect(serverTiming).toContain("budget;dur=");
    expect(serverTiming).toContain("oauth;dur=");
    expect(serverTiming).toContain("core;dur=");
    expect(serverTiming).toContain("total;dur=");
  }, 30_000);
});
