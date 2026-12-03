import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import {
  CODILA_CATALOG_COLLECTIONS,
  EXTERNAL_SOURCES,
  formatUntrustedCatalogPrompt,
  getCatalogCoverageSummary,
  getCatalogFacets,
  getExternalPromptById,
  listExternalSources,
  queryExternalCatalog,
} from "@/lib/prompts/externalCatalog";
import { listOperatorPresets } from "@/lib/presets/operatorComboPresets";
import userArchive from "@/lib/prompts/catalog-data/user-archive.json";
import localUserPrompts from "@/lib/prompts/catalog-data/local-user-prompts.json";
import { computePromptSha256 } from "@/lib/prompts/importedCatalog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_VIEWS = new Set(["sources", "prompts", "presets", "archive", "all", ""]);

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, { requireWriteOrigin: false });
  if (!auth.ok) return auth.response;

  try {
    const url = new URL(request.url, "http://127.0.0.1");
    const view = url.searchParams.get("view") || "";
    if (!ALLOWED_VIEWS.has(view)) {
      return jsonResponse({ error: "Invalid view parameter" }, 400);
    }

    if (view === "archive") {
      return jsonResponse({
        entries: userArchive.map((entry) => {
          const prompt = localUserPrompts.find((item) => computePromptSha256(item.prompt) === entry.sha256);
          return { ...entry, catalogId: prompt && getExternalPromptById(prompt.id) ? prompt.id : null };
        }),
      }, 200);
    }

    const id = url.searchParams.get("id") || "";
    const wrapUntrusted =
      url.searchParams.get("wrapUntrusted") === "1" ||
      url.searchParams.get("wrapUntrusted") === "true";

    if (id) {
      const base = getExternalPromptById(id);
      if (!base) {
        return jsonResponse({ error: "Catalog prompt not found" }, 404);
      }
      const needsWrap = wrapUntrusted || base.untrusted === true;
      const prompt = needsWrap ? formatUntrustedCatalogPrompt(id) : base;
      if (needsWrap && (!prompt?.safe || !prompt?.wrappedPrompt)) {
        return jsonResponse({ error: "Catalog prompt failed security boundary validation" }, 500);
      }
      return jsonResponse({ prompt }, 200);
    }

    const q = url.searchParams.get("q") || "";
    const category = url.searchParams.get("category") || "";
    const source = url.searchParams.get("source") || "";
    const kind = url.searchParams.get("kind") || "";
    const status = url.searchParams.get("status") || "";
    const target = url.searchParams.get("target") || "";
    const disposition = url.searchParams.get("disposition") || "";
    const includeTruncatedParam = url.searchParams.get("includeTruncated");
    const includeTruncated =
      includeTruncatedParam === "0" || includeTruncatedParam === "false" ? false : true;
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;
    const coverage = getCatalogCoverageSummary(EXTERNAL_SOURCES);

    if (view === "sources") {
      return jsonResponse(
        {
          sources: listExternalSources({ kind, status, target, disposition }),
          coverage,
        },
        200
      );
    }

    const serializeCatalogPrompts = (items) =>
      items.map((item) => {
        if (!item?.untrusted) return item;
        const wrapped = formatUntrustedCatalogPrompt(item.id);
        if (!wrapped?.safe || !wrapped?.wrappedPrompt) {
          throw new Error(`Refusing unwrapped untrusted catalog prompt: ${item.id}`);
        }
        return {
          ...item,
          prompt: wrapped.wrappedPrompt,
        };
      });

    if (view === "prompts") {
      return jsonResponse(
        {
          prompts: serializeCatalogPrompts(
            queryExternalCatalog({ q, category, source, includeTruncated, limit })
          ),
          collections: CODILA_CATALOG_COLLECTIONS,
          facets: getCatalogFacets(),
          coverage,
        },
        200
      );
    }

    if (view === "presets") {
      return jsonResponse(
        { presets: listOperatorPresets({ category }) },
        200
      );
    }

    return jsonResponse(
      {
        sources: listExternalSources({ kind, status, target, disposition }),
        prompts: serializeCatalogPrompts(
          queryExternalCatalog({ q, category, source, includeTruncated, limit })
        ),
        collections: CODILA_CATALOG_COLLECTIONS,
        presets: listOperatorPresets({ category }),
        facets: getCatalogFacets(),
        coverage,
      },
      200
    );
  } catch {
    return jsonResponse({ error: "Failed to query external prompt catalog" }, 500);
  }
}
