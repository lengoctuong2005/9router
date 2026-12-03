import { describe, it, expect } from "vitest";
import { pruneSupersededFileReads } from "../../open-sse/rtk/surgicalPrune.js";

const LARGE_BODY = "line1: const a = 1;\n".repeat(25);

describe("Surgical Pruning (pruneSupersededFileReads)", () => {
  it("prunes stale Claude read tool_result after a subsequent write and preserves newer reads", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "src/app.js" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "r1", content: LARGE_BODY }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "w1", name: "Edit", input: { file_path: "./src/app.js" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "w1", content: "ok" }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "r2", name: "mcp__agent-board__file_read", input: { path: "src/app.js" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "r2", content: LARGE_BODY }],
        },
      ],
    };

    expect(pruneSupersededFileReads(body).prunedCount).toBe(0);
    expect(body.messages[1].content[0].content).toBe(LARGE_BODY);

    const stats = pruneSupersededFileReads(body, { enabled: true });
    expect(stats.prunedCount).toBe(1);
    expect(stats.bytesSaved).toBeGreaterThan(200);
    expect(body.messages[1].content[0].content).toBe("[superseded at turn 4: src/app.js modified by Edit]");
    expect(body.messages[5].content[0].content).toBe(LARGE_BODY);

    const secondPass = pruneSupersededFileReads(body, { enabled: true });
    expect(secondPass.prunedCount).toBe(0);
  });

  it("handles OpenAI Chat, OpenAI Responses, and Kiro formats", () => {
    const openaiChat = {
      messages: [
        {
          role: "assistant",
          tool_calls: [{ id: "c1", function: { name: "file_read", arguments: JSON.stringify({ path: "a.js" }) } }],
        },
        { role: "tool", tool_call_id: "c1", content: LARGE_BODY },
        {
          role: "assistant",
          tool_calls: [
            {
              id: "c2",
              function: {
                name: "file_batch",
                arguments: JSON.stringify({ operations: [{ path: "a.js", action: "patch" }] }),
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "c2", content: JSON.stringify({ ok: true }) },
      ],
    };
    const s1 = pruneSupersededFileReads(openaiChat, { enabled: true });
    expect(s1.prunedCount).toBe(1);
    expect(openaiChat.messages[1].content).toBe("[superseded at turn 4: a.js modified by file_batch]");

    const responses = {
      input: [
        { type: "function_call", call_id: "fc1", name: "read_file", arguments: JSON.stringify({ path: "b.ts" }) },
        { type: "function_call_output", call_id: "fc1", output: LARGE_BODY },
        { type: "function_call", call_id: "fc2", name: "file_insert", arguments: JSON.stringify({ path: "b.ts" }) },
        { type: "function_call_output", call_id: "fc2", output: "inserted" },
      ],
    };
    const s2 = pruneSupersededFileReads(responses, { enabled: true });
    expect(s2.prunedCount).toBe(1);
    expect(responses.input[1].output).toBe("[superseded at turn 4: b.ts modified by file_insert]");

    const kiro = {
      conversationState: {
        history: [
          {
            assistantResponseMessage: {
              toolUses: [{ toolUseId: "k1", name: "Read", input: { file_path: "c.py" } }],
            },
          },
          {
            userInputMessage: {
              userInputMessageContext: {
                toolResults: [{ toolUseId: "k1", status: "success", content: [{ text: LARGE_BODY }] }],
              },
            },
          },
          {
            assistantResponseMessage: {
              toolUses: [{ toolUseId: "k2", name: "Write", input: { file_path: "c.py" } }],
            },
          },
          {
            userInputMessage: {
              userInputMessageContext: {
                toolResults: [{ toolUseId: "k2", status: "success", content: [{ text: "wrote" }] }],
              },
            },
          },
        ],
      },
    };
    const s3 = pruneSupersededFileReads(kiro, { enabled: true });
    expect(s3.prunedCount).toBe(1);
    expect(kiro.conversationState.history[1].userInputMessage.userInputMessageContext.toolResults[0].content[0].text).toBe(
      "[superseded at turn 4: c.py modified by Write]"
    );
  });

  it("ignores failed writes, error reads, short reads, and enabled=false", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "err.js" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "r1", content: LARGE_BODY }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "w_err", name: "Edit", input: { file_path: "err.js" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "w_err", is_error: true, content: "Edit failed" }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "r_short", name: "Read", input: { file_path: "short.js" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "r_short", content: "tiny" }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "w_ok", name: "Write", input: { file_path: "short.js" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "w_ok", content: "ok" }],
        },
      ],
    };

    expect(pruneSupersededFileReads(body, { enabled: false }).prunedCount).toBe(0);
    const stats = pruneSupersededFileReads(body, { enabled: true });
    expect(stats.prunedCount).toBe(0);
    expect(body.messages[1].content[0].content).toBe(LARGE_BODY);
    expect(body.messages[5].content[0].content).toBe("tiny");
  });

  it("handles Responses array errors, non-input_text parts, and multi-file cat safely", () => {
    const body = {
      input: [
        { type: "function_call", call_id: "r_arr", name: "read_file", arguments: JSON.stringify({ path: "d.js" }) },
        { type: "function_call_output", call_id: "r_arr", output: [{ type: "output_text", text: LARGE_BODY }] },
        { type: "function_call", call_id: "w_err", name: "file_write", arguments: JSON.stringify({ path: "d.js" }) },
        { type: "function_call_output", call_id: "w_err", output: [{ type: "input_text", text: "Error: disk full" }] },
        { type: "function_call", call_id: "r_cat", name: "Bash", arguments: JSON.stringify({ command: "cat e.js f.js" }) },
        { type: "function_call_output", call_id: "r_cat", output: LARGE_BODY },
        { type: "function_call", call_id: "w_ok", name: "Edit", arguments: JSON.stringify({ file_path: "f.js" }) },
        { type: "function_call_output", call_id: "w_ok", output: "ok" },
      ],
    };
    const stats1 = pruneSupersededFileReads(body, { enabled: true });
    expect(stats1.prunedCount).toBe(0);

    body.input.push(
      { type: "function_call", call_id: "w_ok2", name: "file_write", arguments: JSON.stringify({ path: "d.js" }) },
      { type: "function_call_output", call_id: "w_ok2", output: [{ type: "input_text", text: "ok" }] }
    );
    const stats2 = pruneSupersededFileReads(body, { enabled: true });
    expect(stats2.prunedCount).toBe(1);
    expect(body.input[1].output).toEqual([
      { type: "input_text", text: "[superseded at turn 10: d.js modified by file_write]" },
    ]);
  });
});
