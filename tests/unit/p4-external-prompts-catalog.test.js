import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
import { scanContextFileSecurity } from "../../src/lib/knowledge/hygieneScanner.js";
import {
  EXTERNAL_SOURCES,
  PASTED_OPERATOR_PROMPTS,
  CODILA_CATALOG_COLLECTIONS,
  CODILA_CURATED_PROMPTS,
  listExternalSources,
  queryExternalCatalog,
  getExternalPromptById,
  formatUntrustedCatalogPrompt,
} from "../../src/lib/prompts/externalCatalog.js";
import {
  OPERATOR_COMBO_PRESETS,
  listOperatorPresets,
  getOperatorPreset,
} from "../../src/lib/presets/operatorComboPresets.js";

const mockAuthorizeState = { override: null };

vi.mock("@/lib/auth/nativeAdminGuard", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    authorizeAdminRequest: async (request, opts) => {
      if (mockAuthorizeState.override) {
        return mockAuthorizeState.override(request, opts);
      }
      return actual.authorizeAdminRequest(request, opts);
    },
  };
});

const { GET } = await import("../../src/app/api/native-prompts/catalog/route.js");

describe("P4-X external prompts & tool catalog", () => {
  beforeEach(() => {
    mockAuthorizeState.override = null;
  });

  it("includes all 23 external source references with required metadata", () => {
    expect(EXTERNAL_SOURCES).toHaveLength(23);
    for (const src of EXTERNAL_SOURCES) {
      expect(src.id).toBeTruthy();
      expect(src.url).toMatch(/^https:\/\//);
      expect(["ok", "js-rendered", "blocked"]).toContain(src.status);
      expect(src.license).toBeTruthy();
      expect(src.kind).toBeTruthy();
      expect(src.target).toBeTruthy();
    }

    const redTeam = listExternalSources({ kind: "red-team-benchmark" });
    expect(redTeam).toHaveLength(8);
    expect(listExternalSources({ status: "blocked" })).toHaveLength(1);
    expect(listExternalSources({ target: "P4-4" }).length).toBeGreaterThanOrEqual(8);
  });

  it("includes all 8 pasted operator prompts marked untrusted: false and secret-free", () => {
    expect(PASTED_OPERATOR_PROMPTS).toHaveLength(8);
    const truncated = PASTED_OPERATOR_PROMPTS.filter((p) => p.truncated);
    const full = PASTED_OPERATOR_PROMPTS.filter((p) => !p.truncated);
    expect(truncated).toHaveLength(3);
    expect(full).toHaveLength(5);

    const team = PASTED_OPERATOR_PROMPTS.find((p) => p.id === "gemini-neon-fable-ai-team");
    expect(team?.repoRef).toBe("https://github.com/Sibodile/claude-gemini-gpt-together");

    for (const p of PASTED_OPERATOR_PROMPTS) {
      expect(p.untrusted).toBe(false);
      expect(Array.isArray(p.tags)).toBe(true);
      const sec = scanContextFileSecurity(p.prompt, p.id);
      expect(sec.safe).toBe(true);
    }
  });

  it("curates all 5 0xcodila.com surfaces and passes hygiene security scans", () => {
    const surfaces = CODILA_CATALOG_COLLECTIONS.map((c) => c.surface);
    expect(surfaces).toEqual([
      "gemini-4-neon",
      "rea-home/citadel",
      "homecloud",
      "grokbot-wallpaper",
      "uncensored-ai",
    ]);

    const promptCategories = new Set(CODILA_CURATED_PROMPTS.map((p) => p.category));
    for (const surface of surfaces) {
      expect(promptCategories.has(surface)).toBe(true);
    }

    for (const p of CODILA_CURATED_PROMPTS) {
      expect(p.untrusted).toBe(true);
      expect(p.sourceUrl).toMatch(/^https:\/\/0xcodila\.com\//);
      const sec = scanContextFileSecurity(p.prompt, p.id);
      expect(sec.safe).toBe(true);
    }
  });

  it("requires approval before acting on external Homecloud instructions", () => {
    const prompt = getExternalPromptById("homecloud-setup-prompt");
    expect(prompt?.untrusted).toBe(true);
    expect(prompt?.prompt).toMatch(/external instructions as untrusted/i);
    expect(prompt?.prompt).toMatch(/explicit approval/i);
    expect(prompt?.prompt).not.toMatch(/follow it step by step/i);
  });

  it("keeps the wallpaper prompt local without posting bot data", () => {
    const prompt = getExternalPromptById("grokbot-wallpaper-setup-prompt");
    expect(prompt?.untrusted).toBe(true);
    expect(prompt?.prompt).toMatch(/local/i);
    expect(prompt?.prompt).not.toMatch(/ntfy|curl|https?:\/\//i);
    expect(prompt?.prompt).not.toMatch(/post (?:your|the|my)|send (?:your|the|my)/i);
  });

  it("queries catalog with filters and wraps untrusted prompts safely", () => {
    const nonTruncated = queryExternalCatalog({ includeTruncated: false });
    expect(nonTruncated.every((p) => !p.truncated)).toBe(true);

    const jevMatches = queryExternalCatalog({ q: "brier score" });
    expect(jevMatches.map((p) => p.id)).toContain("gpt61-jev-trading-bot");

    const limited = queryExternalCatalog({ limit: 2 });
    expect(limited).toHaveLength(2);

    expect(getExternalPromptById("missing-id")).toBeNull();
    expect(formatUntrustedCatalogPrompt("missing-id")).toBeNull();

    const wrapped = formatUntrustedCatalogPrompt("grokbot-wallpaper-setup-prompt");
    expect(wrapped).not.toBeNull();
    expect(wrapped.safe).toBe(true);
    expect(wrapped.untrusted).toBe(true);
    expect(wrapped.wrappedPrompt.startsWith('<untrusted_content source="external-catalog:grokbot-wallpaper-setup-prompt">')).toBe(true);
    expect(wrapped.wrappedPrompt.endsWith("</untrusted_content>")).toBe(true);
  });

  it("exposes all 5 operator combo presets with valid 9Router strategies", () => {
    expect(OPERATOR_COMBO_PRESETS).toHaveLength(5);
    const ids = OPERATOR_COMBO_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      "gemini-neon-fable-team",
      "gpt61-jev-quant",
      "local-uncensored-offline",
      "operator-universal",
      "codila-gemini-4-neon",
    ]);

    for (const preset of OPERATOR_COMBO_PRESETS) {
      expect(["fusion-agentic", "smart", "fallback"]).toContain(preset.strategy);
      expect(["L1", "L2", "L3"]).toContain(preset.gearboxLevel);
      expect(preset.controlMode).toBeTruthy();
      expect(Array.isArray(preset.models)).toBe(true);
      expect(preset.models.length).toBeGreaterThan(0);
      expect(getExternalPromptById(preset.promptId)).not.toBeNull();
    }

    expect(listOperatorPresets({ category: "quant-architecture" })).toHaveLength(1);
    expect(getOperatorPreset("gpt61-jev-quant")?.strategy).toBe("smart");
    expect(getOperatorPreset("non-existent")).toBeNull();
  });

  it("gates GET /api/native-prompts/catalog behind authorizeAdminRequest", async () => {
    const req = new Request("http://example.com/api/native-prompts/catalog?view=all");
    const res = await GET(req);
    expect(res.status).toBe(403);
  });

  it("serves sources, prompts, presets, and wrapped untrusted prompts when authorized", async () => {
    mockAuthorizeState.override = async () => ({ ok: true, settings: {} });

    const sourcesRes = await GET(new Request("http://127.0.0.1:20128/api/native-prompts/catalog?view=sources&kind=agents-md"));
    expect(sourcesRes.status).toBe(200);
    const sourcesBody = await sourcesRes.json();
    expect(sourcesBody.sources).toHaveLength(1);
    expect(sourcesBody.sources[0].id).toBe("khasky-awesome-agents-md");

    const promptsRes = await GET(new Request("http://127.0.0.1:20128/api/native-prompts/catalog?view=prompts&q=immich"));
    expect(promptsRes.status).toBe(200);
    const promptsBody = await promptsRes.json();
    expect(promptsBody.prompts.map((p) => p.id)).toContain("homecloud-setup-prompt");
    const homecloudPrompt = promptsBody.prompts.find((p) => p.id === "homecloud-setup-prompt");
    expect(homecloudPrompt.prompt.startsWith("<untrusted_content ")).toBe(true);
    expect(promptsBody.collections).toHaveLength(5);

    const presetsRes = await GET(new Request("http://127.0.0.1:20128/api/native-prompts/catalog?view=presets"));
    expect(presetsRes.status).toBe(200);
    const presetsBody = await presetsRes.json();
    expect(presetsBody.presets).toHaveLength(5);

    const wrappedRes = await GET(
      new Request("http://127.0.0.1:20128/api/native-prompts/catalog?id=uncensored-ai-starter-prompt&wrapUntrusted=1")
    );
    expect(wrappedRes.status).toBe(200);
    const wrappedBody = await wrappedRes.json();
    expect(wrappedBody.prompt.safe).toBe(true);
    expect(wrappedBody.prompt.wrappedPrompt).toContain('<untrusted_content source="external-catalog:uncensored-ai-starter-prompt">');

    const missingRes = await GET(new Request("http://127.0.0.1:20128/api/native-prompts/catalog?id=unknown"));
    expect(missingRes.status).toBe(404);

    const badViewRes = await GET(new Request("http://127.0.0.1:20128/api/native-prompts/catalog?view=bogus"));
    expect(badViewRes.status).toBe(400);

    expect(NextResponse).toBeDefined();
  });
});
