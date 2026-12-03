import { describe, it, expect, beforeEach, vi } from "vitest";

const { mockHandleSystemoneCore } = vi.hoisted(() => ({
  mockHandleSystemoneCore: vi.fn(),
}));

vi.mock("open-sse/handlers/systemoneCore.js", () => ({
  handleSystemoneCore: mockHandleSystemoneCore,
}));

import {
  stripModelContextMarker,
  parseModelMarkers,
} from "../../open-sse/utils/modelMarkers.js";
import {
  GEARBOX_LEVELS,
  GEARBOX_PHASES,
  detectSideChannelDownshift,
  detectTaskPhase,
  classifyTaskGravity,
  recordGearboxOutcome,
  getGearboxUpshiftState,
  clearGearboxState,
  scoreModelTier,
  selectGearboxModels,
} from "../../open-sse/services/gearbox.js";
import { classifySmartGearboxFallback } from "../../open-sse/services/systemoneRouter.js";
import { resolveSmartChoice } from "../../src/sse/services/systemoneRouter.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

describe("P3-1 Elastic Task-Gravity Gearbox", () => {
  beforeEach(() => {
    clearGearboxState();
    mockHandleSystemoneCore.mockReset();
  });

  describe("parseModelMarkers", () => {
    it("keeps stripModelContextMarker unchanged for [1m]", () => {
      expect(stripModelContextMarker("claude-opus-5[1m]")).toEqual({
        model: "claude-opus-5",
        contextMarker: "1m",
      });
    });

    it("parses [1m], [L0]-[L4], and [smart] in any trailing order", () => {
      expect(parseModelMarkers("claude-opus-5[1m][L3]")).toEqual({
        model: "claude-opus-5",
        contextMarker: "1m",
        gearMarker: "L3",
        smartMarker: false,
      });
      expect(parseModelMarkers("claude-opus-5[l2][1M][SMART]")).toEqual({
        model: "claude-opus-5",
        contextMarker: "1m",
        gearMarker: "L2",
        smartMarker: true,
      });
      expect(parseModelMarkers("my-combo[smart]")).toEqual({
        model: "my-combo",
        contextMarker: null,
        gearMarker: null,
        smartMarker: true,
      });
    });

    it("leaves plain, internal-bracket, and non-string models intact", () => {
      expect(parseModelMarkers("weird[1m]name")).toEqual({
        model: "weird[1m]name",
        contextMarker: null,
        gearMarker: null,
        smartMarker: false,
      });
      expect(parseModelMarkers(null)).toEqual({
        model: null,
        contextMarker: null,
        gearMarker: null,
        smartMarker: false,
      });
    });
  });

  describe("classifyTaskGravity", () => {
    it("exports frozen L0-L4 levels", () => {
      expect(GEARBOX_LEVELS).toEqual(["L0", "L1", "L2", "L3", "L4"]);
      expect(Object.isFrozen(GEARBOX_LEVELS)).toBe(true);
    });

    it("classifies L0 heartbeat/trivial prompts", () => {
      const res = classifyTaskGravity({ body: { messages: [{ role: "user", content: "hi" }] } });
      expect(res.level).toBe("L0");
    });

    it("classifies L1 short non-trivial prompts", () => {
      const res = classifyTaskGravity({
        body: {
          messages: [
            { role: "user", content: "Explain the difference between TCP and UDP in two short sentences for beginners." },
          ],
        },
      });
      expect(res.level).toBe("L1");
    });

    it("classifies L2 standard prompts with tools or moderate length", () => {
      const res = classifyTaskGravity({
        body: {
          messages: [{ role: "user", content: "x".repeat(400) }],
          tools: [{ type: "function", function: { name: "read_file" } }],
        },
      });
      expect(res.level).toBe("L2");
    });

    it("classifies L3 complex code/debug prompts", () => {
      const res = classifyTaskGravity({
        body: {
          messages: [
            {
              role: "user",
              content: "Debug this concurrency issue and find the root cause:\n```js\nawait Promise.all(tasks);\n```",
            },
          ],
          tools: [{ type: "function", function: { name: "search" } }],
        },
      });
      expect(res.level).toBe("L3");
    });

    it("classifies L4 deep architecture/security/migration prompts", () => {
      const res = classifyTaskGravity({
        body: {
          messages: Array.from({ length: 9 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "assistant",
            content: i === 8
              ? "Perform a full security audit and architecture migration plan for race condition and deadlock prevention.\n" + "a".repeat(1500)
              : "step",
          })),
          tools: Array.from({ length: 5 }, (_, i) => ({ type: "function", function: { name: `t${i}` } })),
        },
      });
      expect(res.level).toBe("L4");
    });

    it("honors explicit x-9r-gear header and modelMarker overrides", () => {
      const byHeader = classifyTaskGravity({
        body: { messages: [{ role: "user", content: "hi" }] },
        headers: { "x-9r-gear": "L4" },
      });
      expect(byHeader.level).toBe("L4");

      const byMarker = classifyTaskGravity({
        body: { messages: [{ role: "user", content: "hi" }] },
        modelMarker: "L3",
      });
      expect(byMarker.level).toBe("L3");
    });
  });

  describe("side-channel downshift and resolveSmartChoice bypass", () => {
    it("detects side-channel headers and small classification/title prompts", () => {
      expect(detectSideChannelDownshift({}, { "x-9r-side-channel": "heartbeat" })).toMatchObject({
        downshifted: true,
        targetLevel: "L0",
      });
      expect(detectSideChannelDownshift({}, { "x-9r-side-channel": "title" })).toMatchObject({
        downshifted: true,
        targetLevel: "L1",
      });
      expect(
        detectSideChannelDownshift({
          messages: [{ role: "user", content: "Generate a short title for this chat" }],
        })
      ).toMatchObject({
        downshifted: true,
        targetLevel: "L1",
      });
      expect(
        detectSideChannelDownshift({
          messages: [{ role: "user", content: "Generate a short title for this chat" }],
          tools: [{ type: "function", function: { name: "t1" } }],
        })
      ).toMatchObject({ downshifted: false, targetLevel: null });
    });

    it("overrides explicit gear header when side-channel downshift is requested", () => {
      const res = classifyTaskGravity({
        body: { messages: [{ role: "user", content: "ping" }] },
        headers: { "x-9r-gear": "L4", "x-9r-side-channel": "title" },
      });
      expect(res.downshifted).toBe(true);
      expect(res.level).toBe("L1");
    });

    it("skips upstream System One call in resolveSmartChoice when downshifted or L0", async () => {
      const models = ["cc/claude-opus-4", "cc/claude-haiku-4", "cx/gpt-5-mini"];
      const res = await resolveSmartChoice({
        body: { messages: [{ role: "user", content: "Generate a short title for this session" }] },
        models,
        headers: { "x-9r-side-channel": "title" },
      });
      expect(mockHandleSystemoneCore).not.toHaveBeenCalled();
      expect(res).toEqual({
        choice: "cc/claude-haiku-4",
        confidence: 0.95,
        probabilities: null,
        gearboxLevel: "L0",
        downshifted: true,
      });

      const l0Res = await resolveSmartChoice({
        body: { messages: [{ role: "user", content: "hi" }] },
        models,
      });
      expect(mockHandleSystemoneCore).not.toHaveBeenCalled();
      expect(l0Res.downshifted).toBe(true);
      expect(l0Res.choice).toBe("cc/claude-haiku-4");
    });
  });

  describe("auto-upshift session state", () => {
    it("bumps session gear on consecutive failures and resets on success", () => {
      const body = { messages: [{ role: "user", content: "Explain event loop phases briefly in plain words." }] };
      expect(classifyTaskGravity({ body, sessionId: "s1" }).level).toBe("L1");

      recordGearboxOutcome({ sessionId: "s1", success: false, errorType: "timeout" });
      expect(getGearboxUpshiftState("s1")?.upshiftSteps).toBe(1);
      expect(classifyTaskGravity({ body, sessionId: "s1" })).toMatchObject({ level: "L2", upshifted: true });

      recordGearboxOutcome({ sessionId: "s1", success: true, emptyOutput: true });
      expect(classifyTaskGravity({ body, sessionId: "s1" })).toMatchObject({ level: "L3", upshifted: true });

      recordGearboxOutcome({ sessionId: "s1", success: false });
      recordGearboxOutcome({ sessionId: "s1", success: false });
      expect(classifyTaskGravity({ body, sessionId: "s1" })).toMatchObject({ level: "L4", upshifted: true });

      recordGearboxOutcome({ sessionId: "s1", success: true, emptyOutput: false });
      expect(getGearboxUpshiftState("s1")).toBeNull();
      expect(classifyTaskGravity({ body, sessionId: "s1" })).toMatchObject({ level: "L1", upshifted: false });
    });

    it("expires upshift state after TTL", () => {
      const t0 = 1_000_000;
      recordGearboxOutcome({ sessionId: "s-ttl", success: false, now: t0 });
      expect(getGearboxUpshiftState("s-ttl", t0 + 1000)).not.toBeNull();
      expect(getGearboxUpshiftState("s-ttl", t0 + 31 * 60_000)).toBeNull();
    });
  });

  describe("selectGearboxModels & classifySmartGearboxFallback", () => {
    it("orders candidates by tier without dropping any model", () => {
      const models = ["cc/claude-opus-4", "cc/claude-sonnet-4", "cc/claude-haiku-4", "cx/gpt-5-mini"];
      expect(scoreModelTier("cc/claude-haiku-4")).toBe(1);
      expect(scoreModelTier("cc/claude-sonnet-4")).toBe(2);
      expect(scoreModelTier("cc/claude-opus-4")).toBe(4);

      const l1 = selectGearboxModels({ models, level: "L1" });
      expect(l1).toEqual(["cc/claude-haiku-4", "cx/gpt-5-mini", "cc/claude-opus-4", "cc/claude-sonnet-4"]);
      expect(l1).toHaveLength(models.length);

      const l2 = selectGearboxModels({ models, level: "L2" });
      expect(l2).toEqual(["cc/claude-sonnet-4", "cc/claude-opus-4", "cc/claude-haiku-4", "cx/gpt-5-mini"]);
      expect(l2).toHaveLength(models.length);

      const l4 = selectGearboxModels({ models, level: "L4" });
      expect(l4).toEqual(["cc/claude-opus-4", "cc/claude-sonnet-4", "cc/claude-haiku-4", "cx/gpt-5-mini"]);
      expect(l4).toHaveLength(models.length);
    });

    it("provides deterministic 0-ms fallback via classifySmartGearboxFallback", () => {
      const models = ["cc/claude-haiku-4", "cc/claude-opus-4"];
      const res = classifySmartGearboxFallback(
        { messages: [{ role: "user", content: "Refactor architecture and fix security audit deadlock.\n" + "x".repeat(4500) }] },
        models
      );
      expect(res.choice).toBe("cc/claude-opus-4");
      expect(res.orderedModels).toEqual(["cc/claude-opus-4", "cc/claude-haiku-4"]);
      expect(res.gravity.level).toBe("L4");
    });

    it("reorders combo candidates via gearMarker and auto-upshifts after empty failure", async () => {
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const tried = [];
      const res1 = await handleComboChat({
        body: { messages: [{ role: "user", content: "hi" }] },
        models: ["cc/claude-haiku-4", "cc/claude-opus-4"],
        gearMarker: "L4",
        comboName: "gear-test-combo",
        comboStrategy: "fallback",
        sessionId: "gear-combo-s1",
        log,
        handleSingleModel: async (_b, m) => {
          tried.push(m);
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(res1.ok).toBe(true);
      expect(tried).toEqual(["cc/claude-opus-4"]);

      const triedAfterFail = [];
      recordGearboxOutcome({ sessionId: "gear-combo-s2", success: false, emptyOutput: true });
      await handleComboChat({
        body: { messages: [{ role: "user", content: "Refactor concurrency architecture deadlock across workers.\n" + "x".repeat(1500) }] },
        models: ["cc/claude-haiku-4", "cc/claude-opus-4"],
        comboName: "gear-test-combo-2",
        comboStrategy: "fallback",
        sessionId: "gear-combo-s2",
        log,
        handleSingleModel: async (_b, m) => {
          triedAfterFail.push(m);
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(triedAfterFail[0]).toBe("cc/claude-opus-4");
    });
  });

  describe("Architect -> Mechanic phase routing", () => {
    it("maps x-9r-phase headers and multi-turn tool calls to phase roles and gear levels", () => {
      expect(detectTaskPhase({ headers: { "x-9r-phase": "architect" } })).toMatchObject({
        role: GEARBOX_PHASES.ARCHITECT,
        targetLevel: "L4",
      });
      expect(detectTaskPhase({ headers: { "x-9r-phase": "review" } })).toMatchObject({
        role: GEARBOX_PHASES.ARCHITECT,
        targetLevel: "L3",
      });
      expect(detectTaskPhase({ headers: { "x-9r-phase": "mechanic" } })).toMatchObject({
        role: GEARBOX_PHASES.MECHANIC,
        targetLevel: "L2",
      });
      expect(detectTaskPhase({ headers: { "x-9r-phase": "scout" } })).toMatchObject({
        role: GEARBOX_PHASES.SCOUT,
        targetLevel: "L1",
      });

      const mechanicTurn = classifyTaskGravity({
        body: {
          messages: [
            { role: "user", content: "Fix the typo in README" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "t1", name: "mcp__agent-board__file_patch", input: { path: "README.md" } }],
            },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
          ],
        },
      });
      expect(mechanicTurn).toMatchObject({ level: "L2", role: GEARBOX_PHASES.MECHANIC });

      const scoutTurn = classifyTaskGravity({
        body: {
          messages: [
            { role: "user", content: "Check files" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "t2", name: "mcp__agent-board__file_read", input: { path: "a.js" } }],
            },
          ],
        },
      });
      expect(scoutTurn).toMatchObject({ level: "L1", role: GEARBOX_PHASES.SCOUT, downshifted: true });
    });

    it("scopes smart-router stickiness by phase role for Architect -> Mechanic -> Review transitions", async () => {
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const models = ["cc/claude-opus-4", "cc/claude-sonnet-4", "cc/claude-haiku-4"];
      const picked = [];
      const resolveSmartChoice = async (reqBody) => ({
        choice: reqBody?.__prefer || "cc/claude-opus-4",
        confidence: 0.95,
      });

      await handleComboChat({
        body: { messages: [{ role: "user", content: "Design the architecture" }], __prefer: "cc/claude-opus-4" },
        headers: { "x-9r-phase": "architect" },
        models,
        comboName: "phase-combo",
        comboStrategy: "smart",
        smartPolicy: "strict",
        sessionId: "phase-sess-1",
        log,
        resolveSmartChoice,
        handleSingleModel: async (_b, m) => {
          picked.push(m);
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      await handleComboChat({
        body: { messages: [{ role: "user", content: "Patch file_ops" }], __prefer: "cc/claude-sonnet-4" },
        headers: { "x-9r-phase": "mechanic" },
        models,
        comboName: "phase-combo",
        comboStrategy: "smart",
        smartPolicy: "strict",
        sessionId: "phase-sess-1",
        log,
        resolveSmartChoice,
        handleSingleModel: async (_b, m) => {
          picked.push(m);
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      await handleComboChat({
        body: { messages: [{ role: "user", content: "Review diff" }] },
        headers: { "x-9r-phase": "review" },
        models,
        comboName: "phase-combo",
        comboStrategy: "smart",
        smartPolicy: "strict",
        sessionId: "phase-sess-1",
        log,
        resolveSmartChoice,
        handleSingleModel: async (_b, m) => {
          picked.push(m);
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      expect(picked).toEqual(["cc/claude-opus-4", "cc/claude-sonnet-4", "cc/claude-opus-4"]);
    });

    it("returns deterministic 0-ms choice from src resolveSmartChoice when x-9r-phase header is set", async () => {
      const models = ["cc/claude-opus-4", "cc/claude-sonnet-4", "cc/claude-haiku-4"];
      const res = await resolveSmartChoice({
        body: { messages: [{ role: "user", content: "Implement the patch" }] },
        models,
        headers: { "x-9r-phase": "mechanic" },
      });
      expect(mockHandleSystemoneCore).not.toHaveBeenCalled();
      expect(res).toEqual({
        choice: "cc/claude-sonnet-4",
        confidence: 0.9,
        probabilities: null,
        gearboxLevel: "L2",
        phaseRole: GEARBOX_PHASES.MECHANIC,
        downshifted: false,
      });
    });

    it("does not override non-gearbox combo order when x-9r-phase header is absent", async () => {
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const tried = [];
      await handleComboChat({
        body: {
          messages: [
            { role: "user", content: "Fix a typo" },
            { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.js" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
          ],
        },
        models: ["cc/claude-opus-4", "cc/claude-haiku-4"],
        comboName: "no-gearbox-phase-test",
        comboStrategy: "fallback",
        gearboxAuto: false,
        sessionId: "no-gearbox-s1",
        log,
        handleSingleModel: async (_b, m) => {
          tried.push(m);
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      expect(tried).toEqual(["cc/claude-opus-4"]);
    });
  });
});
