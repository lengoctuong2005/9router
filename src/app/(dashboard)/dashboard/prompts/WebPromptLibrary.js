"use client";

import { useEffect, useRef, useState } from "react";

const favoritesKey = "9router.promptLibrary.favoriteIds";

function unwrapCatalogPrompt(text) {
  if (typeof text !== "string") return "";
  const match = text.match(/^<untrusted_content\b[^>]*>\n([\s\S]*?)\n<\/untrusted_content>$/);
  return match ? match[1] : text;
}

export default function WebPromptLibrary() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [dispositionFilter, setDispositionFilter] = useState("");
  const [archive, setArchive] = useState(null);
  const [archiveGroup, setArchiveGroup] = useState("");
  const [archiveError, setArchiveError] = useState("");
  const [rows, setRows] = useState(null);
  const [sources, setSources] = useState(null);
  const sourcesLoadedRef = useRef(false);
  const [coverage, setCoverage] = useState(null);
  const [facets, setFacets] = useState({ categories: [], sources: [], totalPrompts: 0 });
  const [selected, setSelected] = useState("");
  const [favorites, setFavorites] = useState([]);
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [copiedId, setCopiedId] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  function toggleLibrary(event) {
    const isOpen = event.currentTarget.open;
    setOpen(isOpen);
    if (isOpen) {
      setRows(null);
      setError("");
      try {
        const ids = JSON.parse(localStorage.getItem(favoritesKey) || "[]");
        if (Array.isArray(ids)) setFavorites(ids.filter((id) => typeof id === "string"));
      } catch {}
    }
  }

  function updateFilter(setter, value) {
    setRows(null);
    setError("");
    setSelected("");
    setter(value);
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const params = new URLSearchParams({
      view: sourcesLoadedRef.current ? "prompts" : "all",
      q: query,
      limit: "200",
    });
    if (sourceFilter) params.set("source", sourceFilter);
    if (categoryFilter) params.set("category", categoryFilter);
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/native-prompts/catalog?${params}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Catalog request failed: HTTP ${response.status}.`);
        const data = await response.json();
        if (!Array.isArray(data.prompts)) throw new Error("Invalid catalog response.");
        if (!controller.signal.aborted) {
          setRows(data.prompts);
          if (Array.isArray(data.sources)) {
            sourcesLoadedRef.current = true;
            setSources(data.sources);
          }
          if (data.coverage) setCoverage(data.coverage);
          if (data.facets) setFacets(data.facets);
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err.message);
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, sourceFilter, categoryFilter, attempt]);

  async function loadArchive(event) {
    if (!event.currentTarget.open || archive) return;
    setArchiveError("");
    try {
      const response = await fetch("/api/native-prompts/catalog?view=archive", { cache: "no-store" });
      if (!response.ok) throw new Error(`Archive request failed: HTTP ${response.status}.`);
      const data = await response.json();
      if (!Array.isArray(data.entries)) throw new Error("Invalid archive response.");
      setArchive(data.entries);
    } catch (err) {
      setArchiveError(err.message);
    }
  }

  const visible = (rows || []).filter((row) => !onlyFavorites || favorites.includes(row.id));
  const active = visible.find((row) => row.id === selected);
  const visibleSources = (sources || []).filter(
    (entry) => !dispositionFilter || entry.disposition === dispositionFilter
  );

  function toggleFavorite(id) {
    const next = favorites.includes(id) ? favorites.filter((k) => k !== id) : [...favorites, id];
    try {
      localStorage.setItem(favoritesKey, JSON.stringify(next));
      setFavorites(next);
    } catch {
      setError("Browser storage is unavailable. Favorite not saved.");
    }
  }

  async function copyPrompt(item) {
    try {
      await navigator.clipboard.writeText(unwrapCatalogPrompt(item.prompt));
      setCopiedId(item.id);
      setTimeout(() => {
        setCopiedId((current) => (current === item.id ? "" : current));
      }, 1500);
    } catch {
      setError("Clipboard access is unavailable.");
    }
  }

  return (
    <details className="rounded-[10px] border border-border bg-surface p-4" onToggle={toggleLibrary}>
      <summary className="cursor-pointer font-semibold text-text-main">Web prompt library</summary>
      {open && (
        <div className="mt-3 space-y-3">
          <p className="text-sm text-text-muted">
            Preview catalog text without sending it to a model. Favorites are saved in this browser.
            {coverage
              ? ` ${coverage.importedBodiesCount} imported from ${coverage.dispositionCounts?.imported || 0}/${coverage.totalSources} sources (${facets.totalPrompts} catalog prompts total).`
              : ""}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="search"
              aria-label="Search web prompts"
              value={query}
              onChange={(event) => updateFilter(setQuery, event.target.value)}
              placeholder="Search web prompts"
              className="rounded border border-border bg-bg px-2 py-1 text-sm text-text-main"
            />
            <select
              aria-label="Filter by catalog source"
              value={sourceFilter}
              onChange={(event) => updateFilter(setSourceFilter, event.target.value)}
              className="max-w-full rounded border border-border bg-bg px-2 py-1 text-sm text-text-main"
            >
              <option value="">All sources</option>
              {facets.sources.map((src) => (
                <option key={src} value={src}>
                  {src}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by catalog category"
              value={categoryFilter}
              onChange={(event) => updateFilter(setCategoryFilter, event.target.value)}
              className="max-w-full rounded border border-border bg-bg px-2 py-1 text-sm text-text-main"
            >
              <option value="">All categories</option>
              {facets.categories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={onlyFavorites}
                onChange={(event) => setOnlyFavorites(event.target.checked)}
              />
              Favorites in results
            </label>
          </div>
          {error && (
            <div role="alert">
              {error}{" "}
              <button
                type="button"
                className="underline"
                onClick={() => {
                  setRows(null);
                  setError("");
                  setAttempt(attempt + 1);
                }}
              >
                Retry
              </button>
            </div>
          )}
          {rows === null && !error && <p role="status">Loading catalog...</p>}
          {rows && (
            <>
              <p role="status" className="text-xs text-text-muted">
                {visible.length} shown{rows.length === 200 ? "; narrow your search for more results" : ""}.
              </p>
              <select
                aria-label="Choose a web prompt"
                value={active?.id || ""}
                onChange={(event) => setSelected(event.target.value)}
                className="max-w-full rounded border border-border bg-bg p-2 text-sm"
              >
                <option value="">Choose a prompt</option>
                {visible.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.title}
                    {row.truncated ? " (excerpt)" : ""}
                  </option>
                ))}
              </select>
            </>
          )}
          {active && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-3 text-sm text-text-muted">
                <span className="text-text-main font-medium">{active.source || active.category}</span>
                <span>{active.category}</span>
                {active.license && <span>{active.license}</span>}
                <span>{active.untrusted ? "Untrusted external content" : "Operator preset"}</span>
                {typeof active.sourceUrl === "string" && active.sourceUrl.startsWith("https://") && (
                  <a
                    href={active.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="underline"
                  >
                    Source
                  </a>
                )}
                <button
                  type="button"
                  className="underline text-text-main"
                  onClick={() => copyPrompt(active)}
                >
                  {copiedId === active.id ? "Copied" : "Copy prompt"}
                </button>
                <button
                  type="button"
                  className="underline text-text-main"
                  aria-pressed={favorites.includes(active.id)}
                  onClick={() => toggleFavorite(active.id)}
                >
                  {favorites.includes(active.id) ? "Remove favorite" : "Save favorite"}
                </button>
              </div>
              <pre
                className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-bg p-3 text-sm"
                tabIndex={0}
                aria-label="Prompt text"
              >
                {active.prompt}
              </pre>
            </div>
          )}
          <details className="border-t border-border pt-3" onToggle={loadArchive}>
            <summary className="cursor-pointer text-sm font-medium text-text-main">User prompt index</summary>
            <p className="mt-2 text-xs text-text-muted">
              File names and hashes only. Original prompt text remains in your source files.
            </p>
            {archiveError && <p role="alert" className="text-sm text-red-500">{archiveError} Close and reopen to retry.</p>}
            {archive && (
              <div className="mt-2 space-y-2">
                <label className="text-sm">
                  Model group{" "}
                  <select
                    value={archiveGroup}
                    onChange={(event) => setArchiveGroup(event.target.value)}
                    className="max-w-full rounded border border-border bg-bg px-2 py-1 text-sm text-text-main"
                  >
                    <option value="">All groups</option>
                    {[...new Set(archive.map((entry) => entry.group))].sort().map((group) => (
                      <option key={group} value={group}>{group}</option>
                    ))}
                  </select>
                </label>
                <ul className="max-h-64 space-y-2 overflow-auto text-sm">
                  {archive.filter((entry) => !archiveGroup || entry.group === archiveGroup).map((entry) => (
                    <li key={entry.id} className="border-b border-border pb-2">
                      <div className="font-medium text-text-main">{entry.title}</div>
                      <div className="text-xs text-text-muted">{entry.group} · {entry.relativePath}</div>
                      <div className="text-xs text-text-muted">
                        {entry.catalogId ? "Available in catalog" : "Index only; prompt not imported"}
                      </div>
                      <div className="break-all text-xs text-text-muted">SHA-256: {entry.sha256}</div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </details>
          {Array.isArray(sources) && sources.length > 0 && (
            <details className="border-t border-border pt-3">
              <summary className="cursor-pointer text-sm font-medium text-text-main">
                Source dispositions ({sources.length})
              </summary>
              <div className="mt-2 space-y-2">
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    aria-label="Filter by source disposition"
                    value={dispositionFilter}
                    onChange={(event) => setDispositionFilter(event.target.value)}
                    className="rounded border border-border bg-bg px-2 py-1 text-xs text-text-main"
                  >
                    <option value="">All dispositions</option>
                    <option value="imported">imported</option>
                    <option value="reference-only">reference-only</option>
                    <option value="excluded-leaked-system-prompts">excluded-leaked-system-prompts</option>
                    <option value="excluded-unsafe-corpus">excluded-unsafe-corpus</option>
                  </select>
                  <span className="text-xs text-text-muted">{visibleSources.length} sources</span>
                </div>
                <div className="max-h-64 overflow-auto space-y-1.5 text-xs">
                  {visibleSources.map((src) => (
                    <div
                      key={src.id}
                      className="flex flex-col gap-0.5 border-b border-border/50 pb-1.5"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-text-main">{src.id}</span>
                        <span className="text-text-muted">{src.disposition || src.status}</span>
                        <span className="text-text-muted">{src.verifiedLicense || src.license}</span>
                        {typeof src.importedCount === "number" && src.importedCount > 0 && (
                          <span className="text-text-main">{src.importedCount} imported</span>
                        )}
                      </div>
                      {src.reason && <p className="text-text-muted">{src.reason}</p>}
                    </div>
                  ))}
                </div>
              </div>
            </details>
          )}
        </div>
      )}
    </details>
  );
}
