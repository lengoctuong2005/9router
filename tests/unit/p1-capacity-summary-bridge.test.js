import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripHistoryForContext, withCapacityAdapterStripping } from "../../open-sse/services/capacityAdapter.js";

function makeTurnPair(idx, userText, assistantText) {
  return [
    { role: "user", content: userText || `User turn ${idx}` },
    { role: "assistant", content: assistantText || `Assistant turn ${idx}` },
  ];
}

function totalChars(arr) {
  return arr.reduce((sum, m) => {
    const c = m.content ?? m.parts;
    if (typeof c === "string") return sum + c.length;
    if (Array.isArray(c)) {
      return sum + c.reduce((s, b) => s + (typeof b?.text === "string" ? b.text.length : 50), 0);
    }
    return sum;
  }, 0);
}

describe("P1-3 Structured Summary Bridge in capacityAdapter", () => {
  const originalShadow = process.env.NINEROUTER_SHADOW_ROOT;
  const originalDataDir = process.env.DATA_DIR;
  const tempDirs = [];

  afterEach(() => {
    if (originalShadow === undefined) delete process.env.NINEROUTER_SHADOW_ROOT;
    else process.env.NINEROUTER_SHADOW_ROOT = originalShadow;

    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;

    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("returns body unchanged when no middle turns are dropped", () => {
    const archiveMiddleTurns = vi.fn();
    const body = {
      messages: [
        { role: "system", content: "You are helpful." },
        ...makeTurnPair(1, "Hello", "Hi"),
        { role: "user", content: "Latest question" },
      ],
    };

    const result = stripHistoryForContext(body, 200000, { archiveMiddleTurns });
    expect(result).toBe(body);
    expect(archiveMiddleTurns).not.toHaveBeenCalled();
  });

  it("extracts structured summary bridge, redacts secrets, and archives via opts.archiveMiddleTurns", () => {
    const captured = [];
    const body = {
      messages: [
        { role: "system", content: "System instructions." },
        ...makeTurnPair(1, "Init 1", "Ack 1"),
        ...makeTurnPair(2, "Init 2", "Ack 2"),
        ...makeTurnPair(3, "Init 3", "Ack 3"),
        ...makeTurnPair(
          4,
          "Please implement retry logic in open-sse/services/capacityAdapter.js with sk-live-secret1234567890",
          "Decided to use exponential backoff in src/sse/handlers/chat.js\nError: ECONNREFUSED on upstream"
        ),
        ...makeTurnPair(
          5,
          "Fix TypeError in tests/unit/p1-capacity-summary-bridge.test.js" + "\n" + "x".repeat(7000),
          "Switched to fail-open archiving; Authorization: Bearer my-secret-token-12345"
        ),
        { role: "user", content: "Current media turn" },
      ],
    };

    const result = stripHistoryForContext(body, 2000, {
      archiveMiddleTurns: (payload) => {
        captured.push(payload);
        return "cas://bridge-ref-01";
      },
    });

    expect(captured).toHaveLength(1);
    const archivedText = JSON.stringify(captured[0]);
    expect(archivedText).not.toContain("sk-live-secret1234567890");
    expect(archivedText).not.toContain("my-secret-token-12345");
    expect(archivedText).toContain("[REDACTED]");

    const bridgeMsg = result.messages.find(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("[CONTEXT_SUMMARY_BRIDGE]")
    );
    expect(bridgeMsg).toBeDefined();

    const json = JSON.parse(bridgeMsg.content.slice("[CONTEXT_SUMMARY_BRIDGE]".length));
    expect(json.droppedTurns).toBe(4);
    expect(json.archiveRef).toBe("cas://bridge-ref-01");
    expect(json.goals.some((g) => g.includes("retry logic"))).toBe(true);
    expect(json.decisions.some((d) => d.includes("exponential backoff"))).toBe(true);
    expect(json.filesTouched).toEqual(
      expect.arrayContaining([
        "open-sse/services/capacityAdapter.js",
        "src/sse/handlers/chat.js",
        "tests/unit/p1-capacity-summary-bridge.test.js",
      ])
    );
    expect(json.errorsObserved.some((e) => e.includes("ECONNREFUSED"))).toBe(true);
    expect(bridgeMsg.content).not.toContain("sk-live-secret1234567890");
    expect(bridgeMsg.content).not.toContain("my-secret-token-12345");
    expect(result.messages[result.messages.length - 1].content).toBe("Current media turn");
    expect(totalChars(result.messages)).toBeLessThanOrEqual(2000 * 0.8 * 4);
  });

  it("supports Gemini contents and Responses input formats", () => {
    const contentsBody = {
      contents: [
        { role: "user", parts: [{ text: "U1" }] },
        { role: "model", parts: [{ text: "M1" }] },
        { role: "user", parts: [{ text: "U2" }] },
        { role: "model", parts: [{ text: "M2" }] },
        { role: "user", parts: [{ text: "U3" }] },
        { role: "model", parts: [{ text: "M3" }] },
        { role: "user", parts: [{ text: "Need to update open-sse/services/combo.js" + "\n" + "x".repeat(7000) }] },
        { role: "model", parts: [{ text: "Decided to keep fallback order" }] },
        { role: "user", parts: [{ text: "Final prompt" }] },
      ],
    };

    const resContents = stripHistoryForContext(contentsBody, 2000, {
      archiveMiddleTurns: () => "ref-gemini",
    });
    const geminiBridge = resContents.contents.find(
      (m) => m.role === "user" && m.parts?.[0]?.text?.startsWith("[CONTEXT_SUMMARY_BRIDGE]")
    );
    expect(geminiBridge).toBeDefined();
    expect(resContents.contents[resContents.contents.length - 1].parts[0].text).toBe("Final prompt");

    const inputBody = {
      input: [
        ...makeTurnPair(1),
        ...makeTurnPair(2),
        ...makeTurnPair(3),
        ...makeTurnPair(4, "Fix error in open-sse/utils/secretRedactor.js" + "\n" + "x".repeat(7000), "Decided to redact"),
        { role: "user", content: "Tail input" },
      ],
    };
    const resInput = stripHistoryForContext(inputBody, 2000, {
      archiveMiddleTurns: () => "ref-input",
    });
    const inputBridge = resInput.input.find(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("[CONTEXT_SUMMARY_BRIDGE]")
    );
    expect(inputBridge).toBeDefined();
    expect(resInput.input[resInput.input.length - 1].content).toBe("Tail input");
  });

  it("archives to NINEROUTER_SHADOW_ROOT or DATA_DIR fallback and skips disk when unset", () => {
    const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), "p1-3-shadow-"));
    tempDirs.push(tmp1);
    process.env.NINEROUTER_SHADOW_ROOT = tmp1;
    delete process.env.DATA_DIR;

    const body = {
      messages: [
        ...makeTurnPair(1),
        ...makeTurnPair(2),
        ...makeTurnPair(3),
        ...makeTurnPair(4, "Secret key sk-live-abcdef123456" + "\n" + "x".repeat(7000), "Error: failed"),
        { role: "user", content: "Tail" },
      ],
    };

    const res1 = stripHistoryForContext(body, 2000);
    const bridge1 = res1.messages.find((m) => m.content?.startsWith("[CONTEXT_SUMMARY_BRIDGE]"));
    const json1 = JSON.parse(bridge1.content.slice("[CONTEXT_SUMMARY_BRIDGE]".length));
    expect(json1.archiveRef).toContain(path.join(tmp1, "summary-bridges"));
    expect(fs.existsSync(json1.archiveRef)).toBe(true);
    const diskContent = fs.readFileSync(json1.archiveRef, "utf8");
    expect(diskContent).not.toContain("sk-live-abcdef123456");
    expect(diskContent).toContain("[REDACTED]");

    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "p1-3-data-"));
    tempDirs.push(tmp2);
    delete process.env.NINEROUTER_SHADOW_ROOT;
    process.env.DATA_DIR = tmp2;

    const res2 = stripHistoryForContext(body, 2000);
    const bridge2 = res2.messages.find((m) => m.content?.startsWith("[CONTEXT_SUMMARY_BRIDGE]"));
    const json2 = JSON.parse(bridge2.content.slice("[CONTEXT_SUMMARY_BRIDGE]".length));
    expect(json2.archiveRef).toContain(path.join(tmp2, "shadow-backup", "summary-bridges"));
    expect(fs.existsSync(json2.archiveRef)).toBe(true);

    delete process.env.NINEROUTER_SHADOW_ROOT;
    delete process.env.DATA_DIR;
    const res3 = stripHistoryForContext(body, 2000);
    const bridge3 = res3.messages.find((m) => m.content?.startsWith("[CONTEXT_SUMMARY_BRIDGE]"));
    const json3 = JSON.parse(bridge3.content.slice("[CONTEXT_SUMMARY_BRIDGE]".length));
    expect(json3.archiveRef).toBeNull();
  });

  it("stays fail-open if archiveMiddleTurns throws and respects tiny budgetChars", () => {
    const body = {
      messages: [
        ...makeTurnPair(1),
        ...makeTurnPair(2),
        ...makeTurnPair(3),
        ...makeTurnPair(4, "Long goal ".repeat(20), "Long decision ".repeat(20)),
        { role: "user", content: "Tail123456" },
      ],
    };

    const resCompact = stripHistoryForContext(body, 40, {
      archiveMiddleTurns: () => {
        throw new Error("disk full");
      },
    });
    const budgetCompact = 40 * 0.8 * 4;
    expect(totalChars(resCompact.messages)).toBeLessThanOrEqual(budgetCompact);
    const compactBridge = resCompact.messages.find((m) => m.content?.startsWith("[CONTEXT_SUMMARY_BRIDGE]"));
    expect(compactBridge).toBeDefined();

    const resTiny = stripHistoryForContext(body, 5, {
      archiveMiddleTurns: () => "ref",
    });
    const budgetTiny = 5 * 0.8 * 4;
    expect(totalChars(resTiny.messages)).toBeLessThanOrEqual(budgetTiny);
  });

  it("forwards opts.archiveMiddleTurns through withCapacityAdapterStripping", async () => {
    const archiveMiddleTurns = vi.fn(() => "cas://forwarded-ref");
    const handleSingleModel = vi.fn(async (strippedBody, modelStr) => ({ strippedBody, modelStr }));
    const wrapped = withCapacityAdapterStripping(handleSingleModel, ["oc/mimo-v2.6-flash-free"], {
      archiveMiddleTurns,
    });

    const body = {
      messages: [
        ...makeTurnPair(1),
        ...makeTurnPair(2),
        ...makeTurnPair(3),
        ...makeTurnPair(4, "Fix issue in open-sse/services/capacityAdapter.js" + "\n" + "x".repeat(3_400_000), "Decided to forward opts"),
        { role: "user", content: "Current turn" },
      ],
    };

    const res = await wrapped(body, "oc/mimo-v2.6-flash-free");
    expect(archiveMiddleTurns).toHaveBeenCalledTimes(1);
    expect(handleSingleModel).toHaveBeenCalledTimes(1);
    const bridgeMsg = res.strippedBody.messages.find(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("[CONTEXT_SUMMARY_BRIDGE]")
    );
    expect(bridgeMsg).toBeDefined();
    const parsed = JSON.parse(bridgeMsg.content.slice("[CONTEXT_SUMMARY_BRIDGE]".length));
    expect(parsed.archiveRef).toBe("cas://forwarded-ref");
  });

  it("never slices a parallel assistant tool_calls + 3 tool results turn at HEAD_KEEP or tail boundaries", () => {
    const headBoundaryBody = {
      messages: [
        { role: "system", content: "System" },
        ...makeTurnPair(1),
        ...makeTurnPair(2),
        { role: "user", content: "Run 3 tools" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "c1", type: "function", function: { name: "t1", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "t2", arguments: "{}" } },
            { id: "c3", type: "function", function: { name: "t3", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "r1" },
        { role: "tool", tool_call_id: "c2", content: "r2" },
        { role: "tool", tool_call_id: "c3", content: "r3" },
        ...makeTurnPair(4, "Middle user" + "\n" + "x".repeat(7000), "Middle assistant"),
        { role: "user", content: "Final turn" },
      ],
    };

    const resHead = stripHistoryForContext(headBoundaryBody, 2000, {
      archiveMiddleTurns: () => "ref-head",
    });
    const toolMsgsInHead = resHead.messages.filter((m) => m.role === "tool");
    expect(toolMsgsInHead.map((m) => m.tool_call_id)).toEqual(["c1", "c2", "c3"]);

    const tailBoundaryBody = {
      messages: [
        ...makeTurnPair(1),
        ...makeTurnPair(2),
        ...makeTurnPair(3),
        ...makeTurnPair(4, "Middle user" + "\n" + "x".repeat(7000), "Middle assistant"),
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "t1", type: "function", function: { name: "f1", arguments: "{}" } },
            { id: "t2", type: "function", function: { name: "f2", arguments: "{}" } },
            { id: "t3", type: "function", function: { name: "f3", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "t1", content: "out1" },
        { role: "tool", tool_call_id: "t2", content: "out2" },
        { role: "tool", tool_call_id: "t3", content: "out3" },
      ],
    };

    const resTail = stripHistoryForContext(tailBoundaryBody, 2000, {
      archiveMiddleTurns: () => "ref-tail",
    });
    const bridgeIdx = resTail.messages.findIndex(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("[CONTEXT_SUMMARY_BRIDGE]")
    );
    expect(bridgeIdx).toBeGreaterThan(-1);
    const tailAfterBridge = resTail.messages.slice(bridgeIdx + 1);
    const toolTurn = tailAfterBridge.findIndex((m) => m.tool_calls);
    expect(tailAfterBridge[toolTurn].role).toBe("assistant");
    expect(tailAfterBridge[toolTurn].tool_calls).toHaveLength(3);
    expect(tailAfterBridge.slice(toolTurn + 1).map((m) => m.tool_call_id)).toEqual(["t1", "t2", "t3"]);
  });
});
