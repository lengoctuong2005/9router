"use client";

import { useEffect, useState } from "react";

const favoritesKey = "9router.promptLibrary.favoriteIds";

export default function WebPromptLibrary() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState(null);
  const [selected, setSelected] = useState("");
  const [favorites, setFavorites] = useState([]);
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  function toggleLibrary(event) {
    setOpen(event.currentTarget.open);
    if (event.currentTarget.open) {
      setRows(null);
      setError("");
      try {
        const ids = JSON.parse(localStorage.getItem(favoritesKey) || "[]");
        if (Array.isArray(ids)) setFavorites(ids.filter((id) => typeof id === "string"));
      } catch {}
    }
  }

  function changeQuery(value) {
    setRows(null);
    setError("");
    setSelected("");
    setQuery(value);
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ view: "prompts", q: query, limit: "50" });
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/native-prompts/catalog?${params}`, {
          cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Catalog request failed: HTTP ${response.status}.`);
        const data = await response.json();
        if (!Array.isArray(data.prompts)) throw new Error("Invalid catalog response.");
        if (!controller.signal.aborted) setRows(data.prompts);
      } catch (err) {
        if (!controller.signal.aborted) setError(err.message);
      }
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, query, attempt]);

  const visible = (rows || []).filter((row) => !onlyFavorites || favorites.includes(row.id));
  const active = visible.find((row) => row.id === selected);
  function toggleFavorite(id) {
    const next = favorites.includes(id) ? favorites.filter((k) => k !== id) : [...favorites, id];
    try {
      localStorage.setItem(favoritesKey, JSON.stringify(next));
      setFavorites(next);
    } catch { setError("Browser storage is unavailable. Favorite not saved."); }
  }

  return <details className="rounded-[10px] border border-border bg-surface p-4" onToggle={toggleLibrary}>
    <summary className="cursor-pointer font-semibold text-text-main">Web prompt library</summary>
    {open && <div className="mt-3 space-y-3">
      <p className="text-sm text-text-muted">Preview catalog text without sending it to a model. Favorites are saved in this browser.</p>
      <div className="flex flex-wrap items-center gap-3">
        <input type="search" aria-label="Search web prompts" value={query} onChange={(event) => changeQuery(event.target.value)} placeholder="Search web prompts" className="rounded border border-border bg-bg px-2 py-1 text-sm text-text-main" />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={onlyFavorites} onChange={(event) => setOnlyFavorites(event.target.checked)} />Favorites in results</label>
      </div>
      {error && <div role="alert">{error} <button type="button" className="underline" onClick={() => { setRows(null); setError(""); setAttempt(attempt + 1); }}>Retry</button></div>}
      {rows === null && !error && <p role="status">Loading catalog...</p>}
      {rows && <>
        <p role="status" className="text-xs text-text-muted">{visible.length} shown{rows.length === 50 ? "; narrow your search for more results" : ""}.</p>
        <select aria-label="Choose a web prompt" value={active?.id || ""} onChange={(event) => setSelected(event.target.value)} className="max-w-full rounded border border-border bg-bg p-2 text-sm">
          <option value="">Choose a prompt</option>
          {visible.map((row) => <option key={row.id} value={row.id}>{row.title}{row.truncated ? " (excerpt)" : ""}</option>)}
        </select>
      </>}
      {active && <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>{active.source || active.category}</span>
          <button type="button" className="underline" aria-pressed={favorites.includes(active.id)} onClick={() => toggleFavorite(active.id)}>{favorites.includes(active.id) ? "Remove favorite" : "Save favorite"}</button>
        </div>
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-bg p-3 text-sm" tabIndex={0} aria-label="Prompt text">{active.prompt}</pre>
      </div>}
    </div>}
  </details>;
}
