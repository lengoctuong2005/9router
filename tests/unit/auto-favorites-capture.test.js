import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getFavoritesDualScope,
  invalidateKnowledgeCache,
  routePromptContext,
} from "../../src/lib/knowledge/knowledgeBroker.js";

describe("auto-favorites-capture", () => {
  let tmpDir;
  let projectDir;
  let globalFavPath;
  let projectFavPath;
  let env;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-fav-test-"));
    projectDir = path.join(tmpDir, "project");
    const geminiRoot = path.join(tmpDir, ".gemini");
    const claudeRoot = path.join(tmpDir, ".claude");
    const routerDataDir = path.join(tmpDir, ".9router");
    const vaultDir = path.join(geminiRoot, "memory", "vault");

    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(claudeRoot, { recursive: true });
    fs.mkdirSync(routerDataDir, { recursive: true });

    globalFavPath = path.join(geminiRoot, "FAVORITES.md");
    projectFavPath = path.join(projectDir, "FAVORITES.md");

    env = {
      ...process.env,
      HOME: tmpDir,
      NATIVE_CONTROL_HOME: tmpDir,
      GEMINI_ROOT: geminiRoot,
      AG_ROOT: geminiRoot,
      CLAUDE_ROOT: claudeRoot,
      CLAUDE_CONFIG_DIR: claudeRoot,
      DATA_DIR: routerDataDir,
      ANTIGRAVITY_DB_PATH: path.join(vaultDir, "antigravity.db"),
      FAVORITES_ALLOW_TEST_CAPTURE: "1",
    };

    invalidateKnowledgeCache();
  });

  afterAll(() => {
    invalidateKnowledgeCache();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-captures a Vietnamese DISLIKE prompt into project scope and directives", () => {
    const prompt = "tôi ghét màu tím gradient lòe loẹt trong giao diện";

    const res = routePromptContext({
      sessionId: "cap-dislike",
      prompt,
      cwd: projectDir,
      ephemeral: false,
      env,
    });

    expect(res.skipped).toBe(false);
    expect(res.injected).toContain("[user-preference-signal]");
    expect(res.injected).toContain("FAVORITES ACK MANDATE");
    expect(res.injected).toContain("AVOID");

    const dual = getFavoritesDualScope(projectDir, env);
    const pref = dual.merged.find(
      (item) =>
        item.category === "anti_pattern" &&
        String(item.key || "").includes("avoid_mau_tim_gradient_loe")
    );
    expect(pref).toBeDefined();
    expect(pref.scope).toBe("project");

    const directive = dual.directives.find(
      (d) =>
        d.polarity === "avoid" &&
        String(d.text || "").toLowerCase().includes("gradient")
    );
    expect(directive).toBeDefined();
    expect(directive.polarity).toBe("avoid");
  });

  it("auto-captures a Vietnamese LIKE prompt with global marker into global FAVORITES.md", () => {
    const prompt = "tôi thích viết hook bằng Rust thuần std cho mọi project";

    const res = routePromptContext({
      sessionId: "cap-like",
      prompt,
      cwd: projectDir,
      ephemeral: false,
      env,
    });

    expect(res.skipped).toBe(false);
    expect(res.injected).toContain("[user-preference-signal]");
    expect(res.injected).toContain("global/");
    expect(fs.existsSync(globalFavPath)).toBe(true);

    const globalMd = fs.readFileSync(globalFavPath, "utf8");
    expect(globalMd.toLowerCase()).toContain("rust");

    const dual = getFavoritesDualScope(projectDir, env);
    const globalPref = dual.merged.find(
      (item) =>
        item.scope === "global" &&
        `${item.key} ${item.value}`.toLowerCase().includes("rust")
    );
    expect(globalPref).toBeDefined();
  });

  it("blocks secret patterns and writes nothing to FAVORITES.md", () => {
    const projectBefore = fs.existsSync(projectFavPath)
      ? fs.readFileSync(projectFavPath, "utf8")
      : null;
    const globalBefore = fs.existsSync(globalFavPath)
      ? fs.readFileSync(globalFavPath, "utf8")
      : null;
    const secretPrompt = "tôi thích dùng token sk-proj-abcdefghijklmnopqrstuvwxyz123456";

    const res = routePromptContext({
      sessionId: "cap-secret",
      prompt: secretPrompt,
      cwd: projectDir,
      ephemeral: false,
      env,
    });

    expect(res.injected).toContain("[BLOCK: Secret pattern detected in preference");

    const projectAfter = fs.existsSync(projectFavPath)
      ? fs.readFileSync(projectFavPath, "utf8")
      : null;
    const globalAfter = fs.existsSync(globalFavPath)
      ? fs.readFileSync(globalFavPath, "utf8")
      : null;

    expect(projectAfter).toBe(projectBefore);
    expect(globalAfter).toBe(globalBefore);
    expect(projectAfter || "").not.toContain("sk-proj-");
    expect(globalAfter || "").not.toContain("sk-proj-");
  });

  it("recalls active likes and dislikes on subsequent matching prompts and isolates project scope", () => {
    const res = routePromptContext({
      sessionId: "recall-sess",
      prompt: "Thiết kế lại giao diện gradient cho trang chủ",
      cwd: projectDir,
      ephemeral: false,
      env,
    });

    expect(res.skipped).toBe(false);
    expect(res.injected).toContain('<untrusted_context source="user-favorite">');
    expect(res.injected).toContain("AVOID");
    expect(res.injected.toLowerCase()).toContain("gradient");

    const otherProjectDir = path.join(tmpDir, "other-project");
    fs.mkdirSync(otherProjectDir, { recursive: true });
    const isolatedRes = routePromptContext({
      sessionId: "recall-other-proj",
      prompt: "Thiết kế lại giao diện gradient cho trang chủ",
      cwd: otherProjectDir,
      ephemeral: false,
      env,
    });
    expect(isolatedRes.injected).not.toContain("avoid_mau_tim_gradient_loe");
  });

  it("captures dislike clause from a multi-sentence prompt ending with a question without self-recall collision", () => {
    const res = routePromptContext({
      sessionId: "multi-sentence-cap",
      prompt: "Tôi ghét dùng popup modal rối mắt. Bạn sửa lại trang cài đặt giúp tôi được không?",
      cwd: projectDir,
      ephemeral: false,
      env,
    });

    expect(res.skipped).toBe(false);
    expect(res.injected).toContain("[user-preference-signal]");
    expect(res.injected).toContain("FAVORITES ACK MANDATE");
    expect(res.injected).not.toContain('<untrusted_context source="user-favorite">');
  });
});
