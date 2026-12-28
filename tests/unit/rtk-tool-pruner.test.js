import { describe, it, expect } from "vitest";
import { compressMessages, extractErrorLog, pruneToolsForTurn } from "../../open-sse/rtk/index.js";

function makeOpenAiTools(count) {
  return Array.from({ length: count }, (_, i) => ({
    type: "function",
    function: {
      name: i === 25 ? "run_ci_tests" : i === 33 ? "git_diff_files" : `tool_item_${i}`,
      description: i === 25
        ? "Execute CI unit test suite and return failure logs"
        : i === 33
          ? "Inspect git diff for modified files"
          : `Generic helper number ${i} for unrelated operations`,
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  }));
}

describe("Cloudflare-pattern RTK tool pruner & error log extractor", () => {
  it("prunes 40 OpenAI tools down to maxTools while preserving used, forced, built-in, and relevant tools", () => {
    const tools = [
      { type: "web_search" },
      ...makeOpenAiTools(40),
    ];
    const body = {
      tools,
      tool_choice: { type: "function", function: { name: "tool_item_39" } },
      messages: [
        {
          role: "assistant",
          tool_calls: [{ id: "c1", type: "function", function: { name: "tool_item_17", arguments: "{}" } }],
        },
        { role: "user", content: "Fix failing CI unit test failure in git diff" },
      ],
    };

    const stats = pruneToolsForTurn(body, { enabled: true, maxTools: 10 });
    expect(stats).not.toBeNull();
    expect(stats.before).toBe(41);
    expect(stats.after).toBe(10);
    expect(stats.bytesSaved).toBeGreaterThan(0);

    const names = body.tools.map((t) => t.function?.name || t.type);
    expect(names).toContain("web_search");
    expect(names).toContain("tool_item_17");
    expect(names).toContain("tool_item_39");
    expect(names).toContain("run_ci_tests");
    expect(names).toContain("git_diff_files");
  });

  it("prunes Gemini functionDeclarations and stays no-op when disabled or below maxTools", () => {
    const decls = Array.from({ length: 30 }, (_, i) => ({
      name: i === 28 ? "read_ci_log" : `fn_${i}`,
      description: i === 28 ? "Read CI build failure logs" : "Misc op",
    }));
    const body = {
      request: {
        tools: [{ functionDeclarations: decls }],
        contents: [{ role: "user", parts: [{ text: "Check CI build failure log" }] }],
      },
    };
    expect(pruneToolsForTurn(body, { enabled: false, maxTools: 8 })).toBeNull();
    const res = pruneToolsForTurn(body, { enabled: true, maxTools: 8 });
    expect(res.before).toBe(30);
    expect(res.after).toBe(8);
    expect(body.request.tools[0].functionDeclarations.some((d) => d.name === "read_ci_log")).toBe(true);
  });

  it("extracts error lines from huge 600-line CI is_error logs while leaving short is_error traces untouched", () => {
    const shortTrace = "Error: ENOENT missing config.json\n  at load (/app/index.js:12)";
    expect(extractErrorLog(shortTrace)).toBeNull();

    const noise = Array.from({ length: 600 }, (_, i) => `[INFO] step ${i} building module_${i}.js ok (${"x".repeat(20)})`);
    noise[420] = "FAIL tests/unit/auth.test.js";
    noise[421] = "TypeError: Cannot read properties of undefined (reading 'token')";
    noise[422] = "    at verifyToken (/app/src/auth.js:88:14)";
    const hugeLog = noise.join("\n");

    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", is_error: true, content: shortTrace },
            { type: "tool_result", tool_use_id: "t2", is_error: true, content: hugeLog },
          ],
        },
      ],
    };

    const stats = compressMessages(body, true, { errorExtract: true });
    expect(body.messages[0].content[0].content).toBe(shortTrace);
    const compressed = body.messages[0].content[1].content;
    expect(compressed.length).toBeLessThan(hugeLog.length * 0.15);
    expect(compressed).toContain("FAIL tests/unit/auth.test.js");
    expect(compressed).toContain("TypeError: Cannot read properties of undefined");
    expect(compressed).toContain("at verifyToken (/app/src/auth.js:88:14)");
    expect(stats.hits.some((h) => h.filter === "error-extract")).toBe(true);
  });
});
