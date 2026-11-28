"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useEdgesState,
  useNodesState,
  useReactFlow,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { getProviderIconSrc, markProviderIconMissing } from "@/shared/utils/providerIcon";
import { cn } from "@/shared/utils/cn";

const LAYER_META = {
  0: { colorVar: "var(--mesh-l0)", hexLight: "#2a78d6", hexDark: "#3987e5", title: "HARNESSES" },
  1: { colorVar: "var(--mesh-l1)", hexLight: "#eb6834", hexDark: "#d95926", title: "GATEWAY & GUIDE" },
  2: { colorVar: "var(--mesh-l2)", hexLight: "#008300", hexDark: "#0ca30c", title: "COMBOS & PROVIDERS" },
  3: { colorVar: "var(--mesh-l3)", hexLight: "#eda100", hexDark: "#c98500", title: "SMART MODE" },
  4: { colorVar: "var(--mesh-l4)", hexLight: "#1baf7a", hexDark: "#199e70", title: "MCP HUB" },
  5: { colorVar: "var(--mesh-l5)", hexLight: "#e87ba4", hexDark: "#d55181", title: "GOVERNANCE" },
  6: { colorVar: "var(--mesh-l6)", hexLight: "#6250d6", hexDark: "#9085e9", title: "KNOWLEDGE VAULT" },
};

const FLOW_PRESETS = [
  { id: "full", label: "Full Mesh" },
  { id: "traffic", label: "Live Traffic" },
  { id: "context", label: "Context & Token Flow" },
  { id: "governance", label: "Governance" },
  { id: "vault", label: "Knowledge Vault" },
];

const CARD_W = 208;
const CARD_H = 56;
const PROV_W = 192;
const PROV_H = 52;

function getKindIcon(kind) {
  switch (kind) {
    case "harness": return "terminal";
    case "gateway": return "hub";
    case "guide": return "psychology";
    case "provider": return "dns";
    case "combo": return "layers";
    case "mode": return "tune";
    case "mcp": return "handyman";
    case "rules": return "gavel";
    case "hooks": return "webhook";
    case "permissions": return "shield_lock";
    case "tokensaver": return "compress";
    case "skills": return "extension";
    case "agents": return "smart_toy";
    case "workflows": return "account_tree";
    case "plugins": return "power";
    case "memory": return "memory";
    case "prompts": return "chat";
    case "flaws": return "shield";
    case "favorites": return "star";
    default: return "circle";
  }
}

function formatNodeMetric(node) {
  const m = node?.metrics || {};
  if (node.kind === "provider") return `${m.active ?? 0}/${m.total ?? 0}`;
  if (node.kind === "combo") {
    const count =
      typeof m.modelCount === "number"
        ? m.modelCount
        : Array.isArray(m.models)
        ? m.models.length
        : m.models ?? 0;
    return `${count}m`;
  }
  if (node.kind === "gateway") return `${m.connections ?? 0}c`;
  if (node.kind === "guide") return `${m.activeSessions ?? 0}s`;
  if (node.kind === "mcp") return `${m.activeServers ?? 0} srv`;
  if (node.kind === "rules" || node.kind === "skills" || node.kind === "agents") {
    return `${m.active ?? 0}/${m.total ?? 0}`;
  }
  if (node.kind === "hooks" || node.kind === "plugins") {
    return `${m.enabled ?? 0}/${m.total ?? 0}`;
  }
  if (typeof m.total === "number") return m.total.toLocaleString();
  return node.status === "active" ? "ON" : "IDLE";
}

function extractProviderId(node) {
  if (node?.metrics?.provider) return node.metrics.provider;
  return String(node?.id || "").replace(/^prov:/, "");
}

const ColumnHeaderNode = memo(function ColumnHeaderNode({ data }) {
  const meta = LAYER_META[data.layer] || LAYER_META[1];
  return (
    <div
      className="pointer-events-none select-none flex items-center gap-2 px-3 py-1 rounded-full border bg-surface/90 backdrop-blur text-[10px] font-mono font-semibold uppercase tracking-wider text-text-muted shadow-xs"
      style={{
        width: data.width || CARD_W,
        borderColor: meta.colorVar,
      }}
    >
      <span
        className="w-2 h-2 rounded-full shrink-0"
        style={{ backgroundColor: meta.colorVar }}
      />
      <span className="truncate text-text-main">{data.title}</span>
    </div>
  );
});

ColumnHeaderNode.propTypes = {
  data: PropTypes.object.isRequired,
};

const MeshNode = memo(function MeshNode({ data }) {
  const {
    node,
    isSelected,
    isHovered,
    dimmed,
    livePulse,
    hasError,
    isSearchMatch,
    onHover,
  } = data;

  const [imgError, setImgError] = useState(false);
  const meta = LAYER_META[node.layer] || LAYER_META[1];
  const isProvider = node.kind === "provider";
  const provId = isProvider ? extractProviderId(node) : null;
  const provMeta = provId ? AI_PROVIDERS[provId] : null;
  const iconSrc = provId ? getProviderIconSrc(provId) : null;
  const isActive = node.status === "active";
  const metricText = formatNodeMetric(node);
  const width = isProvider ? PROV_W : CARD_W;
  const minHeight = isProvider ? PROV_H : CARD_H;

  return (
    <div
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
      title={node.label}
      style={{
        width,
        minHeight,
        opacity: dimmed ? 0.22 : 1,
        borderColor: hasError
          ? "#ef4444"
          : isSelected || isHovered || livePulse || isSearchMatch
          ? meta.colorVar
          : "var(--color-border)",
        boxShadow: livePulse
          ? `0 0 0 2px color-mix(in srgb, ${meta.colorVar} 35%, transparent), 0 6px 20px -4px color-mix(in srgb, ${meta.colorVar} 40%, transparent)`
          : isSelected
          ? `0 0 0 2px color-mix(in srgb, ${meta.colorVar} 30%, transparent)`
          : undefined,
      }}
      className={cn(
        "relative flex items-center justify-between gap-2 px-2.5 py-2 rounded-[10px] border bg-surface transition-all duration-150 cursor-pointer select-none",
        hasError && "ring-2 ring-rose-500/60"
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!bg-transparent !border-0 !w-1 !h-1 !-left-0.5"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="!bg-transparent !border-0 !w-1 !h-1 !-right-0.5"
      />

      <div className="flex items-center gap-2 min-w-0 flex-1">
        {isProvider ? (
          <div
            className="w-7 h-7 rounded-md flex items-center justify-center shrink-0 border border-border-subtle"
            style={{ backgroundColor: `${provMeta?.color || "#64748b"}18` }}
          >
            {iconSrc && !imgError ? (
              <img
                src={iconSrc}
                alt={node.label}
                className="w-5 h-5 rounded-sm object-contain"
                loading="lazy"
                decoding="async"
                onError={() => {
                  const m = iconSrc?.match(/^\/providers\/([^/]+)\.png$/i);
                  if (m) markProviderIconMissing(m[1]);
                  setImgError(true);
                }}
              />
            ) : (
              <span
                className="text-[11px] font-bold font-mono"
                style={{ color: provMeta?.color || "var(--color-text-main)" }}
              >
                {provMeta?.textIcon || node.label?.slice(0, 2).toUpperCase()}
              </span>
            )}
          </div>
        ) : (
          <div className="relative flex items-center justify-center w-6 h-6 rounded-md bg-bg-alt border border-border-subtle shrink-0">
            <span className="material-symbols-outlined text-[15px] text-text-muted">
              {getKindIcon(node.kind)}
            </span>
            <span
              className={cn(
                "absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full border border-surface",
                livePulse && "animate-ping"
              )}
              style={{
                backgroundColor: isActive ? meta.colorVar : "var(--color-text-subtle)",
              }}
            />
            {isActive && (
              <span
                className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full border border-surface"
                style={{ backgroundColor: meta.colorVar }}
              />
            )}
          </div>
        )}

        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-semibold text-text-main leading-snug truncate" title={node.label}>
            {node.label}
          </div>
          {node.subtitle ? (
            <div className="text-[10px] text-text-muted leading-tight truncate">
              {node.subtitle}
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col items-end gap-0.5 shrink-0">
        {hasError ? (
          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-mono font-semibold bg-rose-500/15 text-rose-600 dark:text-rose-400">
            <span className="material-symbols-outlined text-[11px]">error</span>
            ERR
          </span>
        ) : (
          <span
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold bg-bg-alt text-text-main border border-border-subtle"
          >
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{
                backgroundColor: isActive ? meta.colorVar : "var(--color-text-subtle)",
              }}
            />
            {metricText}
          </span>
        )}
      </div>
    </div>
  );
});

MeshNode.propTypes = {
  data: PropTypes.object.isRequired,
};

const MeshEdge = memo(function MeshEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}) {
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });

  const meta = LAYER_META[data?.sourceLayer] || LAYER_META[1];
  const color = meta.colorVar;
  const livePulse = Boolean(data?.livePulse);
  const highlighted = Boolean(data?.highlighted);
  const dimmed = Boolean(data?.dimmed);

  if (livePulse) {
    return (
      <g style={{ opacity: dimmed ? 0.15 : 1 }}>
        <path
          d={edgePath}
          fill="none"
          stroke={color}
          strokeWidth={6}
          strokeOpacity={0.22}
        />
        <BaseEdge
          id={id}
          path={edgePath}
          style={{
            stroke: color,
            strokeWidth: 2.4,
            strokeOpacity: 0.95,
          }}
        />
        <circle r={3.5} fill={color}>
          <animateMotion dur="1.1s" repeatCount="indefinite" path={edgePath} />
        </circle>
        {data?.label ? (
          <EdgeLabelRenderer>
            <div
              style={{
                transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
              }}
              className="nodrag nopan pointer-events-none absolute px-1.5 py-0.5 rounded bg-surface/95 border border-border text-[9px] font-mono text-text-main shadow-xs"
            >
              {data.label}
            </div>
          </EdgeLabelRenderer>
        ) : null}
      </g>
    );
  }

  if (highlighted) {
    return (
      <g>
        <BaseEdge
          id={id}
          path={edgePath}
          style={{
            stroke: color,
            strokeWidth: 2.2,
            strokeOpacity: 0.9,
          }}
        />
        {data?.label ? (
          <EdgeLabelRenderer>
            <div
              style={{
                transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
              }}
              className="nodrag nopan pointer-events-none absolute px-1.5 py-0.5 rounded bg-surface/95 border border-border text-[9px] font-mono text-text-main shadow-xs"
            >
              {data.label}
            </div>
          </EdgeLabelRenderer>
        ) : null}
      </g>
    );
  }

  return (
    <BaseEdge
      id={id}
      path={edgePath}
      style={{
        stroke: color,
        strokeWidth: 1.25,
        strokeOpacity: dimmed ? 0.1 : data?.active ? 0.34 : 0.18,
      }}
    />
  );
});

MeshEdge.propTypes = {
  id: PropTypes.string.isRequired,
  sourceX: PropTypes.number.isRequired,
  sourceY: PropTypes.number.isRequired,
  targetX: PropTypes.number.isRequired,
  targetY: PropTypes.number.isRequired,
  sourcePosition: PropTypes.string,
  targetPosition: PropTypes.string,
  data: PropTypes.object,
};

const NODE_TYPES = {
  meshNode: MeshNode,
  colHeader: ColumnHeaderNode,
};

const EDGE_TYPES = {
  meshEdge: MeshEdge,
};

function computeBasePositions(visibleNodes) {
  const posMap = new Map();
  const headers = [];

  const buckets = {
    0: [],
    1: [],
    combo: [],
    provider: [],
    3: [],
    4: [],
    5: [],
    6: [],
  };

  for (const n of visibleNodes) {
    if (n.layer === 2 && n.kind === "combo") buckets.combo.push(n);
    else if (n.layer === 2 && n.kind === "provider") buckets.provider.push(n);
    else if (buckets[n.layer]) buckets[n.layer].push(n);
  }

  const placeColumn = (id, layer, title, x, list, width = CARD_W, height = CARD_H, gap = 14) => {
    if (list.length === 0) return;
    headers.push({ id: `hdr:${id}`, layer, title, x, y: 12, width });
    const startY = 64;
    list.forEach((n, idx) => {
      posMap.set(n.id, { x, y: startY + idx * (height + gap) });
    });
  };

  placeColumn("l0", 0, "HARNESSES", 24, buckets[0]);
  placeColumn("l1", 1, "GATEWAY & GUIDE", 272, buckets[1]);
  placeColumn("combo", 2, "COMBOS", 520, buckets.combo);

  if (buckets.provider.length > 0) {
    headers.push({
      id: "hdr:prov",
      layer: 2,
      title: `PROVIDERS (${buckets.provider.length})`,
      x: 768,
      y: 12,
      width: PROV_W * 2 + 22,
    });
    const startY = 64;
    const colGap = 22;
    const rowGap = 12;
    buckets.provider.forEach((n, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      posMap.set(n.id, {
        x: 768 + col * (PROV_W + colGap),
        y: startY + row * (PROV_H + rowGap),
      });
    });
  }

  const hasProv = buckets.provider.length > 0;
  const hasCombo = buckets.combo.length > 0;
  const col3X = hasProv ? 1216 : hasCombo ? 768 : 520;
  placeColumn("l3", 3, "SMART MODE", col3X, buckets[3]);
  placeColumn("l4", 4, "MCP HUB", col3X + 248, buckets[4]);
  placeColumn("l5", 5, "GOVERNANCE", col3X + 496, buckets[5]);
  placeColumn("l6", 6, "KNOWLEDGE VAULT", col3X + 744, buckets[6]);

  return { posMap, headers };
}

function TopologyCanvas({
  graph,
  selectedNodeId,
  onSelectNode,
  loading,
  traffic,
  pulseTargets,
}) {
  const [hoveredId, setHoveredId] = useState(null);
  const [preset, setPreset] = useState("full");
  const [activeOnly, setActiveOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [fullscreen, setFullscreen] = useState(false);

  const searchInputRef = useRef(null);
  const userPositionsRef = useRef(new Map());
  const lastStructureKeyRef = useRef("");
  const onSelectRef = useRef(onSelectNode);
  const { fitView } = useReactFlow();

  useEffect(() => {
    onSelectRef.current = onSelectNode;
  }, [onSelectNode]);

  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === "Escape" && fullscreen) {
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreen]);

  const filtered = useMemo(() => {
    const rawNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const rawEdges = Array.isArray(graph?.edges) ? graph.edges : [];
    const q = search.trim().toLowerCase();

    const visibleNodes = rawNodes.filter((n) => {
      if (activeOnly && n.status !== "active") return false;
      if (preset === "traffic" && ![0, 1, 2].includes(n.layer)) return false;
      if (preset === "context" && ![0, 1, 3, 5].includes(n.layer)) return false;
      if (preset === "governance" && ![0, 1, 3, 4, 5].includes(n.layer)) return false;
      if (preset === "vault" && ![1, 6].includes(n.layer)) return false;
      return true;
    });

    const nodeMap = new Map(visibleNodes.map((n) => [n.id, n]));
    const visibleEdges = rawEdges.filter((e) => nodeMap.has(e.from) && nodeMap.has(e.to));

    const searchMatches = q
      ? new Set(
          visibleNodes
            .filter(
              (n) =>
                n.label?.toLowerCase().includes(q) ||
                n.subtitle?.toLowerCase().includes(q) ||
                n.kind?.toLowerCase().includes(q) ||
                n.id?.toLowerCase().includes(q)
            )
            .map((n) => n.id)
        )
      : null;

    return { visibleNodes, visibleEdges, nodeMap, searchMatches };
  }, [graph, preset, activeOnly, search]);

  const focusId = hoveredId || selectedNodeId;

  const connectedSet = useMemo(() => {
    if (!focusId) return null;
    const set = new Set([focusId]);
    for (const e of filtered.visibleEdges) {
      if (e.from === focusId) set.add(e.to);
      if (e.to === focusId) set.add(e.from);
    }
    return set;
  }, [focusId, filtered.visibleEdges]);

  const activeTrafficProviders = useMemo(() => {
    const set = new Set();
    for (const req of traffic?.activeRequests || []) {
      if (req?.provider) set.add(`prov:${req.provider}`);
    }
    return set;
  }, [traffic]);

  const handleNodesChange = useCallback(
    (changes) => {
      for (const ch of changes) {
        if (ch.type === "position" && ch.position && !ch.id.startsWith("hdr:")) {
          userPositionsRef.current.set(ch.id, ch.position);
        }
      }
      onNodesChange(changes);
    },
    [onNodesChange]
  );

  const handleHover = useCallback((id) => setHoveredId(id), []);
  const handleSelect = useCallback((node) => onSelectRef.current?.(node), []);

  useEffect(() => {
    const structureKey = `${preset}|${activeOnly}|${filtered.visibleNodes
      .map((n) => n.id)
      .sort()
      .join(",")}`;
    const structureChanged = structureKey !== lastStructureKeyRef.current;
    lastStructureKeyRef.current = structureKey;

    const { posMap, headers } = computeBasePositions(filtered.visibleNodes);
    const errorProvId = traffic?.errorProvider ? `prov:${traffic.errorProvider}` : null;

    setNodes((prevNodes) => {
      const prevPos = new Map(prevNodes.map((n) => [n.id, n.position]));
      const nextHeaderNodes = headers.map((h) => ({
        id: h.id,
        type: "colHeader",
        position: { x: h.x, y: h.y },
        draggable: false,
        selectable: false,
        focusable: false,
        data: { layer: h.layer, title: h.title, width: h.width },
      }));

      const nextMeshNodes = filtered.visibleNodes.map((n) => {
        const userPos = userPositionsRef.current.get(n.id);
        const basePos = posMap.get(n.id) || { x: 0, y: 0 };
        const position = userPos || (!structureChanged && prevPos.get(n.id)) || basePos;

        const isSelected = selectedNodeId === n.id;
        const isHovered = hoveredId === n.id;
        const isConnected = connectedSet ? connectedSet.has(n.id) : true;
        const isSearchMatch = filtered.searchMatches ? filtered.searchMatches.has(n.id) : false;
        const dimmed =
          (connectedSet && !isConnected) ||
          (!connectedSet && filtered.searchMatches && !isSearchMatch);
        const livePulse =
          activeTrafficProviders.has(n.id) ||
          Boolean(pulseTargets?.has(n.id));

        return {
          id: n.id,
          type: "meshNode",
          position,
          draggable: true,
          selectable: true,
          data: {
            node: n,
            isSelected,
            isHovered,
            dimmed,
            livePulse,
            hasError: errorProvId === n.id,
            isSearchMatch,
            onHover: handleHover,
            onSelect: handleSelect,
          },
        };
      });

      return [...nextHeaderNodes, ...nextMeshNodes];
    });

    setEdges(
      filtered.visibleEdges.map((e) => {
        const src = filtered.nodeMap.get(e.from);
        const isConnected = focusId ? e.from === focusId || e.to === focusId : false;
        const isSearchDimmed =
          !focusId &&
          filtered.searchMatches &&
          !filtered.searchMatches.has(e.from) &&
          !filtered.searchMatches.has(e.to);
        const dimmed = Boolean((focusId && !isConnected) || isSearchDimmed);
        const livePulse =
          Boolean(pulseTargets?.has(e.id)) ||
          (activeTrafficProviders.has(e.to) && (e.from === "gw:9router" || e.from.startsWith("combo:"))) ||
          (activeTrafficProviders.size > 0 && e.to === "gw:9router" && e.from.startsWith("harness:"));

        return {
          id: e.id,
          source: e.from,
          target: e.to,
          type: "meshEdge",
          data: {
            sourceLayer: src?.layer ?? 1,
            active: e.active,
            label: e.label,
            highlighted: isConnected,
            dimmed,
            livePulse,
          },
        };
      })
    );

    if (structureChanged) {
      setTimeout(() => fitView({ padding: 0.12, duration: 240 }), 40);
    }
  }, [
    filtered,
    preset,
    activeOnly,
    selectedNodeId,
    hoveredId,
    focusId,
    connectedSet,
    activeTrafficProviders,
    traffic,
    pulseTargets,
    handleHover,
    handleSelect,
    setNodes,
    setEdges,
    fitView,
  ]);

  useEffect(() => {
    if (!filtered.searchMatches || filtered.searchMatches.size === 0) return;
    const matchIds = Array.from(filtered.searchMatches).map((id) => ({ id }));
    const timer = setTimeout(() => {
      fitView({ nodes: matchIds, padding: 0.45, duration: 280 });
    }, 80);
    return () => clearTimeout(timer);
  }, [filtered.searchMatches, fitView]);

  const handleResetLayout = () => {
    userPositionsRef.current.clear();
    lastStructureKeyRef.current = "";
    const { posMap } = computeBasePositions(filtered.visibleNodes);
    setNodes((prev) =>
      prev.map((n) => (n.id.startsWith("hdr:") ? n : { ...n, position: posMap.get(n.id) || n.position }))
    );
    setTimeout(() => fitView({ padding: 0.12, duration: 240 }), 30);
  };

  return (
    <div
      className={cn(
        "mesh-canvas-theme flex flex-col rounded-[14px] border border-border bg-surface shadow-[var(--shadow-soft)] overflow-hidden",
        fullscreen ? "fixed inset-4 z-50" : ""
      )}
      style={{ height: fullscreen ? "calc(100vh - 32px)" : 680 }}
    >
      <style>{`
        .mesh-canvas-theme {
          --mesh-l0: #2a78d6;
          --mesh-l1: #eb6834;
          --mesh-l2: #008300;
          --mesh-l3: #eda100;
          --mesh-l4: #1baf7a;
          --mesh-l5: #e87ba4;
          --mesh-l6: #6250d6;
        }
        .dark .mesh-canvas-theme {
          --mesh-l0: #3987e5;
          --mesh-l1: #d95926;
          --mesh-l2: #0ca30c;
          --mesh-l3: #c98500;
          --mesh-l4: #199e70;
          --mesh-l5: #d55181;
          --mesh-l6: #9085e9;
        }
        .mesh-canvas-theme .react-flow__minimap {
          background-color: var(--color-surface) !important;
          border: 1px solid var(--color-border) !important;
          border-radius: 10px !important;
          overflow: hidden;
        }
        .dark .mesh-canvas-theme .react-flow__minimap {
          background-color: #141923 !important;
          border-color: #2d3546 !important;
        }
      `}</style>

      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-border bg-bg-alt/70 shrink-0">
        <div className="flex flex-wrap items-center gap-1.5">
          {FLOW_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setPreset(p.id)}
              className={cn(
                "px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer",
                preset === p.id
                  ? "bg-primary text-white shadow-xs"
                  : "bg-surface text-text-muted border border-border hover:text-text-main hover:bg-surface-2"
              )}
            >
              {p.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setActiveOnly((v) => !v)}
            className={cn(
              "px-2.5 py-1 rounded-md text-xs font-medium border transition-colors cursor-pointer",
              activeOnly
                ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
                : "bg-surface border-border text-text-muted hover:text-text-main"
            )}
          >
            Active Only
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <span className="material-symbols-outlined text-[15px] text-text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none">
              search
            </span>
            <input
              ref={searchInputRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search (Cmd/Ctrl+K)..."
              className="pl-8 pr-3 py-1 text-xs rounded-md border border-border bg-surface text-text-main placeholder:text-text-subtle focus:outline-none focus:border-primary w-44 sm:w-52"
            />
          </div>

          <button
            type="button"
            onClick={() => fitView({ padding: 0.12, duration: 240 })}
            className="px-2.5 py-1 text-xs rounded-md border border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2 cursor-pointer"
          >
            Fit View
          </button>

          <button
            type="button"
            onClick={handleResetLayout}
            className="px-2.5 py-1 text-xs rounded-md border border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2 cursor-pointer"
          >
            Reset Layout
          </button>

          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? "Exit Fullscreen" : "Expand Fullscreen"}
            className="flex items-center gap-1 px-2.5 py-1 text-xs rounded-md border border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[15px]">
              {fullscreen ? "close_fullscreen" : "open_in_full"}
            </span>
          </button>
        </div>
      </div>

      <div
        className="relative flex-1 w-full min-h-0 bg-[#f8f6f2] dark:bg-[#0b1018]"
        style={{ width: "100%", height: fullscreen ? "calc(100vh - 96px)" : 624, minHeight: 520 }}
      >
        {loading && filtered.visibleNodes.length === 0 ? (
          <div className="absolute inset-0 z-10 flex items-center justify-center text-xs font-mono text-text-muted">
            Loading neural topology...
          </div>
        ) : null}

        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={handleNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeClick={(_, rfNode) => {
            if (rfNode?.data?.node) handleSelect(rfNode.data.node);
          }}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          fitView
          fitViewOptions={{ padding: 0.12 }}
          minZoom={0.2}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
          nodesConnectable={false}
          panOnDrag
          zoomOnScroll
          zoomOnPinch
        >
          <Background variant="dots" gap={22} size={1.2} color="rgba(148,163,184,0.28)" />
          <Controls showInteractive={false} className="react-flow-controls-custom" />
          <MiniMap
            pannable
            zoomable
            nodeStrokeWidth={2}
            bgColor="transparent"
            maskColor="rgba(15, 23, 42, 0.28)"
            nodeColor={(n) => {
              if (n.id.startsWith("hdr:")) return "transparent";
              const layer = n.data?.node?.layer ?? 1;
              return LAYER_META[layer]?.hexLight || "#eb6834";
            }}
          />
        </ReactFlow>

        <div className="absolute bottom-3 left-3 z-10 flex flex-wrap items-center gap-2 px-2.5 py-1 rounded-lg bg-surface/90 backdrop-blur border border-border text-[10px] font-mono text-text-muted pointer-events-none">
          <span>{filtered.visibleNodes.length} nodes</span>
          <span>/</span>
          <span>{filtered.visibleEdges.length} links</span>
          <span className="hidden sm:inline">· Drag nodes or canvas · Scroll to zoom</span>
        </div>
      </div>
    </div>
  );
}

TopologyCanvas.propTypes = {
  graph: PropTypes.object,
  selectedNodeId: PropTypes.string,
  onSelectNode: PropTypes.func,
  loading: PropTypes.bool,
  traffic: PropTypes.object,
  pulseTargets: PropTypes.instanceOf(Set),
};

export default function TopologyGraph(props) {
  return (
    <ReactFlowProvider>
      <TopologyCanvas {...props} />
    </ReactFlowProvider>
  );
}

TopologyGraph.propTypes = {
  graph: PropTypes.shape({
    layers: PropTypes.array,
    nodes: PropTypes.array,
    edges: PropTypes.array,
  }),
  selectedNodeId: PropTypes.string,
  onSelectNode: PropTypes.func,
  loading: PropTypes.bool,
  traffic: PropTypes.shape({
    activeRequests: PropTypes.array,
    recentRequests: PropTypes.array,
    errorProvider: PropTypes.string,
  }),
  pulseTargets: PropTypes.instanceOf(Set),
};
