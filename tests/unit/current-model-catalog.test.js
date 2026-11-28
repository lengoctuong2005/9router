import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import registry from "../../open-sse/providers/registry/index.js";
import antigravity from "../../open-sse/providers/registry/antigravity.js";
import gemini from "../../open-sse/providers/registry/gemini.js";
import github from "../../open-sse/providers/registry/github.js";

const retiredFlash = /(?:^|\/)gemini-3\.[567]-flash(?:-|$)/;
const menu = readFileSync(new URL("../../cli/src/cli/menus/providers.js", import.meta.url), "utf8");
const menuIds = (alias) => [...(menu.match(new RegExp(`\\n  ${alias}: \\[([\\s\\S]*?)\\n  \\],`))?.[1] || "").matchAll(/id: "([^"]+)"/g)].map((match) => match[1]);

describe("current model catalog migration", () => {
  it("does not advertise retired Flash models in any static provider catalog", () => {
    const retired = registry.flatMap((provider) => (provider.models || [])
      .filter(({ id }) => retiredFlash.test(id)).map(({ id }) => `${provider.id}/${id}`));
    expect(retired).toEqual([]);
  });

  it("keeps the CLI Gemini menus on registered current models", () => {
    for (const [alias, provider] of [["ag", antigravity], ["gemini", gemini]]) {
      const ids = menuIds(alias);
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.some((id) => retiredFlash.test(id))).toBe(false);
      for (const id of ids) expect(provider.models.some((model) => model.id === id)).toBe(true);
      for (const family of ["neon", "hydrogen", "argon", "carbon"]) {
        expect(ids.some((id) => id.startsWith(`gemini-4-${family}`))).toBe(true);
      }
    }
  });

  it("aligns the CLI gh menu with registered GitHub chat models", () => {
    const providerModels = vm.runInNewContext(
      `${menu}\n;PROVIDER_MODELS`,
      { require: () => ({}), module: { exports: {} }, exports: {}, console, process, URL },
    );
    const ghIds = providerModels.gh.map((model) => model.id);
    const registryChatIds = github.models
      .filter((model) => model.kind !== "embedding")
      .map((model) => model.id);
    expect(ghIds).toEqual(registryChatIds);
  });
});
