import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  extractModelFamily,
  selectCrossFamilyReviewer,
  buildCrossFamilyReviewPrompt,
  scoreTournamentCandidate,
  runTournamentArbiter,
  handleFusionAgenticChat,
} from "../../open-sse/services/fusionAgentic.js";

const log = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-arbiter-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@9router.local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "9Router Test"], { cwd: dir, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "app.txt"), "base-line\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return dir;
}

describe("Gen-3 Tournament Arbiter & Cross-Family Review", () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  describe("extractModelFamily", () => {
    it("normalizes known model and provider families", () => {
      expect(extractModelFamily("anthropic/claude-sonnet-4")).toBe("claude");
      expect(extractModelFamily("cc/claude-opus-4-6")).toBe("claude");
      expect(extractModelFamily("openai/gpt-4o")).toBe("openai");
      expect(extractModelFamily("cx/codex")).toBe("openai");
      expect(extractModelFamily("o1-mini")).toBe("openai");
      expect(extractModelFamily("openai/o3-mini")).toBe("openai");
      expect(extractModelFamily("o4-mini")).toBe("openai");
      expect(extractModelFamily("google/gemini-2.5-pro")).toBe("gemini");
      expect(extractModelFamily("agy/gemini-2.5-flash")).toBe("gemini");
      expect(extractModelFamily("agy/claude-sonnet-4")).toBe("claude");
      expect(extractModelFamily("deepseek/deepseek-r1")).toBe("deepseek");
      expect(extractModelFamily("qwen/qwen2.5-coder-32b")).toBe("qwen");
      expect(extractModelFamily("meta-llama/llama-3.3-70b")).toBe("llama");
      expect(extractModelFamily("mistral/mistral-large")).toBe("mistral");
      expect(extractModelFamily("xai/grok-3")).toBe("xai");
      expect(extractModelFamily("minimax/minimax-m1")).toBe("minimax");
      expect(extractModelFamily("moonshot/kimi-k2")).toBe("kimi");
    });

    it("falls back to first prefix segment and avoids false positives", () => {
      expect(extractModelFamily("cohere/command-r")).toBe("cohere");
      expect(extractModelFamily("bedrock-titan")).toBe("bedrock");
      expect(extractModelFamily("foo1")).toBe("foo1");
      expect(extractModelFamily("")).toBe("");
      expect(extractModelFamily(null)).toBe("");
    });
  });

  describe("selectCrossFamilyReviewer", () => {
    it("picks first candidate outside author families or returns null", () => {
      expect(
        selectCrossFamilyReviewer(
          ["cc/claude-opus-4", "cx/gpt-5", "google/gemini-2.5-pro"],
          ["anthropic/claude-sonnet-4", "openai/gpt-4o"]
        )
      ).toBe("google/gemini-2.5-pro");

      expect(
        selectCrossFamilyReviewer(
          ["cc/claude-opus-4", "anthropic/claude-haiku"],
          ["agy/claude-sonnet-4"]
        )
      ).toBeNull();

      expect(selectCrossFamilyReviewer(["xai/grok-3"], [])).toBe("xai/grok-3");
      expect(selectCrossFamilyReviewer([], ["openai/gpt-4o"])).toBeNull();
    });
  });

  describe("buildCrossFamilyReviewPrompt", () => {
    it("isolates git diff and strips author reasoning blocks", () => {
      const dirtyDiff = [
        "<thinking>Internal author chain of thought that should vanish</thinking>",
        "diff --git a/app.txt b/app.txt",
        "--- a/app.txt",
        "+++ b/app.txt",
        "@@ -1 +1 @@",
        "-base-line",
        "+fixed-line",
      ].join("\n");

      const prompt = buildCrossFamilyReviewPrompt(
        dirtyDiff,
        "<reasoning>hidden step</reasoning>Fix greeting"
      );

      expect(prompt).toContain("```diff");
      expect(prompt).toContain("+fixed-line");
      expect(prompt).toContain("Task context: Fix greeting");
      expect(prompt).not.toContain("Internal author chain of thought");
      expect(prompt).not.toContain("hidden step");
      expect(prompt).not.toContain("<thinking>");
    });
  });

  describe("scoreTournamentCandidate", () => {
    it("computes deterministic weighted score with testPassed dominant", () => {
      expect(
        scoreTournamentCandidate({
          testPassed: true,
          lintPassed: true,
          ok: true,
          diffLines: 10,
          diffFiles: 2,
        })
      ).toBe(11095);

      expect(
        scoreTournamentCandidate({
          testPassed: false,
          lintPassed: true,
          ok: true,
          diffLines: 0,
          diffFiles: 0,
        })
      ).toBe(1100);

      expect(scoreTournamentCandidate()).toBe(1100);

      const passingLarge = scoreTournamentCandidate({
        testPassed: true,
        lintPassed: false,
        ok: true,
        diffLines: 500,
        diffFiles: 10,
      });
      const failingTiny = scoreTournamentCandidate({
        testPassed: false,
        lintPassed: true,
        ok: true,
        diffLines: 1,
        diffFiles: 1,
      });
      expect(passingLarge).toBeGreaterThan(failingTiny);
    });
  });

  describe("runTournamentArbiter", () => {
    it("ranks candidates via injected runner and refuses to apply when tests fail", async () => {
      const repoRoot = createTempGitRepo();
      tempDirs.push(repoRoot);

      const diffA = [
        "diff --git a/app.txt b/app.txt",
        "--- a/app.txt",
        "+++ b/app.txt",
        "@@ -1 +1 @@",
        "-base-line",
        "+candidate-a",
      ].join("\n");
      const diffB = [
        "diff --git a/app.txt b/app.txt",
        "--- a/app.txt",
        "+++ b/app.txt",
        "@@ -1 +1 @@",
        "-base-line",
        "+candidate-b",
      ].join("\n");

      const runner = async (_cmd, { candidate, kind }) => {
        if (kind === "verify") return { passed: false };
        if (kind === "lint") return { passed: candidate.model === "m-lint-ok" };
        return false;
      };

      const res = await runTournamentArbiter({
        candidates: [
          { model: "m-lint-fail", diff: diffA },
          { model: "m-lint-ok", diff: diffB },
        ],
        verifyCommand: "npm test",
        lintCommand: "npm run lint",
        runner,
        repoRoot,
        applyWinner: true,
      });

      expect(res.winner.model).toBe("m-lint-ok");
      expect(res.winner.testPassed).toBe(false);
      expect(res.applied).toBe(false);
      expect(res.reason).toBe("tests_failed");
      expect(fs.readFileSync(path.join(repoRoot, "app.txt"), "utf8")).toBe("base-line\n");
    });

    it("uses execFile fallback when runner is omitted and applies winning patch onto repoRoot", async () => {
      const repoRoot = createTempGitRepo();
      const wtPass = fs.mkdtempSync(path.join(os.tmpdir(), "9r-wt-pass-"));
      const wtFail = fs.mkdtempSync(path.join(os.tmpdir(), "9r-wt-fail-"));
      tempDirs.push(repoRoot, wtPass, wtFail);

      execFileSync("git", ["worktree", "add", "--detach", wtPass, "HEAD"], { cwd: repoRoot, stdio: "pipe" });
      execFileSync("git", ["worktree", "add", "--detach", wtFail, "HEAD"], { cwd: repoRoot, stdio: "pipe" });

      fs.writeFileSync(path.join(wtFail, "app.txt"), "broken-change\n", "utf8");
      fs.writeFileSync(path.join(wtPass, "app.txt"), "verified-change\n", "utf8");
      fs.writeFileSync(path.join(wtFail, "check.cjs"), "process.exit(1);\n", "utf8");
      fs.writeFileSync(path.join(wtPass, "check.cjs"), "process.exit(0);\n", "utf8");

      const res = await runTournamentArbiter({
        candidates: [
          { model: "openai/gpt-4o", worktreePath: wtFail },
          { model: "anthropic/claude-sonnet-4", worktreePath: wtPass },
        ],
        verifyCommand: "node check.cjs",
        repoRoot,
        applyWinner: true,
      });

      expect(res.winner.model).toBe("anthropic/claude-sonnet-4");
      expect(res.winner.testPassed).toBe(true);
      expect(res.applied).toBe(true);
      expect(res.reason).toBe("applied");
      expect(fs.readFileSync(path.join(repoRoot, "app.txt"), "utf8")).toBe("verified-change\n");

      execFileSync("git", ["worktree", "remove", "--force", wtPass], { cwd: repoRoot, stdio: "pipe" });
      execFileSync("git", ["worktree", "remove", "--force", wtFail], { cwd: repoRoot, stdio: "pipe" });
    });

    it("refuses to apply when winner diff is empty", async () => {
      const repoRoot = createTempGitRepo();
      tempDirs.push(repoRoot);

      const res = await runTournamentArbiter({
        candidates: [{ model: "m1", diff: "   " }],
        verifyCommand: "test",
        runner: async () => true,
        repoRoot,
        applyWinner: true,
      });

      expect(res.applied).toBe(false);
      expect(res.reason).toBe("empty_diff");
    });
  });

  describe("handleFusionAgenticChat arbiter integration", () => {
    it("verifies worktree candidates, applies winner, and selects cross-family reviewer", async () => {
      const repoRoot = createTempGitRepo();
      const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "9r-wt-arb-"));
      tempDirs.push(repoRoot, wtBase);

      let judgeModelSeen = null;
      let judgePromptSeen = "";

      const res = await handleFusionAgenticChat({
        body: { messages: [{ role: "user", content: "Update app.txt" }], stream: false },
        models: ["openai/gpt-4o", "anthropic/claude-sonnet-4"],
        repoRoot,
        worktreeBaseDir: wtBase,
        log,
        tuning: {
          arbiter: {
            verifyCommand: "verify-app",
            applyWinner: true,
            crossFamilyReview: true,
            context: "Update greeting safely",
            runner: async (_cmd, { cwd }) => {
              const content = fs.readFileSync(path.join(cwd, "app.txt"), "utf8");
              return { passed: content.includes("winning-edit") };
            },
          },
        },
        handleSingleModel: async (reqBody, model, isPanel, meta) => {
          if (isPanel) {
            const val = model.includes("claude") ? "winning-edit" : "losing-edit";
            fs.writeFileSync(path.join(meta.worktreePath, "app.txt"), `${val}\n`, "utf8");
            return jsonResponse({
              choices: [{ message: { content: `<thinking>secret</thinking>${val}` } }],
            });
          }
          judgeModelSeen = model;
          judgePromptSeen = reqBody.messages[reqBody.messages.length - 1].content;
          return jsonResponse({
            choices: [{ message: { content: "Cross-family LGTM" } }],
          });
        },
      });

      expect(res.ok).toBe(true);
      const data = await res.json();
      expect(data.choices[0].message.content).toBe("Cross-family LGTM");
      expect(judgeModelSeen).toBe("openai/gpt-4o");
      expect(judgePromptSeen).toContain("```diff");
      expect(judgePromptSeen).toContain("+winning-edit");
      expect(judgePromptSeen).not.toContain("losing-edit");
      expect(judgePromptSeen).not.toContain("secret");
      expect(fs.readFileSync(path.join(repoRoot, "app.txt"), "utf8")).toBe("winning-edit\n");
    });
  });
});
