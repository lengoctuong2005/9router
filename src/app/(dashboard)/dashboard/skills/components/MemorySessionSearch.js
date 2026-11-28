"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Card, Skeleton } from "@/shared/components";

const HARNESS_OPTIONS = [
  { value: "all", label: "All Harnesses" },
  { value: "hermes", label: "Hermes" },
  { value: "antigravity", label: "Antigravity" },
  { value: "gemini", label: "Gemini" },
  { value: "claude", label: "Claude" },
];

export default function MemorySessionSearch({ refreshNonce = 0, onBanner }) {
  const [queryInput, setQueryInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [harness, setHarness] = useState("all");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState({ query: "", harness: "all", total: 0, hits: [] });

  const fetchSessions = useCallback(async () => {
    if (!appliedQuery) {
      setData({ query: "", harness, total: 0, hits: [] });
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const params = new URLSearchParams({
        tab: "sessions",
        q: appliedQuery,
        harness,
        limit: "20",
      });
      const res = await fetch(`/api/native-knowledge?${params.toString()}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) {
        onBanner?.({ type: "error", text: json.error || "Failed to search sessions" });
      } else {
        setData(json);
      }
    } catch {
      onBanner?.({ type: "error", text: "Network error searching sessions" });
    } finally {
      setLoading(false);
    }
  }, [appliedQuery, harness, onBanner]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchSessions();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchSessions, refreshNonce]);

  const handleSubmit = (e) => {
    e.preventDefault();
    setAppliedQuery(queryInput.trim());
  };

  const hits = Array.isArray(data.hits) ? data.hits : [];

  return (
    <div className="space-y-3 min-w-0">
      <Card padding="sm">
        <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2 min-w-0">
          <div className="relative min-w-0 flex-1 basis-56">
            <span className="material-symbols-outlined text-[16px] text-text-muted absolute left-3 top-1/2 -translate-y-1/2">
              search
            </span>
            <input
              type="text"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Search cross-harness sessions (Hermes, Antigravity, Claude)..."
              aria-label="Search cross-harness sessions"
              className="w-full min-w-0 pl-9 pr-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main focus:outline-none focus:border-primary"
            />
          </div>
          <select
            value={harness}
            onChange={(e) => setHarness(e.target.value)}
            aria-label="Filter by harness"
            className="min-w-0 max-w-full px-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main"
          >
            {HARNESS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="px-3 py-2 rounded-lg bg-primary text-white text-xs font-medium hover:bg-primary/90 cursor-pointer shrink-0"
          >
            Search Sessions
          </button>
          {(appliedQuery || queryInput) && (
            <button
              type="button"
              onClick={() => {
                setQueryInput("");
                setAppliedQuery("");
              }}
              className="px-3 py-2 rounded-lg border border-border-subtle bg-surface hover:bg-surface-2 text-xs text-text-muted hover:text-text-main cursor-pointer shrink-0"
            >
              Clear
            </button>
          )}
        </form>
      </Card>

      <Card padding="none" className="overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
          <span className="text-sm font-semibold text-text-main">Session Search Results</span>
          <span className="text-xs font-mono text-text-muted tabular-nums">
            {Number(data.total || 0).toLocaleString()} hits
          </span>
        </div>

        {loading ? (
          <div className="p-4 space-y-2.5">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : !appliedQuery ? (
          <div className="p-8 text-center text-xs text-text-muted">
            Enter a query above to search across Hermes, Antigravity, and Claude session logs.
          </div>
        ) : hits.length === 0 ? (
          <div className="p-8 text-center text-xs text-text-muted">
            No matching sessions found for &quot;{appliedQuery}&quot;.
          </div>
        ) : (
          <div className="divide-y divide-border-subtle">
            {hits.map((hit, idx) => (
              <div key={`${hit.harness}:${hit.source}:${idx}`} className="p-4 space-y-1.5 min-w-0 hover:bg-surface-2/40">
                <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
                  <div className="flex items-center gap-2 min-w-0 flex-wrap">
                    <Badge variant="primary" size="sm">{hit.harness}</Badge>
                    <span className="text-sm font-semibold text-text-main break-words">
                      {hit.title || "Untitled session"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-[11px] font-mono text-text-muted">
                    <span>score {hit.score}</span>
                    {hit.ts && <span>{new Date(hit.ts).toLocaleString()}</span>}
                  </div>
                </div>
                {hit.snippet && (
                  <p className="text-xs text-text-muted leading-relaxed break-words">
                    {hit.snippet}
                  </p>
                )}
                {hit.source && (
                  <div className="text-[11px] font-mono text-text-muted break-all">
                    {hit.source}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
