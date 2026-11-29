import { describe, expect, it } from "vitest";
import { ensureToolCallIds, fixMissingToolResponses, hasToolResults } from "../../open-sse/translator/concerns/toolCall.js";

describe("P1-1: 100% Parallel Tool Integrity Barrier", () => {
  describe("hasToolResults", () => {
    it("supports 2-arg OpenAI check and requires 100% of toolCallIds", () => {
      const toolMsg = { role: "tool", tool_call_id: "call_1", content: "ok" };
      expect(hasToolResults(toolMsg, ["call_1"])).toBe(true);
      expect(hasToolResults(toolMsg, ["call_1", "call_2"])).toBe(false);
      expect(hasToolResults(null, ["call_1"])).toBe(false);
      expect(hasToolResults(toolMsg, [])).toBe(false);
    });

    it("supports 2-arg Claude user message check and requires 100% of toolCallIds", () => {
      const partialUser = {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }],
      };
      expect(hasToolResults(partialUser, ["tu_1"])).toBe(true);
      expect(hasToolResults(partialUser, ["tu_1", "tu_2"])).toBe(false);

      const fullUser = {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
          { type: "tool_result", tool_use_id: "tu_2", content: "ok" },
        ],
      };
      expect(hasToolResults(fullUser, ["tu_1", "tu_2"])).toBe(true);
    });

    it("checks contiguous OpenAI tool messages via nextMessagesSlice", () => {
      const slice = [
        { role: "tool", tool_call_id: "call_1", content: "r1" },
        { role: "tool", tool_call_id: "call_2", content: "r2" },
        { role: "user", content: "next" },
        { role: "tool", tool_call_id: "call_3", content: "r3" },
      ];
      expect(hasToolResults(slice[0], ["call_1", "call_2"], slice)).toBe(true);
      expect(hasToolResults(slice[0], ["call_1", "call_2", "call_3"], slice)).toBe(false);
    });
  });

  describe("fixMissingToolResponses (OpenAI)", () => {
    it("injects only missing IDs in deterministic order for partial parallel results", () => {
      const body = {
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "f1", arguments: "{}" } },
              { id: "call_2", type: "function", function: { name: "f2", arguments: "{}" } },
              { id: "call_3", type: "function", function: { name: "f3", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: "done" },
          { role: "user", content: "proceed" },
        ],
      };

      fixMissingToolResponses(body);
      expect(body.messages.map((m) => [m.role, m.tool_call_id || m.content])).toEqual([
        ["assistant", null],
        ["tool", "call_1"],
        ["tool", "call_2"],
        ["tool", "call_3"],
        ["user", "proceed"],
      ]);
      expect(body.messages[2]).toEqual({ role: "tool", tool_call_id: "call_2", content: "" });
      expect(body.messages[3]).toEqual({ role: "tool", tool_call_id: "call_3", content: "" });
    });

    it("injects missing responses when assistant tool_calls is the last message", () => {
      const body = {
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_a", type: "function", function: { name: "fa", arguments: "{}" } },
              { id: "call_b", type: "function", function: { name: "fb", arguments: "{}" } },
            ],
          },
        ],
      };

      fixMissingToolResponses(body);
      expect(body.messages).toHaveLength(4);
      expect(body.messages.slice(2)).toEqual([
        { role: "tool", tool_call_id: "call_a", content: "" },
        { role: "tool", tool_call_id: "call_b", content: "" },
      ]);
    });

    it("does not modify OpenAI messages when 100% of tool calls are answered", () => {
      const body = {
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "f1", arguments: "{}" } },
              { id: "call_2", type: "function", function: { name: "f2", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: "r1" },
          { role: "tool", tool_call_id: "call_2", content: "r2" },
        ],
      };

      fixMissingToolResponses(body);
      expect(body.messages).toHaveLength(3);
    });
  });

  describe("fixMissingToolResponses (Claude)", () => {
    it("merges missing tool_result blocks into adjacent user tool_result message", () => {
      const body = {
        messages: [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "tu_1", name: "t1", input: {} },
              { type: "tool_use", id: "tu_2", name: "t2", input: {} },
              { type: "tool_use", id: "tu_3", name: "t3", input: {} },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu_2", content: "ok" },
              { type: "text", text: "note" },
            ],
          },
        ],
      };

      fixMissingToolResponses(body);
      expect(body.messages).toHaveLength(2);
      expect(body.messages[1].content).toEqual([
        { type: "tool_result", tool_use_id: "tu_2", content: "ok" },
        { type: "tool_result", tool_use_id: "tu_1", content: "" },
        { type: "tool_result", tool_use_id: "tu_3", content: "" },
        { type: "text", text: "note" },
      ]);
    });

    it("does not mutate the input nextMsg.content array in-place when merging missing tool_result blocks", () => {
      const originalUserContent = [
        { type: "tool_result", tool_use_id: "tu_2", content: "ok" },
        { type: "text", text: "note" },
      ];
      const originalUserMsg = {
        role: "user",
        content: originalUserContent,
      };
      const body = {
        messages: [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "tu_1", name: "t1", input: {} },
              { type: "tool_use", id: "tu_2", name: "t2", input: {} },
            ],
          },
          originalUserMsg,
        ],
      };

      fixMissingToolResponses(body);
      expect(originalUserContent).toHaveLength(2);
      expect(originalUserMsg.content).toBe(originalUserContent);
      expect(body.messages[1]).not.toBe(originalUserMsg);
      expect(body.messages[1].content).toEqual([
        { type: "tool_result", tool_use_id: "tu_2", content: "ok" },
        { type: "tool_result", tool_use_id: "tu_1", content: "" },
        { type: "text", text: "note" },
      ]);
    });

    it("creates a user tool_result message when Claude assistant turn is last or followed by plain user message", () => {
      const trailingBody = {
        messages: [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "tu_x", name: "tx", input: {} },
              { type: "tool_use", id: "tu_y", name: "ty", input: {} },
            ],
          },
        ],
      };

      fixMissingToolResponses(trailingBody);
      expect(trailingBody.messages).toHaveLength(2);
      expect(trailingBody.messages[1]).toEqual({
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_x", content: "" },
          { type: "tool_result", tool_use_id: "tu_y", content: "" },
        ],
      });

      const interruptedBody = {
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu_z", name: "tz", input: {} }],
          },
          { role: "user", content: "never mind" },
        ],
      };

      fixMissingToolResponses(interruptedBody);
      expect(interruptedBody.messages).toHaveLength(3);
      expect(interruptedBody.messages[1]).toEqual({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_z", content: "" }],
      });
      expect(interruptedBody.messages[2]).toEqual({ role: "user", content: "never mind" });
    });

    it("consolidates parallel Claude tool_result blocks split across consecutive user messages and deduplicates empty stubs", () => {
      const body = {
        messages: [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "tu_1", name: "t1", input: {} },
              { type: "tool_use", id: "tu_2", name: "t2", input: {} },
              { type: "tool_use", id: "tu_3", name: "t3", input: {} },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu_1", content: "" },
              { type: "tool_result", tool_use_id: "tu_2", content: "actual-2" },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu_1", content: "actual-1" },
              { type: "tool_result", tool_use_id: "tu_3", content: "actual-3" },
            ],
          },
        ],
      };

      expect(hasToolResults(null, ["tu_1", "tu_2", "tu_3"], body.messages.slice(1))).toBe(true);
      fixMissingToolResponses(body);
      expect(body.messages).toHaveLength(2);
      expect(body.messages[1].content).toEqual([
        { type: "tool_result", tool_use_id: "tu_1", content: "actual-1" },
        { type: "tool_result", tool_use_id: "tu_2", content: "actual-2" },
        { type: "tool_result", tool_use_id: "tu_3", content: "actual-3" },
      ]);
    });
  });

  describe("ensureToolCallIds linkage", () => {
    it("preserves tool-result linkage when parallel tool calls have invalid or colliding IDs", () => {
      const body = {
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call:1", type: "function", function: { name: "f1", arguments: "{}" } },
              { id: "call.1", type: "function", function: { name: "f2", arguments: "{}" } },
              { id: ":::", type: "function", function: { name: "f3", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "call:1", content: "out_1" },
          { role: "tool", tool_call_id: "call.1", content: "out_2" },
          { role: "tool", tool_call_id: ":::", content: "out_3" },
        ],
      };

      ensureToolCallIds(body);
      const ids = body.messages[0].tool_calls.map((tc) => tc.id);
      expect(new Set(ids).size).toBe(3);
      expect(ids.every((id) => /^[a-zA-Z0-9_-]+$/.test(id))).toBe(true);
      expect(body.messages.slice(1).map((m) => m.tool_call_id)).toEqual(ids);

      fixMissingToolResponses(body);
      expect(body.messages).toHaveLength(4);
      expect(body.messages.slice(1).map((m) => m.content)).toEqual(["out_1", "out_2", "out_3"]);
    });
  });
});
