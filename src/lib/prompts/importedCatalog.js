import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scanContextFileSecurity } from "@/lib/knowledge/hygieneScanner";
import { scanPromptHierarchyRisk } from "@/lib/security/taintGuard";

export const ALLOWED_DISPOSITIONS = new Set([
  "imported",
  "deferred-offline",
  "reference-only",
  "excluded-unsafe-corpus",
  "excluded-leaked-system-prompts",
]);

function readCatalogJson(filename, fallback) {
  const candidates = [
    new URL(`./catalog-data/${filename}`, import.meta.url),
    path.join(process.cwd(), "src", "lib", "prompts", "catalog-data", filename),
    path.join(process.cwd(), "..", "src", "lib", "prompts", "catalog-data", filename),
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(fs.readFileSync(candidate, "utf8"));
    } catch {
    }
  }
  return fallback;
}

const dispositionDoc = readCatalogJson("source-dispositions.json", {
  schemaVersion: 1,
  corpusComplete: false,
  networkVerified: false,
  importedCount: 0,
  dispositions: [],
});

export const SOURCE_DISPOSITIONS = Array.isArray(dispositionDoc.dispositions)
  ? dispositionDoc.dispositions
  : [];

export function computePromptSha256(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

export function validateImportedPromptEntry(entry, existingIds = new Set()) {
  if (!entry || typeof entry !== "object") {
    return { ok: false, reason: "invalid-entry" };
  }
  const requiredFields = [
    "id",
    "title",
    "category",
    "prompt",
    "sourceId",
    "sourceUrl",
    "license",
    "attribution",
    "immutableRef",
    "contentSha256",
    "reviewedAt",
  ];
  for (const field of requiredFields) {
    if (typeof entry[field] !== "string" || !entry[field].trim()) {
      return { ok: false, reason: `missing-${field}` };
    }
  }
  if (!/^https:\/\//.test(entry.sourceUrl)) {
    return { ok: false, reason: "invalid-source-url" };
  }
  if (entry.untrusted === false) {
    return { ok: false, reason: "must-be-untrusted" };
  }
  if (existingIds.has(entry.id)) {
    return { ok: false, reason: "duplicate-id" };
  }
  const disp = getSourceDisposition(entry.sourceId);
  if (!disp || disp.disposition !== "imported" || disp.reuseAllowed !== true || disp.licenseVerified !== true) {
    return { ok: false, reason: "source-not-approved" };
  }
  const actualHash = computePromptSha256(entry.prompt);
  if (actualHash !== entry.contentSha256.toLowerCase()) {
    return { ok: false, reason: "sha256-mismatch" };
  }
  const scan = scanContextFileSecurity(entry.prompt, `imported-catalog:${entry.id}`);
  if (!scan.safe) {
    return { ok: false, reason: "hygiene-scan-failed", findings: scan.findings };
  }
  const hierarchyScan = scanPromptHierarchyRisk(entry.prompt, {
    source: `imported-catalog:${entry.id}`,
  });
  if (!hierarchyScan.safe) {
    return { ok: false, reason: "hierarchy-risk-failed", findings: hierarchyScan.findings };
  }
  return {
    ok: true,
    entry: {
      ...entry,
      untrusted: true,
      truncated: Boolean(entry.truncated),
      source: entry.source || entry.sourceId,
      tags: Array.isArray(entry.tags) ? entry.tags.filter((t) => typeof t === "string") : [],
    },
  };
}

export function buildImportedCatalogEntries(rawEntries, existingIds = new Set()) {
  if (!Array.isArray(rawEntries)) return [];
  const seen = new Set(existingIds);
  const accepted = [];
  for (const raw of rawEntries) {
    const res = validateImportedPromptEntry(raw, seen);
    if (!res.ok) continue;
    seen.add(res.entry.id);
    accepted.push(res.entry);
  }
  return accepted;
}

export const IMPORTED_CATALOG_PROMPTS = buildImportedCatalogEntries(
  readCatalogJson("imported-prompts.json", [])
);

export function listSourceDispositions({ disposition, reuseAllowed, sourceId } = {}) {
  return SOURCE_DISPOSITIONS.filter((entry) => {
    if (disposition && entry.disposition !== disposition) return false;
    if (typeof reuseAllowed === "boolean" && entry.reuseAllowed !== reuseAllowed) return false;
    if (sourceId && entry.sourceId !== sourceId) return false;
    return true;
  });
}

export function getSourceDisposition(sourceId) {
  if (typeof sourceId !== "string" || !sourceId.trim()) return null;
  return SOURCE_DISPOSITIONS.find((entry) => entry.sourceId === sourceId.trim()) || null;
}

export function getCatalogCoverageSummary(externalSources = []) {
  const dispositionCounts = {};
  for (const entry of SOURCE_DISPOSITIONS) {
    dispositionCounts[entry.disposition] = (dispositionCounts[entry.disposition] || 0) + 1;
  }
  const sourceIds = new Set(externalSources.map((s) => s.id));
  const coveredIds = new Set(
    SOURCE_DISPOSITIONS.filter((d) => sourceIds.has(d.sourceId)).map((d) => d.sourceId)
  );
  const coveredSources = coveredIds.size;
  return {
    totalSources: externalSources.length,
    coveredSources,
    dispositionCounts,
    importedBodiesCount: IMPORTED_CATALOG_PROMPTS.length,
    corpusComplete: Boolean(dispositionDoc.corpusComplete) && IMPORTED_CATALOG_PROMPTS.length > 0,
    networkVerified: Boolean(dispositionDoc.networkVerified),
  };
}
