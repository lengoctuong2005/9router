"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Card, Skeleton } from "@/shared/components";

const GRAPH_PAGE_LIMIT = 50;

function formatNum(val) {
  return Number(val || 0).toLocaleString();
}

export default function MemoryGraphExplorer({ refreshNonce = 0, onBanner }) {
  const [queryInput, setQueryInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [nodeId, setNodeId] = useState("");
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState({
    totalNodes: 0,
    totalEdges: 0,
    focusNode: null,
    nodes: [],
    edges: [],
  });

  const fetchGraph = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        tab: "graph",
        q: appliedQuery,
        nodeId,
        limit: String(GRAPH_PAGE_LIMIT),
        offset: String(offset),
      });
      const res = await fetch(`/api/native-knowledge?${params.toString()}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) {
        onBanner?.({ type: "error", text: json.error || "Failed to load graph explorer" });
      } else {
        setData(json);
      }
    } catch {
      onBanner?.({ type: "error", text: "Network error loading graph explorer" });
    } finally {
      setLoading(false);
    }
  }, [appliedQuery, nodeId, offset, onBanner]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchGraph();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchGraph, refreshNonce]);

  const handleSubmit = (e) => {
    e.preventDefault();
    setNodeId("");
    setOffset(0);
    setAppliedQuery(queryInput.trim());
  };

  const handleFocusNode = (targetNodeId) => {
    if (!targetNodeId) return;
    setNodeId(targetNodeId);
    setOffset(0);
  };

  const handleClear = () => {
    setQueryInput("");
    setAppliedQuery("");
    setNodeId("");
    setOffset(0);
  };

  const totalEdges = Number(data.totalEdges || 0);
  const edges = Array.isArray(data.edges) ? data.edges : [];
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  const pageStart = totalEdges === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + edges.length, totalEdges);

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
              placeholder="Search graph nodes by name, type, or file path..."
              aria-label="Search graph nodes"
              className="w-full min-w-0 pl-9 pr-3 py-2 rounded-lg bg-bg border border-border-subtle text-xs text-text-main focus:outline-none focus:border-primary"
            />
          </div>
          <button
            type="submit"
            className="px-3 py-2 rounded-lg bg-primary text-white text-xs font-medium hover:bg-primary/90 cursor-pointer shrink-0"
          >
            Search Graph
          </button>
          {(appliedQuery || nodeId || queryInput) && (
            <button
              type="button"
              onClick={handleClear}
              className="px-3 py-2 rounded-lg border border-border-subtle bg-surface hover:bg-surface-2 text-xs text-text-muted hover:text-text-main cursor-pointer shrink-0"
            >
              Reset
            </button>
          )}
        </form>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs min-w-0">
          <Badge variant="default" size="sm">
            Total Nodes: {formatNum(data.totalNodes)}
          </Badge>
          <Badge variant="primary" size="sm">
            Matching Edges: {formatNum(totalEdges)}
          </Badge>
          {data.focusNode && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-primary/40 bg-primary/10 text-xs text-text-main min-w-0">
              <span className="font-mono truncate max-w-xs">
                Focus: {data.focusNode.name} ({data.focusNode.type})
              </span>
              <button
                type="button"
                onClick={() => {
                  setNodeId("");
                  setOffset(0);
                }}
                aria-label="Clear focus node"
                className="text-text-muted hover:text-text-main cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[14px]">close</span>
              </button>
            </span>
          )}
        </div>

        {nodes.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5 min-w-0">
            {nodes.slice(0, 24).map((node) => {
              const isFocused = node.id === nodeId;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => handleFocusNode(node.id)}
                  title={node.filePath || node.id}
                  className={`px-2 py-1 rounded-md border text-[11px] font-mono inline-flex items-center gap-1 cursor-pointer transition-colors max-w-full min-w-0 ${
                    isFocused
                      ? "border-primary bg-primary/15 text-text-main"
                      : "border-border-subtle bg-bg text-text-muted hover:text-text-main hover:bg-surface-2"
                  }`}
                >
                  <span className="truncate max-w-44">{node.name || node.id}</span>
                  {node.type && (
                    <span className="text-[10px] opacity-75 shrink-0">{node.type}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </Card>

      <Card padding="none" className="overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between gap-2 flex-wrap min-w-0">
          <span className="text-sm font-semibold text-text-main">1-Hop Relation Table</span>
          <span className="text-xs font-mono text-text-muted tabular-nums">
            {formatNum(totalEdges)} relations
          </span>
        </div>

        {loading ? (
          <div className="p-4 space-y-2.5">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-3/4" />
          </div>
        ) : edges.length === 0 ? (
          <div className="p-8 text-center text-xs text-text-muted">
            No 1-hop relations found for the current filter.
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border-subtle bg-surface-2/60 text-text-muted">
                    <th className="py-2.5 px-4 font-medium">Source Node</th>
                    <th className="py-2.5 px-4 font-medium">Relation</th>
                    <th className="py-2.5 px-4 font-medium">Target Node</th>
                    <th className="py-2.5 px-4 font-medium text-right">Weight</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {edges.map((edge, idx) => (
                    <tr
                      key={`${edge.sourceId}:${edge.relationType}:${edge.targetId}:${idx}`}
                      className="hover:bg-surface-2/40"
                    >
                      <td className="py-2.5 px-4 min-w-0">
                        <button
                          type="button"
                          onClick={() => handleFocusNode(edge.sourceId)}
                          className="text-left font-mono text-text-main hover:text-primary cursor-pointer inline-flex items-center gap-1.5 flex-wrap"
                        >
                          <span className="break-all">{edge.sourceName || edge.sourceId}</span>
                          {edge.sourceType && (
                            <Badge variant="default" size="sm">{edge.sourceType}</Badge>
                          )}
                        </button>
                      </td>
                      <td className="py-2.5 px-4">
                        <Badge variant="info" size="sm">{edge.relationType}</Badge>
                      </td>
                      <td className="py-2.5 px-4 min-w-0">
                        <button
                          type="button"
                          onClick={() => handleFocusNode(edge.targetId)}
                          className="text-left font-mono text-text-main hover:text-primary cursor-pointer inline-flex items-center gap-1.5 flex-wrap"
                        >
                          <span className="break-all">{edge.targetName || edge.targetId}</span>
                          {edge.targetType && (
                            <Badge variant="default" size="sm">{edge.targetType}</Badge>
                          )}
                        </button>
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-text-muted tabular-nums">
                        {edge.weight}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {totalEdges > GRAPH_PAGE_LIMIT && (
              <div className="px-4 py-3 border-t border-border-subtle bg-surface-2/40 flex items-center justify-between gap-3 flex-wrap text-xs">
                <span className="text-text-muted tabular-nums">
                  Showing {formatNum(pageStart)}-{formatNum(pageEnd)} of {formatNum(totalEdges)}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={offset === 0}
                    onClick={() => setOffset((prev) => Math.max(0, prev - GRAPH_PAGE_LIMIT))}
                    className="px-3 py-1 rounded-md border border-border-subtle bg-surface hover:bg-surface-2 text-text-main disabled:opacity-40 cursor-pointer"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={offset + GRAPH_PAGE_LIMIT >= totalEdges}
                    onClick={() => setOffset((prev) => prev + GRAPH_PAGE_LIMIT)}
                    className="px-3 py-1 rounded-md border border-border-subtle bg-surface hover:bg-surface-2 text-text-main disabled:opacity-40 cursor-pointer"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
