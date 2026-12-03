"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Badge, Button, Card } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const TABS = [
  { id: "locks", label: "Locks & Fence" },
  { id: "dag", label: "DAG & Symbols" },
  { id: "worktree", label: "Worktree & Diagnostics" },
];

const BISECT_CMDS = ["node", "npx", "npm", "cargo"];

function splitCsv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function splitArgs(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function bisectBadgeVariant(classification) {
  if (classification === "CLEAN") return "success";
  if (classification === "FLAKY") return "warning";
  if (classification === "REGRESSION") return "error";
  return "info";
}

export default function AgentWorkflowToolsPanel({ selectedProject }) {
  const [activeTab, setActiveTab] = useState("locks");
  const [loadingLocks, setLoadingLocks] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  const [adrLocks, setAdrLocks] = useState([]);
  const [adrGlob, setAdrGlob] = useState("");
  const [adrDecision, setAdrDecision] = useState("");
  const [adrReason, setAdrReason] = useState("");

  const [fenceAllowedDirs, setFenceAllowedDirs] = useState("src/app, src/lib");
  const [fencePaths, setFencePaths] = useState("");
  const [fenceResult, setFenceResult] = useState(null);

  const [dagGoal, setDagGoal] = useState("");
  const [dagDirs, setDagDirs] = useState("src/lib, src/app/api, src/app");
  const [dagSlices, setDagSlices] = useState([]);

  const [symQuery, setSymQuery] = useState("");
  const [symResult, setSymResult] = useState(null);

  const [worktreeRoot, setWorktreeRoot] = useState("");
  const [hydrateResult, setHydrateResult] = useState(null);

  const [ephemeralRootDir, setEphemeralRootDir] = useState("");
  const [reapResult, setReapResult] = useState(null);

  const [spinEventsText, setSpinEventsText] = useState("[]");
  const [spinResult, setSpinResult] = useState(null);

  const [bisectCmd, setBisectCmd] = useState("node");
  const [bisectArgsText, setBisectArgsText] = useState("");
  const [bisectResult, setBisectResult] = useState(null);

  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const querySuffix = selectedProject ? `?repoRoot=${encodeURIComponent(selectedProject)}` : "";

  const loadAdrLocks = useCallback(async () => {
    setLoadingLocks(true);
    setErrorMessage("");
    try {
      const res = await fetch(`/api/native-agents/adr-lock${querySuffix}`, {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const data = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setErrorMessage(data?.error || `HTTP ${res.status}`);
        return;
      }
      if (Array.isArray(data?.locks)) {
        setAdrLocks(data.locks);
      }
    } catch {
      if (mountedRef.current) setErrorMessage("Unable to load ADR locks.");
    } finally {
      if (mountedRef.current) setLoadingLocks(false);
    }
  }, [querySuffix]);

  useEffect(() => {
    const id = setTimeout(() => {
      loadAdrLocks();
    }, 0);
    return () => clearTimeout(id);
  }, [loadAdrLocks]);

  const postJson = async (url, payload, actionKey, fallbackError) => {
    setBusyAction(actionKey);
    setErrorMessage("");
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (!mountedRef.current) return null;
      if (!res.ok) {
        setErrorMessage(body?.error || `HTTP ${res.status}`);
        return null;
      }
      return body;
    } catch {
      if (mountedRef.current) setErrorMessage(fallbackError);
      return null;
    } finally {
      if (mountedRef.current) setBusyAction("");
    }
  };

  const handleCreateAdrLock = async (e) => {
    e.preventDefault();
    const glob = adrGlob.trim();
    const decision = adrDecision.trim();
    if (!glob || !decision || busyAction) return;
    const body = await postJson(
      "/api/native-agents/adr-lock",
      {
        action: "lock",
        glob,
        decision,
        reason: adrReason.trim(),
        ...(selectedProject ? { repoRoot: selectedProject } : {}),
      },
      "adr.lock",
      "Failed to create ADR lock."
    );
    if (!body || !mountedRef.current) return;
    setAdrGlob("");
    setAdrDecision("");
    setAdrReason("");
    await loadAdrLocks();
  };

  const handleReleaseAdrLock = async (idOrGlob) => {
    if (!idOrGlob || busyAction) return;
    const body = await postJson(
      "/api/native-agents/adr-lock",
      {
        action: "release",
        idOrGlob,
        ...(selectedProject ? { repoRoot: selectedProject } : {}),
      },
      `adr.release:${idOrGlob}`,
      "Failed to release ADR lock."
    );
    if (!body || !mountedRef.current) return;
    await loadAdrLocks();
  };

  const handleCheckFence = async (e) => {
    e.preventDefault();
    const allowedDirs = splitCsv(fenceAllowedDirs);
    const paths = splitCsv(fencePaths);
    if (allowedDirs.length === 0 || busyAction) return;
    const body = await postJson(
      "/api/native-agents/scope-fence",
      {
        allowedDirs,
        paths,
        ...(selectedProject ? { projectRoot: selectedProject } : {}),
      },
      "fence.check",
      "Failed to check scope fence."
    );
    if (body && mountedRef.current) {
      setFenceResult(body);
    }
  };

  const handleSliceDag = async (e) => {
    e.preventDefault();
    const availableDirs = splitCsv(dagDirs);
    if (!dagGoal.trim() || availableDirs.length === 0 || busyAction) return;
    const body = await postJson(
      "/api/native-agents/dag",
      {
        action: "slice",
        goalText: dagGoal.trim(),
        availableDirs,
        ...(selectedProject ? { projectRoot: selectedProject } : {}),
      },
      "dag.slice",
      "Failed to slice task DAG."
    );
    if (body && mountedRef.current && Array.isArray(body.slices)) {
      setDagSlices(body.slices);
    }
  };

  const handleFindSymbol = async (e) => {
    e.preventDefault();
    const symbol = symQuery.trim();
    if (!symbol || busyAction) return;
    const body = await postJson(
      "/api/native-agents/sym-refactor",
      {
        action: "find",
        rootDir: selectedProject || ".",
        symbol,
      },
      "sym.find",
      "Failed to search symbol references."
    );
    if (body && mountedRef.current) {
      setSymResult(body);
    }
  };

  const handleHydrateDryRun = async (e) => {
    e.preventDefault();
    const target = worktreeRoot.trim();
    if (!target || busyAction) return;
    const body = await postJson(
      "/api/native-agents/worktree-hydrate",
      {
        repoRoot: selectedProject || ".",
        worktreeRoot: target,
        dryRun: true,
      },
      "worktree.hydrate",
      "Failed to run worktree hydrate dry-run."
    );
    if (body && mountedRef.current) {
      setHydrateResult(body);
    }
  };

  const handleReapEphemeral = async (e) => {
    e.preventDefault();
    if (busyAction) return;
    const rootDir = ephemeralRootDir.trim();
    const body = await postJson(
      "/api/native-agents/ephemeral-state",
      {
        action: "reap",
        ...(rootDir ? { rootDir } : {}),
      },
      "ephemeral.reap",
      "Failed to reap expired state slots."
    );
    if (body && mountedRef.current) {
      setReapResult(body);
    }
  };

  const handleEvaluateSpin = async (e) => {
    e.preventDefault();
    if (busyAction) return;
    let events;
    try {
      const parsed = JSON.parse(spinEventsText.trim() || "[]");
      if (!Array.isArray(parsed)) {
        setErrorMessage("Silent spin events must be a JSON array.");
        return;
      }
      events = parsed;
    } catch {
      setErrorMessage("Silent spin events must be valid JSON.");
      return;
    }
    const body = await postJson(
      "/api/native-agents/silent-spin",
      {
        action: "evaluate",
        events,
      },
      "spin.evaluate",
      "Failed to evaluate agent activity."
    );
    if (body && mountedRef.current) {
      setSpinResult(body);
    }
  };

  const handleClassifyBisect = async (e) => {
    e.preventDefault();
    if (busyAction) return;
    const body = await postJson(
      "/api/native-agents/auto-bisect",
      {
        action: "classify",
        testCmd: bisectCmd,
        args: splitArgs(bisectArgsText),
        cwd: selectedProject || ".",
      },
      "bisect.classify",
      "Failed to classify test failure origin."
    );
    if (body && mountedRef.current) {
      setBisectResult(body);
    }
  };

  const activeLocksCount = adrLocks.filter((item) => item.status === "active").length;

  return (
    <Card
      title="Agent Workflow & Guardrail Tools"
      subtitle="ADR decision locks, directory scope fences, DAG slicing, symbol lookup, worktree hydration, and diagnostics"
      icon="build"
      padding="md"
    >
      <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <Badge variant={activeLocksCount > 0 ? "warning" : "default"} size="sm">
            {activeLocksCount} active ADR {activeLocksCount === 1 ? "lock" : "locks"}
          </Badge>
          {fenceResult && (
            <Badge variant={fenceResult.allowed ? "success" : "error"} size="sm">
              Fence {fenceResult.allowed ? "allowed" : `${fenceResult.violations?.length || 0} blocked`}
            </Badge>
          )}
          <Badge variant={dagSlices.length > 0 ? "info" : "default"} size="sm">
            {dagSlices.length} DAG {dagSlices.length === 1 ? "slice" : "slices"}
          </Badge>
          {spinResult && (
            <Badge variant={spinResult.status === "OK" ? "success" : "warning"} size="sm">
              Spin {spinResult.status}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div role="tablist" aria-label="Agent workflow tool sections" className="inline-flex rounded-[8px] border border-border bg-bg p-0.5 gap-0.5">
            {TABS.map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    "px-2.5 py-1 rounded-[6px] text-xs font-medium transition-colors cursor-pointer",
                    selected
                      ? "bg-surface-2 text-text-main shadow-sm"
                      : "text-text-muted hover:text-text-main"
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
          <Button type="button" variant="secondary" size="sm" icon="refresh" loading={loadingLocks} onClick={loadAdrLocks}>
            Refresh
          </Button>
        </div>
      </div>

      {errorMessage && (
        <div className="mb-3 px-3 py-2 rounded-[8px] border border-red-500/40 bg-red-500/5 text-xs text-red-500">
          {errorMessage}
        </div>
      )}

      {activeTab === "locks" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">ADR Decision Locks</span>
            <form onSubmit={handleCreateAdrLock} className="space-y-1.5">
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={adrGlob}
                  onChange={(e) => setAdrGlob(e.target.value)}
                  placeholder="glob (e.g. *.config.js)"
                  aria-label="ADR lock glob"
                  className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
                />
                <input
                  type="text"
                  value={adrReason}
                  onChange={(e) => setAdrReason(e.target.value)}
                  placeholder="reason"
                  aria-label="ADR lock reason"
                  className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
                />
              </div>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={adrDecision}
                  onChange={(e) => setAdrDecision(e.target.value)}
                  placeholder="architectural decision"
                  aria-label="ADR lock decision"
                  className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={busyAction === "adr.lock"}
                  disabled={!adrGlob.trim() || !adrDecision.trim()}
                >
                  Lock
                </Button>
              </div>
            </form>
            {adrLocks.length === 0 ? (
              <p className="text-xs text-text-muted">No ADR locks recorded.</p>
            ) : (
              <ul className="space-y-1.5 max-h-[180px] overflow-y-auto custom-scrollbar">
                {adrLocks.map((lock) => (
                  <li key={lock.id} className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-xs flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono font-semibold text-text-main break-all">{lock.glob}</span>
                        <Badge variant={lock.status === "active" ? "warning" : "default"} size="sm">
                          {lock.status}
                        </Badge>
                      </div>
                      <div className="text-text-main break-words">{lock.decision}</div>
                      {lock.reason && <div className="text-[11px] text-text-muted break-words">{lock.reason}</div>}
                    </div>
                    {lock.status === "active" && (
                      <button
                        type="button"
                        onClick={() => handleReleaseAdrLock(lock.id)}
                        disabled={busyAction === `adr.release:${lock.id}`}
                        className="text-[11px] text-red-500 hover:underline shrink-0 cursor-pointer"
                      >
                        Release
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">Scope Fence Check</span>
            <form onSubmit={handleCheckFence} className="space-y-1.5">
              <input
                type="text"
                value={fenceAllowedDirs}
                onChange={(e) => setFenceAllowedDirs(e.target.value)}
                placeholder="allowedDirs (comma-separated)"
                aria-label="Scope fence allowed directories"
                className="w-full h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={fencePaths}
                  onChange={(e) => setFencePaths(e.target.value)}
                  placeholder="candidate paths (comma-separated)"
                  aria-label="Scope fence paths"
                  className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
                />
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  loading={busyAction === "fence.check"}
                  disabled={splitCsv(fenceAllowedDirs).length === 0}
                >
                  Check
                </Button>
              </div>
            </form>
            {fenceResult ? (
              <div className="space-y-1.5">
                <Badge variant={fenceResult.allowed ? "success" : "error"} size="sm">
                  {fenceResult.allowed ? "All paths inside fence" : `${fenceResult.violations?.length || 0} violation(s)`}
                </Badge>
                {Array.isArray(fenceResult.violations) && fenceResult.violations.length > 0 && (
                  <ul className="space-y-1 max-h-[140px] overflow-y-auto custom-scrollbar">
                    {fenceResult.violations.map((v, idx) => (
                      <li key={`${v.path}-${idx}`} className="p-2 rounded-[8px] border border-red-500/30 bg-red-500/5 text-[11px] break-all">
                        <span className="font-mono font-semibold text-text-main">{v.path}</span>
                        {v.suggestedOwner && <span className="text-text-muted"> · owner: {v.suggestedOwner}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <p className="text-xs text-text-muted">Verify paths against directory ownership before editing.</p>
            )}
          </div>
        </div>
      )}

      {activeTab === "dag" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">Task DAG Directory Slicer</span>
            <form onSubmit={handleSliceDag} className="space-y-1.5">
              <input
                type="text"
                value={dagGoal}
                onChange={(e) => setDagGoal(e.target.value)}
                placeholder="goal text (e.g. update db schema, api routes, and ui tests)"
                aria-label="DAG goal text"
                className="w-full h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={dagDirs}
                  onChange={(e) => setDagDirs(e.target.value)}
                  placeholder="availableDirs (comma-separated)"
                  aria-label="DAG available directories"
                  className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={busyAction === "dag.slice"}
                  disabled={!dagGoal.trim() || splitCsv(dagDirs).length === 0}
                >
                  Slice
                </Button>
              </div>
            </form>
            {dagSlices.length === 0 ? (
              <p className="text-xs text-text-muted">Split a multi-layer goal into ranked directory slices.</p>
            ) : (
              <ul className="space-y-1.5 max-h-[180px] overflow-y-auto custom-scrollbar">
                {dagSlices.map((slice) => (
                  <li key={slice.id} className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-[11px] space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-text-main truncate">{slice.title}</span>
                      <Badge variant="info" size="sm">{slice.layer}</Badge>
                    </div>
                    <div className="text-text-muted break-words">{slice.goal}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">Symbol Reference Finder</span>
            <form onSubmit={handleFindSymbol} className="flex gap-1.5">
              <input
                type="text"
                value={symQuery}
                onChange={(e) => setSymQuery(e.target.value)}
                placeholder="identifier (e.g. authorizeAdminRequest)"
                aria-label="Symbol name"
                className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                loading={busyAction === "sym.find"}
                disabled={!symQuery.trim()}
              >
                Find
              </Button>
            </form>
            {symResult ? (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant={symResult.totalMatches > 0 ? "info" : "default"} size="sm">
                    {symResult.totalMatches} {symResult.totalMatches === 1 ? "match" : "matches"}
                  </Badge>
                  {symResult.truncated && <Badge variant="warning" size="sm">Truncated</Badge>}
                </div>
                {Array.isArray(symResult.matches) && symResult.matches.length > 0 && (
                  <ul className="space-y-1 max-h-[150px] overflow-y-auto custom-scrollbar">
                    {symResult.matches.slice(0, 50).map((m, idx) => (
                      <li key={`${m.file}-${m.line}-${m.column}-${idx}`} className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-[11px] space-y-0.5">
                        <div className="font-mono font-semibold text-text-main truncate">
                          {m.file}:{m.line}:{m.column}
                        </div>
                        <div className="font-mono text-text-muted truncate">{m.preview}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <p className="text-xs text-text-muted">Search exact JS/TS identifier occurrences across the project.</p>
            )}
          </div>
        </div>
      )}

      {activeTab === "worktree" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">Worktree Hydrate (Dry-Run)</span>
            <form onSubmit={handleHydrateDryRun} className="flex gap-1.5">
              <input
                type="text"
                value={worktreeRoot}
                onChange={(e) => setWorktreeRoot(e.target.value)}
                placeholder="worktreeRoot path"
                aria-label="Worktree root path"
                className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                loading={busyAction === "worktree.hydrate"}
                disabled={!worktreeRoot.trim()}
              >
                Dry-Run
              </Button>
            </form>
            {hydrateResult ? (
              <div className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-[11px] space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Badge variant="info" size="sm">{hydrateResult.symlinksCreated?.length || 0} symlinks</Badge>
                  <Badge variant="default" size="sm">{hydrateResult.filesCopied?.length || 0} files</Badge>
                  <Badge variant="default" size="sm">{hydrateResult.skipped?.length || 0} skipped</Badge>
                </div>
                {hydrateResult.CARGO_TARGET_DIR && (
                  <div className="font-mono text-text-muted break-all">CARGO_TARGET_DIR: {hydrateResult.CARGO_TARGET_DIR}</div>
                )}
              </div>
            ) : (
              <p className="text-xs text-text-muted">Preview symlink and env hydration without mutating disk.</p>
            )}
          </div>

          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">Ephemeral State Reap</span>
            <form onSubmit={handleReapEphemeral} className="flex gap-1.5">
              <input
                type="text"
                value={ephemeralRootDir}
                onChange={(e) => setEphemeralRootDir(e.target.value)}
                placeholder="rootDir (optional default tmp slot dir)"
                aria-label="Ephemeral state root directory"
                className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <Button type="submit" variant="secondary" size="sm" loading={busyAction === "ephemeral.reap"}>
                Reap
              </Button>
            </form>
            {reapResult ? (
              <div className="space-y-1">
                <Badge variant={reapResult.count > 0 ? "success" : "default"} size="sm">
                  {reapResult.count} reaped
                </Badge>
                {Array.isArray(reapResult.reaped) && reapResult.reaped.length > 0 && (
                  <ul className="space-y-1 max-h-[100px] overflow-y-auto custom-scrollbar">
                    {reapResult.reaped.map((item) => (
                      <li key={item.slot} className="text-[11px] font-mono text-text-muted">
                        slot-{item.slot} · {item.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <p className="text-xs text-text-muted">Clean up expired or dead-PID ephemeral state slot locks.</p>
            )}
          </div>

          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">Silent-Spin Watchdog</span>
            <form onSubmit={handleEvaluateSpin} className="flex gap-1.5">
              <input
                type="text"
                value={spinEventsText}
                onChange={(e) => setSpinEventsText(e.target.value)}
                placeholder='events JSON array (e.g. [])'
                aria-label="Silent spin events JSON"
                className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 font-mono text-xs text-text-main"
              />
              <Button type="submit" variant="secondary" size="sm" loading={busyAction === "spin.evaluate"}>
                Evaluate
              </Button>
            </form>
            {spinResult ? (
              <div className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-[11px] space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Badge variant={spinResult.status === "OK" ? "success" : "warning"} size="sm">
                    {spinResult.status}
                  </Badge>
                  <span className="text-text-muted">
                    reads: {spinResult.consecutiveReads}/{spinResult.maxConsecutiveReads} · stalled: {spinResult.stalledTools?.length || 0}
                  </span>
                </div>
                {spinResult.hint && <div className="text-text-muted break-words">{spinResult.hint}</div>}
              </div>
            ) : (
              <p className="text-xs text-text-muted">Detect consecutive read loops and slow stalled tool calls.</p>
            )}
          </div>

          <div className="p-3 rounded-[10px] border border-border-subtle bg-bg space-y-2 min-w-0">
            <span className="text-xs font-semibold text-text-main block">Auto-Bisect Failure Classifier</span>
            <form onSubmit={handleClassifyBisect} className="flex gap-1.5">
              <select
                value={bisectCmd}
                onChange={(e) => setBisectCmd(e.target.value)}
                aria-label="Auto-bisect test command"
                className="h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              >
                {BISECT_CMDS.map((cmd) => (
                  <option key={cmd} value={cmd}>
                    {cmd}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={bisectArgsText}
                onChange={(e) => setBisectArgsText(e.target.value)}
                placeholder="args (e.g. --version)"
                aria-label="Auto-bisect command arguments"
                className="flex-1 min-w-0 h-8 px-2 rounded-[6px] border border-border bg-surface-1 text-xs text-text-main"
              />
              <Button type="submit" variant="secondary" size="sm" loading={busyAction === "bisect.classify"}>
                Classify
              </Button>
            </form>
            {bisectResult ? (
              <div className="p-2 rounded-[8px] border border-border-subtle bg-surface-1 text-[11px] flex items-center gap-2 flex-wrap">
                <Badge variant={bisectBadgeVariant(bisectResult.classification)} size="sm">
                  {bisectResult.classification}
                </Badge>
                <span className="text-text-muted">
                  current: {bisectResult.current?.passes ?? 0}/{bisectResult.current?.attempts ?? 0} passed
                  {bisectResult.base ? ` · base(${bisectResult.base.ref}): ${bisectResult.base.passes}/${bisectResult.base.attempts}` : ""}
                </span>
              </div>
            ) : (
              <p className="text-xs text-text-muted">Classify test outcome as CLEAN, FLAKY, REGRESSION, or PRE_EXISTING_ON_BASE.</p>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

AgentWorkflowToolsPanel.propTypes = {
  selectedProject: PropTypes.string,
};
