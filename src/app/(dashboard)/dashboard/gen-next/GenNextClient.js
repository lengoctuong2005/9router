"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, Input, Select, Toggle } from "@/shared/components";
import { cn } from "@/shared/utils/cn";

const SUB_TABS = [
  { id: "overview", label: "Overview & Cache/Budget", icon: "monitoring" },
  { id: "gemini4", label: "Gemini 4 Crew & Token-Cut", icon: "neurology" },
  { id: "bandit", label: "Bandit, Drift & Logit Proofs", icon: "tune" },
  { id: "dag", label: "Execution DAG & Sleep Compute", icon: "account_tree" },
  { id: "lab", label: "Intent, Z3 & DST Chaos Lab", icon: "science" },
];

const DEFAULT_CREW_MATRIX = [
  {
    id: "gemini-4-hydrogen",
    alias: "haiku",
    quotaWeight: 1.0,
    pricingPer1M: { input: 1.5, output: 7.5, cached: 0.075 },
    maxThinking: "xhigh",
    role: "Fast parallel worker",
  },
  {
    id: "gemini-4-neon",
    alias: "opus",
    quotaWeight: 2.0,
    pricingPer1M: { input: 3.0, output: 15.0, cached: 0.15 },
    maxThinking: "xhigh",
    role: "Planner and Judge",
  },
  {
    id: "gemini-4-carbon",
    alias: "fable",
    quotaWeight: 2.7,
    pricingPer1M: { input: 4.0, output: 20.0, cached: 0.2 },
    maxThinking: "high",
    role: "Deep escalation",
  },
  {
    id: "gemini-decision-1",
    alias: "decision",
    quotaWeight: 0.5,
    pricingPer1M: { input: 0.15, output: 0.6, cached: 0.015 },
    maxThinking: "low",
    role: "Zero-output router and labeler",
  },
];

const GEMINI4_MODEL_OPTIONS = [
  { value: "agy/gemini-4-hydrogen-medium", label: "agy/gemini-4-hydrogen-medium (Hydrogen)" },
  { value: "agy/gemini-4-neon-high", label: "agy/gemini-4-neon-high (Neon)" },
  { value: "agy/gemini-4-carbon-high", label: "agy/gemini-4-carbon-high (Carbon)" },
  { value: "gemini-decision-1", label: "gemini-decision-1 (Decision-1)" },
];

const SLA_CLASS_OPTIONS = [
  { value: "interactive", label: "interactive (low latency)" },
  { value: "async_batch", label: "async_batch (cost optimized)" },
];

const DST_SCENARIO_OPTIONS = [
  { value: "rate-limit-fallback", label: "rate-limit-fallback — 429 storm & secondary recovery" },
  { value: "stream-truncation", label: "stream-truncation — Truncated SSE fallback" },
  { value: "jitter-burst", label: "jitter-burst — Seeded PRNG virtual-clock latency steps" },
  { value: "default", label: "default — Standard 429 + fallback trace" },
];

const Z3_MODE_OPTIONS = [
  { value: "smt2", label: "SMT-LIB2 Formula" },
  { value: "invariant", label: "Numeric Invariant" },
  { value: "verilator", label: "Probe Verilator" },
];

const DEFAULT_SANITIZER_PAYLOAD = JSON.stringify(
  {
    thinking_budget: 8192,
    temperature: 0.7,
    top_p: 0.95,
    top_k: 40,
    cachedContents: "legacy-cache-id",
    reasoning_effort: "xhigh",
    generationConfig: {
      temperature: 0.6,
      thinkingConfig: {
        thinkingBudget: 4096,
        thinkingLevel: "xhigh",
      },
    },
    messages: [{ role: "user", content: "Audit lock contention in atomicBudget.js" }],
  },
  null,
  2
);

const DEFAULT_SMT2_SCRIPT = [
  "(declare-const reserved Int)",
  "(declare-const limit Int)",
  "(assert (= limit 100))",
  "(assert (>= reserved 0))",
  "(assert (<= reserved limit))",
  "(assert (> reserved limit))",
  "(check-sat)",
].join("\n");

const DEFAULT_LOGPROBS_JSON = JSON.stringify(
  [
    { token: "yes", logprob: -0.12 },
    { token: "no", logprob: -2.35 },
    { token: "maybe", logprob: -4.1 },
  ],
  null,
  2
);

const DEFAULT_BOUNTY_CANDIDATES = JSON.stringify(
  [
    {
      model: "agy/gemini-4-neon-high",
      reproTest: "assert.equal(reserveBudget(-5).ok, false)",
      predictedProb: 0.85,
      baseBounty: 10,
      reproduced: true,
    },
    {
      model: "agy/gemini-4-hydrogen-medium",
      reproTest: "assert.equal(reserveBudget(0).ok, true)",
      predictedProb: 0.6,
      baseBounty: 10,
      reproduced: false,
    },
  ],
  null,
  2
);

function parseCsvList(raw) {
  return String(raw || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseLineList(raw) {
  return String(raw || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || data?.reason || `Request failed (${res.status})`);
  }
  return data;
}

function StatusPill({ ok, labelOk = "Ready", labelOff = "Unavailable" }) {
  if (ok === null || ok === undefined) {
    return (
      <Badge variant="default" size="sm" dot>
        Unknown
      </Badge>
    );
  }
  return (
    <Badge variant={ok ? "success" : "warning"} size="sm" dot>
      {ok ? labelOk : labelOff}
    </Badge>
  );
}

function JsonOutput({ title, data }) {
  if (!data) return null;
  return (
    <div className="mt-3 rounded-lg border border-border-subtle bg-bg p-3">
      {title && <p className="text-xs font-semibold text-text-main mb-1.5">{title}</p>}
      <pre className="max-h-72 overflow-auto text-[11px] font-mono text-text-muted whitespace-pre-wrap break-all">
        {typeof data === "string" ? data : JSON.stringify(data, null, 2)}
      </pre>
    </div>
  );
}

export default function GenNextClient() {
  const [activeTab, setActiveTab] = useState("overview");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState(null);
  const [busyKey, setBusyKey] = useState("");

  const [genNextData, setGenNextData] = useState(null);
  const [flightData, setFlightData] = useState(null);
  const [driftFindings, setDriftFindings] = useState([]);
  const [presetSummary, setPresetSummary] = useState(null);

  const [sanitizerModel, setSanitizerModel] = useState("agy/gemini-4-carbon-high");
  const [sanitizerPayloadText, setSanitizerPayloadText] = useState(DEFAULT_SANITIZER_PAYLOAD);
  const [sanitizerResult, setSanitizerResult] = useState(null);

  const [gearboxPrompt, setGearboxPrompt] = useState(
    "Refactor concurrent lock acquisition across SQLite budget reservations and prove deadlock freedom"
  );
  const [gearboxSla, setGearboxSla] = useState("interactive");
  const [gearboxResult, setGearboxResult] = useState(null);

  const [logitMode, setLogitMode] = useState("verify");
  const [logitProvider, setLogitProvider] = useState("antigravity");
  const [logitModel, setLogitModel] = useState("agy/gemini-4-neon-high");
  const [logitSeed, setLogitSeed] = useState("canonical-probe-v1");
  const [logitJsonText, setLogitJsonText] = useState(DEFAULT_LOGPROBS_JSON);
  const [logitThreshold, setLogitThreshold] = useState("0.15");
  const [logitResult, setLogitResult] = useState(null);

  const [dagSessionId, setDagSessionId] = useState("demo-session-1");
  const [dagNodes, setDagNodes] = useState([]);
  const [dagRecordModel, setDagRecordModel] = useState("agy/gemini-4-hydrogen-medium");
  const [dagRecordParentId, setDagRecordParentId] = useState("");
  const [dagRecordVerdict, setDagRecordVerdict] = useState("pass");
  const [dagRecordContext, setDagRecordContext] = useState("Ran scoped unit suite after edit");
  const [dagForkNodeId, setDagForkNodeId] = useState("");
  const [dagForkNewSession, setDagForkNewSession] = useState("");
  const [dagForkNote, setDagForkNote] = useState("Explore alternative model branch");
  const [dagReplayModel, setDagReplayModel] = useState("agy/gemini-4-neon-high");
  const [dagActionResult, setDagActionResult] = useState(null);

  const [sleepRunRegression, setSleepRunRegression] = useState(true);
  const [sleepResult, setSleepResult] = useState(null);
  const [distillSessionId, setDistillSessionId] = useState("demo-session-1");
  const [distillTitle, setDistillTitle] = useState("Verify SQLite WAL Retry Guard");
  const [distillGoal, setDistillGoal] = useState("Ensure concurrent reservations retry cleanly under WAL contention");
  const [distillSteps, setDistillSteps] = useState("Inspect driver.js busy_timeout\nAdd retry test\nRun vitest");
  const [distillCommands, setDistillCommands] = useState("npx vitest run unit/budget.test.js");
  const [distillFiles, setDistillFiles] = useState("src/lib/budget/atomicBudget.js");
  const [distillResult, setDistillResult] = useState(null);

  const [contractGoal, setContractGoal] = useState("Update routing strategy metadata without touching auth code");
  const [contractInvariants, setContractInvariants] = useState("Zero auth regressions, Preserve existing combo schema");
  const [contractNegative, setContractNegative] = useState("src/lib/auth/, .env");
  const [contractTouched, setContractTouched] = useState("src/app/(dashboard)/dashboard/combos/page.js");
  const [contractReversibility, setContractReversibility] = useState("reversible");
  const [contractUncertainty, setContractUncertainty] = useState("0.35");
  const [contractExpectedLoss, setContractExpectedLoss] = useState("12");
  const [contractInterruptCost, setContractInterruptCost] = useState("1.5");
  const [contractResult, setContractResult] = useState(null);

  const [z3Mode, setZ3Mode] = useState("smt2");
  const [z3Smt2, setZ3Smt2] = useState(DEFAULT_SMT2_SCRIPT);
  const [z3Declarations, setZ3Declarations] = useState("(declare-const x Int)\n(declare-const y Int)");
  const [z3Assertions, setZ3Assertions] = useState("(> x 0)\n(< y x)\n(= (+ x y) 10)");
  const [z3ProbeVerilator, setZ3ProbeVerilator] = useState(true);
  const [z3Result, setZ3Result] = useState(null);

  const [regressionSuite, setRegressionSuite] = useState("all");
  const [regressionResult, setRegressionResult] = useState(null);
  const [bountyPatch, setBountyPatch] = useState("diff --git a/budget.js b/budget.js\n+if (amount <= 0) return { ok: false };");
  const [bountyCandidatesText, setBountyCandidatesText] = useState(DEFAULT_BOUNTY_CANDIDATES);
  const [bountyResult, setBountyResult] = useState(null);

  const [dstSeed, setDstSeed] = useState("42");
  const [dstScenario, setDstScenario] = useState("rate-limit-fallback");
  const [dstResult, setDstResult] = useState(null);

  const loadAll = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const [genRes, flightRes, driftRes, presetRes] = await Promise.allSettled([
        fetch("/api/gen-next", { cache: "no-store" }),
        fetch("/api/flight-recorder", { cache: "no-store" }),
        fetch("/api/flight-recorder/regression?view=drift", { cache: "no-store" }),
        fetch("/api/combos/presets?source=claude", { cache: "no-store" }),
      ]);

      if (genRes.status === "fulfilled" && genRes.value.ok) {
        const d = await genRes.value.json().catch(() => null);
        if (d) setGenNextData(d);
      }
      if (flightRes.status === "fulfilled" && flightRes.value.ok) {
        const d = await flightRes.value.json().catch(() => null);
        if (d) {
          setFlightData(d);
          const firstSession = d?.sessions?.[0]?.sessionId || d?.sessions?.[0]?.id;
          if (firstSession) {
            setDagSessionId((prev) => (prev === "demo-session-1" ? firstSession : prev));
          }
        }
      }
      if (driftRes.status === "fulfilled" && driftRes.value.ok) {
        const d = await driftRes.value.json().catch(() => null);
        setDriftFindings(Array.isArray(d?.drift) ? d.drift : []);
      }
      if (presetRes.status === "fulfilled" && presetRes.value.ok) {
        const d = await presetRes.value.json().catch(() => null);
        if (d) setPresetSummary(d);
      }
    } catch (error) {
      setNotice({ type: "error", text: error?.message || "Failed to refresh Gen-Next kernel state" });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) loadAll(false);
    });
    return () => {
      active = false;
    };
  }, [loadAll]);

  const loadDagLineage = useCallback(async (sid) => {
    const cleanId = String(sid || "").trim();
    if (!cleanId) return;
    setBusyKey("dag.load");
    setNotice(null);
    try {
      const res = await fetch(`/api/flight-recorder?view=dag&sessionId=${encodeURIComponent(cleanId)}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Failed to load DAG lineage (${res.status})`);
      }
      const list = Array.isArray(data?.nodes) ? data.nodes : [];
      setDagNodes(list);
      if (list.length > 0) {
        const tipId = list[list.length - 1]?.nodeId || list[list.length - 1]?.id || "";
        if (tipId) setDagForkNodeId(tipId);
      }
      setNotice({ type: "success", text: `Loaded ${list.length} DAG node(s) for ${cleanId}.` });
    } catch (error) {
      setNotice({ type: "error", text: error?.message || "Failed to load DAG lineage" });
    } finally {
      setBusyKey("");
    }
  }, []);

  const runAction = useCallback(
    async (key, url, body, onSuccess, successText) => {
      setBusyKey(key);
      setNotice(null);
      try {
        const data = await postJson(url, body);
        if (onSuccess) onSuccess(data);
        if (successText) setNotice({ type: "success", text: successText });
        return data;
      } catch (error) {
        setNotice({ type: "error", text: error?.message || `Action ${key} failed` });
        return null;
      } finally {
        setBusyKey("");
      }
    },
    []
  );

  const security = useMemo(() => genNextData?.security || {}, [genNextData]);
  const routing = useMemo(() => genNextData?.routing || {}, [genNextData]);
  const chronos = useMemo(() => genNextData?.chronos || {}, [genNextData]);
  const cacheAndBudget = useMemo(
    () => genNextData?.cacheAndBudget || {},
    [genNextData]
  );
  const gemini4 = useMemo(() => genNextData?.gemini4 || {}, [genNextData]);

  const cacheRoiObj = useMemo(() => cacheAndBudget?.cacheRoi || {}, [cacheAndBudget]);
  const cacheRoiRows = useMemo(() => {
    const snap =
      cacheRoiObj?.snapshot && typeof cacheRoiObj.snapshot === "object"
        ? cacheRoiObj.snapshot
        : cacheRoiObj;
    if (Array.isArray(snap)) return snap;
    return Object.entries(snap || {})
      .filter(([, val]) => val && typeof val === "object" && !Array.isArray(val))
      .map(([key, val]) => ({ key, ...val }));
  }, [cacheRoiObj]);

  const deadWeightRows = useMemo(() => {
    const raw = cacheAndBudget?.deadWeightStages ?? [];
    return Array.isArray(raw) ? raw : [];
  }, [cacheAndBudget]);

  const netSavingsUsd = useMemo(() => {
    const explicit = cacheRoiObj?.netSavingsUsd ?? cacheAndBudget?.netSavingsUsd;
    if (explicit !== undefined && Number.isFinite(Number(explicit))) return Number(explicit);
    return cacheRoiRows.reduce((sum, row) => sum + (Number(row?.netSavingsUsd) || 0), 0);
  }, [cacheAndBudget, cacheRoiObj, cacheRoiRows]);

  const dedupStats = cacheAndBudget?.dedup || cacheAndBudget?.localDedup || {};
  const pureActionRows = Number(
    cacheAndBudget?.pureActionCacheCount ??
      cacheAndBudget?.pureActionCache?.count ??
      0
  );
  const budgetInfo = useMemo(
    () => cacheAndBudget?.atomicBudget || cacheAndBudget?.budget || {},
    [cacheAndBudget]
  );

  const budgetMetrics = useMemo(() => {
    const globalSpentUsd = Number(budgetInfo?.globalSpentUsd ?? 0);
    const reservedUsd = Number(
      budgetInfo?.pendingGlobalUsd ?? budgetInfo?.reservedUsd ?? 0
    );
    const activeReservations = Number(
      budgetInfo?.activeReservations ?? budgetInfo?.activeCount ?? 0
    );
    const apiKeyCount = Number(
      budgetInfo?.apiKeyCount ??
        (budgetInfo?.byApiKeySpent && typeof budgetInfo.byApiKeySpent === "object"
          ? Object.keys(budgetInfo.byApiKeySpent).length
          : 0)
    );
    const pendingApiKeyCount = Number(
      budgetInfo?.pendingApiKeyCount ??
        (budgetInfo?.pendingByApiKey && typeof budgetInfo.pendingByApiKey === "object"
          ? Object.keys(budgetInfo.pendingByApiKey).length
          : 0)
    );
    const rawPct = budgetInfo?.verificationReservePct;
    let verificationReserveLabel = "15%";
    if (rawPct !== undefined && rawPct !== null && Number.isFinite(Number(rawPct))) {
      const n = Number(rawPct);
      const pct = n > 0 && n <= 1 ? n * 100 : n;
      verificationReserveLabel = `${Number(pct.toFixed(1))}%`;
    } else if (
      budgetInfo?.verificationReserveUsd !== undefined &&
      budgetInfo?.verificationReserveUsd !== null &&
      Number.isFinite(Number(budgetInfo.verificationReserveUsd))
    ) {
      verificationReserveLabel = `$${Number(budgetInfo.verificationReserveUsd).toFixed(2)}`;
    }
    return {
      globalSpentUsd: Number.isFinite(globalSpentUsd) ? globalSpentUsd : 0,
      reservedUsd: Number.isFinite(reservedUsd) ? reservedUsd : 0,
      activeReservations: Number.isFinite(activeReservations) ? activeReservations : 0,
      apiKeyCount: Number.isFinite(apiKeyCount) ? apiKeyCount : 0,
      pendingApiKeyCount: Number.isFinite(pendingApiKeyCount) ? pendingApiKeyCount : 0,
      verificationReserveLabel,
    };
  }, [budgetInfo]);

  const banditArms = useMemo(() => {
    const raw = routing?.banditArms ?? genNextData?.bandit?.arms ?? [];
    return Array.isArray(raw) ? raw : [];
  }, [routing, genNextData]);

  const logitProofs = useMemo(() => {
    const raw = routing?.logitProofs ?? [];
    return Array.isArray(raw) ? raw : [];
  }, [routing]);

  const crewRows = useMemo(() => {
    const apiCrew = gemini4?.crew;
    if (Array.isArray(apiCrew) && apiCrew.length > 0) return apiCrew;
    return DEFAULT_CREW_MATRIX;
  }, [gemini4]);

  const bwrapOk = security?.bwrapAvailable ?? null;
  const z3Ok = security?.z3Available ?? null;
  const verilatorOk = security?.verilatorAvailable ?? null;
  const activeGemini4Count = Number(
    gemini4?.activeGemini4Connections ?? gemini4?.activeConnections ?? 0
  );
  const dagNodeCount = Number(chronos?.dagNodeCount ?? dagNodes.length ?? 0);

  const recentSessions = useMemo(() => {
    const chronosSessions = Array.isArray(chronos?.recentDagSessions)
      ? chronos.recentDagSessions
      : [];
    const recorderSessions = Array.isArray(flightData?.sessions) ? flightData.sessions : [];
    const seen = new Set();
    const out = [];
    for (const item of [...chronosSessions, ...recorderSessions]) {
      const sid = item?.sessionId || item?.id || "";
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      out.push({
        sessionId: sid,
        nodeCount: item?.nodeCount ?? null,
      });
    }
    return out;
  }, [chronos, flightData]);

  const handleSanitizerRun = async () => {
    let parsed;
    try {
      parsed = JSON.parse(sanitizerPayloadText);
    } catch {
      setNotice({ type: "error", text: "Sanitizer payload must be valid JSON." });
      return;
    }
    await runAction(
      "gemini4.sanitizePreview",
      "/api/gen-next",
      { action: "gemini4.sanitizePreview", model: sanitizerModel, payload: parsed },
      (data) => setSanitizerResult(data),
      "Protocol sanitizer dry-run completed."
    );
  };

  const handleGearboxSimulate = async () => {
    await runAction(
      "gearbox.simulate",
      "/api/gen-next",
      {
        action: "gearbox.simulate",
        body: {
          messages: [{ role: "user", content: gearboxPrompt }],
        },
        headers: {
          "x-9r-sla": gearboxSla,
        },
      },
      (data) => setGearboxResult(data),
      "Gearbox L0-L4 simulation completed."
    );
  };

  const handleLogitAction = async () => {
    let parsedLogprobs;
    try {
      parsedLogprobs = JSON.parse(logitJsonText);
    } catch {
      setNotice({ type: "error", text: "Top logprobs must be valid JSON array or token map." });
      return;
    }
    const payload = {
      action: "drift.logit",
      mode: logitMode,
      provider: logitProvider.trim(),
      model: logitModel.trim(),
      promptSeed: logitSeed.trim() || "default",
    };
    if (logitMode === "record") {
      payload.topLogprobs = parsedLogprobs;
    } else {
      payload.observedTopLogprobs = parsedLogprobs;
      const thresholdNum = Number(logitThreshold);
      if (Number.isFinite(thresholdNum) && thresholdNum > 0 && thresholdNum <= 10) {
        payload.klThreshold = thresholdNum;
      }
    }
    const res = await runAction(
      "drift.logit",
      "/api/flight-recorder/regression",
      payload,
      (data) => setLogitResult(data),
      logitMode === "record" ? "Logit baseline recorded." : "Logit JSD spot-proof evaluated."
    );
    if (res) loadAll(false);
  };

  const handleDagRecord = async () => {
    const sid = dagSessionId.trim();
    if (!sid) {
      setNotice({ type: "error", text: "Session ID is required to record a DAG node." });
      return;
    }
    const body = {
      action: "dag.record",
      sessionId: sid,
      model: dagRecordModel.trim() || undefined,
      oracleVerdict: dagRecordVerdict.trim() || undefined,
      context: { summary: dagRecordContext.trim() },
    };
    if (dagRecordParentId.trim()) body.parentId = dagRecordParentId.trim();
    const res = await runAction(
      "dag.record",
      "/api/flight-recorder",
      body,
      (data) => setDagActionResult(data),
      `Recorded DAG node in session ${sid}.`
    );
    if (res) {
      if (res?.node?.nodeId) setDagForkNodeId(res.node.nodeId);
      await loadDagLineage(sid);
    }
  };

  const handleDagFork = async () => {
    const targetNodeId = dagForkNodeId.trim();
    if (!targetNodeId) {
      setNotice({ type: "error", text: "Target Node ID is required to fork a DAG step." });
      return;
    }
    const body = {
      action: "dag.fork",
      targetNodeId,
    };
    if (dagSessionId.trim()) body.sessionId = dagSessionId.trim();
    if (dagForkNewSession.trim()) body.newSessionId = dagForkNewSession.trim();
    if (dagForkNote.trim()) body.note = dagForkNote.trim();
    const res = await runAction(
      "dag.fork",
      "/api/flight-recorder",
      body,
      (data) => setDagActionResult(data),
      "Forked execution DAG branch."
    );
    if (res?.newSessionId) {
      setDagSessionId(res.newSessionId);
      await loadDagLineage(res.newSessionId);
    }
  };

  const handleDagReplay = async () => {
    const sid = dagSessionId.trim();
    if (!sid) {
      setNotice({ type: "error", text: "Session ID is required for counterfactual replay." });
      return;
    }
    const body = {
      action: "dag.replay",
      sessionId: sid,
    };
    if (dagReplayModel.trim()) body.targetModel = dagReplayModel.trim();
    await runAction(
      "dag.replay",
      "/api/flight-recorder",
      body,
      (data) => setDagActionResult(data),
      "Counterfactual DAG policy replay completed."
    );
  };

  const handleSleepCompute = async () => {
    await runAction(
      "sleep.compute",
      "/api/flight-recorder/regression",
      {
        action: "sleep.compute",
        traces: [],
        runRegression: sleepRunRegression,
      },
      (data) => setSleepResult(data),
      "Sleep-time compute consolidation completed."
    );
  };

  const handleSkillDistill = async () => {
    await runAction(
      "skill.distill",
      "/api/flight-recorder/regression",
      {
        action: "skill.distill",
        sessionId: distillSessionId.trim() || "demo-session-1",
        title: distillTitle.trim(),
        goal: distillGoal.trim(),
        steps: parseLineList(distillSteps),
        commands: parseLineList(distillCommands),
        filesTouched: parseCsvList(distillFiles),
      },
      (data) => setDistillResult(data),
      "Skill draft distilled."
    );
  };

  const handleContractCheck = async () => {
    await runAction(
      "contract.check",
      "/api/flight-recorder/regression",
      {
        action: "contract.check",
        goal: contractGoal.trim(),
        invariants: parseCsvList(contractInvariants),
        negativeConstraints: parseCsvList(contractNegative),
        touchedPaths: parseCsvList(contractTouched),
        reversibility: contractReversibility,
        uncertainty: Number(contractUncertainty) || 0.35,
        expectedLossUsd: Number(contractExpectedLoss) || 0,
        interruptCostUsd: Number(contractInterruptCost) || 0.5,
      },
      (data) => setContractResult(data),
      "Intent contract and EVOI interrupt gate evaluated."
    );
  };

  const handleZ3Verify = async () => {
    const body = {
      action: "z3.verify",
      mode: z3Mode,
      timeoutMs: 5000,
      probeVerilator: z3ProbeVerilator,
    };
    if (z3Mode === "smt2") {
      body.smt2Script = z3Smt2;
    } else if (z3Mode === "invariant") {
      body.declarations = parseLineList(z3Declarations);
      body.assertions = parseLineList(z3Assertions);
    }
    await runAction(
      "z3.verify",
      "/api/flight-recorder/regression",
      body,
      (data) => setZ3Result(data),
      "Formal oracle verification completed."
    );
  };

  const handleRegressionRun = async () => {
    await runAction(
      "regression.run",
      "/api/flight-recorder/regression",
      { action: "regression.run", suite: regressionSuite.trim() || "all" },
      (data) => setRegressionResult(data),
      "Red-team regression suite completed."
    );
  };

  const handleBountyRun = async () => {
    let candidates;
    try {
      candidates = JSON.parse(bountyCandidatesText);
      if (!Array.isArray(candidates)) throw new Error("not array");
    } catch {
      setNotice({ type: "error", text: "Breaker candidates must be a valid JSON array." });
      return;
    }
    await runAction(
      "bounty.run",
      "/api/flight-recorder/regression",
      {
        action: "bounty.run",
        coderPatch: bountyPatch,
        breakerCandidates: candidates,
      },
      (data) => setBountyResult(data),
      "Red-team Brier bounty tournament completed."
    );
  };

  const handleDstRun = async () => {
    const parsedSeed = Number.parseInt(String(dstSeed), 10);
    const seed = Number.isInteger(parsedSeed) ? parsedSeed : 42;
    await runAction(
      "dst.run",
      "/api/gen-next",
      {
        action: "dst.run",
        seed,
        scenario: dstScenario,
      },
      (data) => setDstResult(data),
      `DST chaos simulation (${dstScenario}) completed.`
    );
  };

  return (
    <div className="space-y-6 p-4 lg:p-6 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap">
          <Badge variant="primary" icon="memory">
            Gen 3-7 Kernel
          </Badge>
          {loading && (
            <Badge variant="info" size="sm" dot>
              Loading telemetry
            </Badge>
          )}
          {presetSummary && (
            <Badge variant="default" size="sm">
              Claude presets: {Number(presetSummary?.toSkip ?? 0)}/
              {Array.isArray(presetSummary?.items) ? presetSummary.items.length : 0} installed
            </Badge>
          )}
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon="refresh"
          loading={refreshing}
          onClick={() => loadAll(true)}
        >
          Refresh Kernel
        </Button>
      </div>

      {notice && (
        <div
          className={cn(
            "rounded-lg border px-4 py-2.5 text-xs flex items-center justify-between gap-3",
            notice.type === "error"
              ? "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400"
              : "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400"
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="material-symbols-outlined text-[16px] shrink-0">
              {notice.type === "error" ? "error" : "check_circle"}
            </span>
            <span className="break-words">{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-current opacity-70 hover:opacity-100 shrink-0"
            aria-label="Dismiss message"
          >
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
      )}

      {loading && !genNextData ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((slot) => (
            <div
              key={slot}
              className="h-20 rounded-[14px] border border-border-subtle bg-surface animate-pulse"
            />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">bwrap Sandbox</span>
              <span className="material-symbols-outlined text-[18px] text-primary">shield</span>
            </div>
            <div className="mt-2">
              <StatusPill ok={bwrapOk} labelOk="Available" labelOff="Unavailable" />
            </div>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Z3 Oracle</span>
              <span className="material-symbols-outlined text-[18px] text-primary">functions</span>
            </div>
            <div className="mt-2">
              <StatusPill ok={z3Ok} labelOk="Available" labelOff="Unavailable" />
            </div>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Verilator</span>
              <span className="material-symbols-outlined text-[18px] text-primary">developer_board</span>
            </div>
            <div className="mt-2">
              <StatusPill ok={verilatorOk} labelOk="Available" labelOff="Unavailable" />
            </div>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Active Gemini 4</span>
              <span className="material-symbols-outlined text-[18px] text-primary">neurology</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold text-text-main font-mono">
              {activeGemini4Count}
            </p>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Bandit Arms</span>
              <span className="material-symbols-outlined text-[18px] text-primary">tune</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold text-text-main font-mono">
              {banditArms.length}
            </p>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Dead-Weight Stages</span>
              <span className="material-symbols-outlined text-[18px] text-primary">mop</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold text-text-main font-mono">
              {deadWeightRows.length}
            </p>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">Pure Action Cache</span>
              <span className="material-symbols-outlined text-[18px] text-primary">inventory_2</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold text-text-main font-mono">
              {Number.isFinite(pureActionRows) ? pureActionRows : 0}
            </p>
          </Card>

          <Card padding="xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">DAG Nodes</span>
              <span className="material-symbols-outlined text-[18px] text-primary">account_tree</span>
            </div>
            <p className="mt-1.5 text-xl font-semibold text-text-main font-mono">
              {Number.isFinite(dagNodeCount) ? dagNodeCount : 0}
            </p>
          </Card>
        </div>
      )}

      <div className="flex flex-wrap gap-1.5 border-b border-border-subtle pb-3">
        {SUB_TABS.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer",
                active
                  ? "bg-primary/10 text-primary border border-primary/30"
                  : "text-text-muted hover:bg-surface-2 hover:text-text-main border border-transparent"
              )}
            >
              <span className="material-symbols-outlined text-[16px]">{tab.icon}</span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {activeTab === "overview" && (
        <div className="space-y-5">
          <Card
            title="Cache ROI & Dead-Weight Stage Pruner"
            subtitle={`Net savings across tracked compression stages: $${netSavingsUsd.toFixed(4)}`}
            icon="auto_graph"
            action={
              <Button
                variant="outline"
                size="sm"
                icon="restart_alt"
                loading={busyKey === "cacheRoi.reset"}
                disabled={!!busyKey}
                onClick={async () => {
                  const res = await runAction(
                    "cacheRoi.reset",
                    "/api/gen-next",
                    { action: "cacheRoi.reset" },
                    null,
                    "Cache ROI telemetry reset."
                  );
                  if (res) loadAll(false);
                }}
              >
                Reset Cache ROI
              </Button>
            }
          >
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="overflow-x-auto rounded-lg border border-border-subtle">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-border-subtle bg-bg text-text-muted">
                      <th className="px-3 py-2 font-medium">Provider / Stage</th>
                      <th className="px-3 py-2 font-medium">Tokens Saved</th>
                      <th className="px-3 py-2 font-medium">Net ROI</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {cacheRoiRows.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-3 py-4 text-center text-text-muted">
                          No Cache ROI samples recorded yet.
                        </td>
                      </tr>
                    ) : (
                      cacheRoiRows.map((row, idx) => (
                        <tr key={`${row.key || row.stage || idx}`}>
                          <td className="px-3 py-2 font-mono text-text-main">
                            {row.provider ? `${row.provider}:${row.stage}` : row.key || row.stage}
                          </td>
                          <td className="px-3 py-2 font-mono text-text-muted">
                            {Number(row.tokensSaved ?? 0).toLocaleString()}
                          </td>
                          <td className="px-3 py-2 font-mono text-text-main">
                            ${Number(row.netSavingsUsd ?? 0).toFixed(4)}
                          </td>
                          <td className="px-3 py-2">
                            <Badge variant={row.bypassed ? "warning" : "success"} size="sm">
                              {row.bypassed ? "Bypassed" : "Active"}
                            </Badge>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <div className="overflow-x-auto rounded-lg border border-border-subtle">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-border-subtle bg-bg text-text-muted">
                      <th className="px-3 py-2 font-medium">30-Day Dead-Weight Stage</th>
                      <th className="px-3 py-2 font-medium">Invocations</th>
                      <th className="px-3 py-2 font-medium">Net Savings</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {deadWeightRows.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="px-3 py-4 text-center text-text-muted">
                          No dead-weight compression stages detected.
                        </td>
                      </tr>
                    ) : (
                      deadWeightRows.map((row, idx) => (
                        <tr key={`${row.stage || idx}`}>
                          <td className="px-3 py-2 font-mono text-text-main">{row.stage || String(row)}</td>
                          <td className="px-3 py-2 font-mono text-text-muted">
                            {Number(row.invocations ?? 0)}
                          </td>
                          <td className="px-3 py-2 font-mono text-text-muted">
                            ${Number(row.netSavingsUsd ?? 0).toFixed(4)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Card
              title="Local Dedup & Pure Action Cache"
              subtitle="In-flight coalescing, short-TTL deduplication, and deterministic proof-backed cache rows"
              icon="inventory_2"
              action={
                <Button
                  variant="outline"
                  size="sm"
                  icon="cleaning_services"
                  loading={busyKey === "dedup.clear"}
                  disabled={!!busyKey}
                  onClick={async () => {
                    const res = await runAction(
                      "dedup.clear",
                      "/api/gen-next",
                      { action: "dedup.clear" },
                      null,
                      "Local dedup cache cleared."
                    );
                    if (res) loadAll(false);
                  }}
                >
                  Clear Dedup
                </Button>
              }
            >
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Dedup Hits</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {Number(dedupStats?.hits ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Misses</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {Number(dedupStats?.misses ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Coalesced</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {Number(dedupStats?.coalesced ?? 0).toLocaleString()}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Pure Cache Rows</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {Number.isFinite(pureActionRows) ? pureActionRows : 0}
                  </div>
                </div>
              </div>
            </Card>

            <Card
              title="Atomic Budget & Verification Reserve"
              subtitle="SQLite atomic reservations with verification reserve protection"
              icon="account_balance_wallet"
              action={
                <Button
                  variant="outline"
                  size="sm"
                  icon="delete_sweep"
                  loading={busyKey === "budget.reap"}
                  disabled={!!busyKey}
                  onClick={async () => {
                    const res = await runAction(
                      "budget.reap",
                      "/api/gen-next",
                      { action: "budget.reap" },
                      null,
                      "Expired budget reservations reaped."
                    );
                    if (res) loadAll(false);
                  }}
                >
                  Reap Expired Reservations
                </Button>
              }
            >
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Spent Today</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    ${budgetMetrics.globalSpentUsd.toFixed(4)}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Reserved USD</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    ${budgetMetrics.reservedUsd.toFixed(4)}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Active Holds</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {budgetMetrics.activeReservations}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Verify Reserve</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {budgetMetrics.verificationReserveLabel}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Tracked Keys</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {budgetMetrics.apiKeyCount}
                  </div>
                </div>
                <div className="rounded-lg border border-border-subtle bg-bg p-2.5">
                  <div className="text-text-muted">Pending Keys</div>
                  <div className="mt-1 text-base font-semibold font-mono text-text-main">
                    {budgetMetrics.pendingApiKeyCount}
                  </div>
                </div>
              </div>
            </Card>
          </div>
        </div>
      )}

      {activeTab === "gemini4" && (
        <div className="space-y-5">
          <Card
            title="Gemini 4 Crew Matrix & Active Protocol Guardrails"
            subtitle="Fixed model quota multipliers, thinking ceilings, and token-cut cache thresholds"
            icon="neurology"
          >
            <div className="flex flex-wrap gap-1.5 mb-4">
              <Badge variant="error" size="sm" icon="block">
                Banned params: thinking_budget, minimal, temperature, top_p, top_k, cachedContents
              </Badge>
              <Badge variant="warning" size="sm" icon="vertical_align_top">
                Carbon max=high (NO xhigh)
              </Badge>
              <Badge variant="success" size="sm" icon="cached">
                4,096-token static prefix (95% cache hit)
              </Badge>
              <Badge variant="info" size="sm" icon="trending_up">
                2,050-token multi-turn delta
              </Badge>
            </div>

            <div className="overflow-x-auto rounded-lg border border-border-subtle">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border-subtle bg-bg text-text-muted">
                    <th className="px-3 py-2 font-medium">Model ID / Alias</th>
                    <th className="px-3 py-2 font-medium">Quota Weight</th>
                    <th className="px-3 py-2 font-medium">Pricing / 1M (In / Out / Cached)</th>
                    <th className="px-3 py-2 font-medium">Thinking Ceiling</th>
                    <th className="px-3 py-2 font-medium">Role</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {crewRows.map((row, idx) => (
                    <tr key={`${row.id || row.name || idx}`}>
                      <td className="px-3 py-2 font-mono text-text-main">
                        <span className="font-semibold">{row.id || row.name}</span>
                        {row.alias && (
                          <span className="ml-1.5 text-text-muted">({row.alias})</span>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-primary font-semibold">
                        {row.quotaWeight != null ? `${Number(row.quotaWeight).toFixed(1)}x` : "-"}
                      </td>
                      <td className="px-3 py-2 font-mono text-text-muted">
                        {row.pricingPer1M
                          ? `$${row.pricingPer1M.input} / $${row.pricingPer1M.output} / $${row.pricingPer1M.cached}`
                          : "-"}
                      </td>
                      <td className="px-3 py-2 font-mono text-text-main">
                        {row.maxThinking || "-"}
                      </td>
                      <td className="px-3 py-2 text-text-muted">{row.role || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Card
              title="Protocol Sanitizer Dry-Run"
              subtitle="Inspect stripped banned parameters and clamped thinking_level before upstream dispatch"
              icon="cleaning_services"
            >
              <div className="space-y-3">
                <Select
                  label="Target Gemini 4 Model"
                  options={GEMINI4_MODEL_OPTIONS}
                  value={sanitizerModel}
                  onChange={(e) => setSanitizerModel(e.target.value)}
                />
                <div>
                  <label className="text-sm font-medium text-text-main block mb-1.5">
                    Request Payload JSON
                  </label>
                  <textarea
                    rows={8}
                    value={sanitizerPayloadText}
                    onChange={(e) => setSanitizerPayloadText(e.target.value)}
                    className="w-full rounded-[10px] border border-border bg-bg p-3 text-xs font-mono text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                </div>
                <Button
                  size="sm"
                  icon="play_arrow"
                  loading={busyKey === "gemini4.sanitizePreview"}
                  disabled={!!busyKey}
                  onClick={handleSanitizerRun}
                >
                  Run Sanitizer Preview
                </Button>
                {sanitizerResult && (() => {
                  const preview = sanitizerResult.preview || sanitizerResult;
                  const removedFields = Array.isArray(preview.removed)
                    ? preview.removed
                    : Array.isArray(preview.stripped)
                      ? preview.stripped
                      : [];
                  const clampedFields = Array.isArray(preview.adjustments)
                    ? preview.adjustments
                    : Array.isArray(preview.clamped)
                      ? preview.clamped
                      : [];
                  return (
                    <div className="space-y-2 pt-2">
                      <div className="flex flex-wrap gap-1.5">
                        {removedFields.map((field) => (
                          <Badge key={field} variant="error" size="sm">
                            stripped: {field}
                          </Badge>
                        ))}
                        {clampedFields.map((field, idx) => (
                          <Badge key={`${String(field)}-${idx}`} variant="warning" size="sm">
                            clamped: {typeof field === "string" ? field : field?.field || JSON.stringify(field)}
                          </Badge>
                        ))}
                      </div>
                      <JsonOutput
                        title="Sanitized Output"
                        data={preview.sanitized ?? preview}
                      />
                    </div>
                  );
                })()}
              </div>
            </Card>

            <Card
              title="Gearbox L0-L4 SLA Simulator"
              subtitle="Simulate complexity-driven tier selection across interactive and async batch SLAs"
              icon="speed"
            >
              <div className="space-y-3">
                <Select
                  label="SLA Class"
                  options={SLA_CLASS_OPTIONS}
                  value={gearboxSla}
                  onChange={(e) => setGearboxSla(e.target.value)}
                />
                <div>
                  <label className="text-sm font-medium text-text-main block mb-1.5">
                    Prompt / Task Text
                  </label>
                  <textarea
                    rows={5}
                    value={gearboxPrompt}
                    onChange={(e) => setGearboxPrompt(e.target.value)}
                    placeholder="Enter a prompt or task description..."
                    className="w-full rounded-[10px] border border-border bg-bg p-3 text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                </div>
                <Button
                  size="sm"
                  icon="speed"
                  loading={busyKey === "gearbox.simulate"}
                  disabled={!!busyKey}
                  onClick={handleGearboxSimulate}
                >
                  Simulate Gear Level
                </Button>
                <JsonOutput title="Gearbox Decision" data={gearboxResult} />
              </div>
            </Card>
          </div>
        </div>
      )}

      {activeTab === "bandit" && (
        <div className="space-y-5">
          <Card
            title="Thompson-Sampling Bandit Arms"
            subtitle="Live Beta(alpha, beta) posterior statistics per combo context bucket and SLA class"
            icon="tune"
            action={
              <Button
                variant="outline"
                size="sm"
                icon="restart_alt"
                loading={busyKey === "bandit.reset"}
                disabled={!!busyKey}
                onClick={async () => {
                  const res = await runAction(
                    "bandit.reset",
                    "/api/gen-next",
                    { action: "bandit.reset" },
                    null,
                    "Bandit arms reset."
                  );
                  if (res) loadAll(false);
                }}
              >
                Reset Arms
              </Button>
            }
          >
            <div className="overflow-x-auto rounded-lg border border-border-subtle">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border-subtle bg-bg text-text-muted">
                    <th className="px-3 py-2 font-medium">Combo / Bucket</th>
                    <th className="px-3 py-2 font-medium">Model</th>
                    <th className="px-3 py-2 font-medium">SLA Class</th>
                    <th className="px-3 py-2 font-medium">Alpha / Beta</th>
                    <th className="px-3 py-2 font-medium">Win Rate</th>
                    <th className="px-3 py-2 font-medium">Avg Latency</th>
                    <th className="px-3 py-2 font-medium">Avg Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {banditArms.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-3 py-4 text-center text-text-muted">
                        No bandit arms recorded yet. Enable Bandit strategy on a combo to start learning.
                      </td>
                    </tr>
                  ) : (
                    banditArms.map((arm, idx) => {
                      const alpha = Number(arm?.alpha ?? 1);
                      const beta = Number(arm?.beta ?? 1);
                      const winRate = alpha + beta > 0 ? (alpha / (alpha + beta)) * 100 : 50;
                      return (
                        <tr key={`${arm?.armKey || arm?.model || idx}`}>
                          <td className="px-3 py-2 font-mono text-text-main">
                            {arm?.comboKey || arm?.contextBucket || "default"}
                          </td>
                          <td className="px-3 py-2 font-mono text-text-main">
                            {arm?.modelId || arm?.model || "-"}
                          </td>
                          <td className="px-3 py-2">
                            <Badge variant="default" size="sm">
                              {arm?.slaClass || "interactive"}
                            </Badge>
                          </td>
                          <td className="px-3 py-2 font-mono text-text-muted">
                            {alpha.toFixed(1)} / {beta.toFixed(1)}
                          </td>
                          <td className="px-3 py-2 font-mono text-text-main font-semibold">
                            {winRate.toFixed(1)}%
                          </td>
                          <td className="px-3 py-2 font-mono text-text-muted">
                            {Number(arm?.avgLatencyMs ?? 0).toFixed(0)} ms
                          </td>
                          <td className="px-3 py-2 font-mono text-text-muted">
                            ${Number(arm?.avgCostUsd ?? 0).toFixed(4)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Card
              title="Model Drift Overrides"
              subtitle="Detected capability regressions and silent model swap overrides"
              icon="radar"
            >
              {driftFindings.length === 0 ? (
                <p className="text-xs text-text-muted">No model drift overrides recorded.</p>
              ) : (
                <div className="space-y-2">
                  {driftFindings.map((item, idx) => (
                    <div
                      key={`${item?.provider || ""}-${item?.model || idx}`}
                      className="rounded-lg border border-border-subtle bg-bg p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-text-main">
                          {item?.provider}/{item?.model}
                        </span>
                        <Badge variant={item?.override?.logitDrift ? "error" : "warning"} size="sm">
                          {item?.override?.logitDrift ? "Logit Drift" : "Capability Drift"}
                        </Badge>
                      </div>
                      {Array.isArray(item?.findings) && item.findings.length > 0 && (
                        <p className="mt-1 text-text-muted">
                          {item.findings.map((f) => f?.type || f?.detail || JSON.stringify(f)).join(" · ")}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <Card
              title="Logit JSD Spot-Proof Verifier"
              subtitle={`Stored logit proofs: ${logitProofs.length}`}
              icon="verified"
            >
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Select
                    label="Mode"
                    options={[
                      { value: "record", label: "Record Baseline" },
                      { value: "verify", label: "Verify Spot-Proof" },
                    ]}
                    value={logitMode}
                    onChange={(e) => setLogitMode(e.target.value)}
                  />
                  <Input
                    label="Provider"
                    value={logitProvider}
                    onChange={(e) => setLogitProvider(e.target.value)}
                  />
                  <Input
                    label="Model"
                    value={logitModel}
                    onChange={(e) => setLogitModel(e.target.value)}
                  />
                  <Input
                    label="Prompt Seed"
                    value={logitSeed}
                    onChange={(e) => setLogitSeed(e.target.value)}
                  />
                </div>
                {logitMode === "verify" && (
                  <Input
                    label="KL / JSD Threshold"
                    value={logitThreshold}
                    onChange={(e) => setLogitThreshold(e.target.value)}
                    placeholder="0.15"
                  />
                )}
                <div>
                  <label className="text-sm font-medium text-text-main block mb-1.5">
                    {logitMode === "record" ? "Baseline topLogprobs JSON" : "Observed topLogprobs JSON"}
                  </label>
                  <textarea
                    rows={5}
                    value={logitJsonText}
                    onChange={(e) => setLogitJsonText(e.target.value)}
                    className="w-full rounded-[10px] border border-border bg-bg p-3 text-xs font-mono text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                </div>
                <Button
                  size="sm"
                  icon="verified"
                  loading={busyKey === "drift.logit"}
                  disabled={!!busyKey}
                  onClick={handleLogitAction}
                >
                  {logitMode === "record" ? "Record Baseline" : "Verify Spot-Proof"}
                </Button>
                <JsonOutput title="Logit Proof Result" data={logitResult} />
              </div>
            </Card>
          </div>
        </div>
      )}

      {activeTab === "dag" && (
        <div className="space-y-5">
          <Card
            title="Execution DAG Sessions & Lineage Inspector"
            subtitle="Inspect recorded DAG nodes, fork a branch from any node, or run counterfactual policy replay"
            icon="account_tree"
          >
            {recentSessions.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-3">
                {recentSessions.slice(0, 8).map((sess, idx) => {
                  const sid = sess?.sessionId || String(sess);
                  return (
                    <button
                      key={`${sid}-${idx}`}
                      type="button"
                      onClick={() => {
                        setDagSessionId(sid);
                        loadDagLineage(sid);
                      }}
                      className={cn(
                        "rounded-md border px-2.5 py-1 text-xs font-mono transition-colors cursor-pointer",
                        dagSessionId === sid
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border-subtle bg-bg text-text-muted hover:text-text-main"
                      )}
                    >
                      {sid}
                      {sess?.nodeCount != null ? ` (${sess.nodeCount})` : ""}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-end gap-2 mb-4">
              <div className="flex-1 min-w-[220px]">
                <Input
                  label="Session ID"
                  value={dagSessionId}
                  onChange={(e) => setDagSessionId(e.target.value)}
                  placeholder="session-id"
                />
              </div>
              <Button
                size="md"
                variant="secondary"
                icon="search"
                loading={busyKey === "dag.load"}
                disabled={!!busyKey}
                onClick={() => loadDagLineage(dagSessionId)}
              >
                Load Lineage
              </Button>
            </div>

            <div className="overflow-x-auto rounded-lg border border-border-subtle mb-4">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border-subtle bg-bg text-text-muted">
                    <th className="px-3 py-2 font-medium">Node ID</th>
                    <th className="px-3 py-2 font-medium">Parent</th>
                    <th className="px-3 py-2 font-medium">Step</th>
                    <th className="px-3 py-2 font-medium">Model</th>
                    <th className="px-3 py-2 font-medium">Verdict</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {dagNodes.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-4 text-center text-text-muted">
                        No DAG nodes loaded for this session yet. Record a node or select a session above.
                      </td>
                    </tr>
                  ) : (
                    dagNodes.map((node, idx) => (
                      <tr key={`${node?.nodeId || node?.id || idx}`}>
                        <td className="px-3 py-2 font-mono text-text-main">
                          {node?.nodeId || node?.id || "-"}
                        </td>
                        <td className="px-3 py-2 font-mono text-text-muted">
                          {node?.parentId || "root"}
                        </td>
                        <td className="px-3 py-2 font-mono text-text-muted">
                          {node?.stepIndex ?? idx}
                        </td>
                        <td className="px-3 py-2 font-mono text-text-main">{node?.model || "-"}</td>
                        <td className="px-3 py-2">
                          <Badge
                            variant={
                              node?.oracleVerdict === true || node?.oracleVerdict === "pass"
                                ? "success"
                                : node?.oracleVerdict === false || node?.oracleVerdict === "fail"
                                  ? "error"
                                  : "default"
                            }
                            size="sm"
                          >
                            {String(node?.oracleVerdict ?? "n/a")}
                          </Badge>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <div className="rounded-lg border border-border-subtle bg-bg p-3 space-y-2.5">
                <p className="text-xs font-semibold text-text-main">Record DAG Node</p>
                <Input
                  label="Model"
                  value={dagRecordModel}
                  onChange={(e) => setDagRecordModel(e.target.value)}
                />
                <Input
                  label="Parent Node ID (optional)"
                  value={dagRecordParentId}
                  onChange={(e) => setDagRecordParentId(e.target.value)}
                />
                <Input
                  label="Oracle Verdict"
                  value={dagRecordVerdict}
                  onChange={(e) => setDagRecordVerdict(e.target.value)}
                  placeholder="pass / fail"
                />
                <Input
                  label="Context Note"
                  value={dagRecordContext}
                  onChange={(e) => setDagRecordContext(e.target.value)}
                />
                <Button
                  size="sm"
                  fullWidth
                  icon="add_circle"
                  loading={busyKey === "dag.record"}
                  disabled={!!busyKey}
                  onClick={handleDagRecord}
                >
                  Record Node
                </Button>
              </div>

              <div className="rounded-lg border border-border-subtle bg-bg p-3 space-y-2.5">
                <p className="text-xs font-semibold text-text-main">Fork DAG Branch</p>
                <Input
                  label="Target Node ID"
                  value={dagForkNodeId}
                  onChange={(e) => setDagForkNodeId(e.target.value)}
                  placeholder="dag_..."
                />
                <Input
                  label="New Session ID (optional)"
                  value={dagForkNewSession}
                  onChange={(e) => setDagForkNewSession(e.target.value)}
                />
                <Input
                  label="Fork Note"
                  value={dagForkNote}
                  onChange={(e) => setDagForkNote(e.target.value)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  fullWidth
                  icon="call_split"
                  loading={busyKey === "dag.fork"}
                  disabled={!!busyKey}
                  onClick={handleDagFork}
                >
                  Fork Branch
                </Button>
              </div>

              <div className="rounded-lg border border-border-subtle bg-bg p-3 space-y-2.5">
                <p className="text-xs font-semibold text-text-main">Counterfactual Policy Replay</p>
                <Input
                  label="Target Counterfactual Model"
                  value={dagReplayModel}
                  onChange={(e) => setDagReplayModel(e.target.value)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  fullWidth
                  icon="replay"
                  loading={busyKey === "dag.replay"}
                  disabled={!!busyKey}
                  onClick={handleDagReplay}
                >
                  Run Policy Replay
                </Button>
              </div>
            </div>

            <JsonOutput title="DAG Operation Output" data={dagActionResult} />
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Card
              title="Sleep-Time Compute Consolidation"
              subtitle="Run offline trace consolidation and optional regression verification"
              icon="bedtime"
            >
              <div className="space-y-3">
                <Toggle
                  checked={sleepRunRegression}
                  onChange={setSleepRunRegression}
                  label="Run regression gate during consolidation"
                  description="Validates consolidated artifacts against Chronos regression fixtures"
                />
                <Button
                  size="sm"
                  icon="play_arrow"
                  loading={busyKey === "sleep.compute"}
                  disabled={!!busyKey}
                  onClick={handleSleepCompute}
                >
                  Run Sleep Compute Cycle
                </Button>
                <JsonOutput title="Sleep Compute Report" data={sleepResult} />
              </div>
            </Card>

            <Card
              title="Skill Distillation Runner"
              subtitle="Distill a verified multi-step workflow into a reusable skill draft"
              icon="auto_awesome"
            >
              <div className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    label="Session ID"
                    value={distillSessionId}
                    onChange={(e) => setDistillSessionId(e.target.value)}
                  />
                  <Input
                    label="Title"
                    value={distillTitle}
                    onChange={(e) => setDistillTitle(e.target.value)}
                  />
                </div>
                <Input
                  label="Goal"
                  value={distillGoal}
                  onChange={(e) => setDistillGoal(e.target.value)}
                />
                <Input
                  label="Files Touched (comma-separated)"
                  value={distillFiles}
                  onChange={(e) => setDistillFiles(e.target.value)}
                />
                <div>
                  <label className="text-sm font-medium text-text-main block mb-1">
                    Steps (one per line)
                  </label>
                  <textarea
                    rows={3}
                    value={distillSteps}
                    onChange={(e) => setDistillSteps(e.target.value)}
                    className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs text-text-main"
                  />
                </div>
                <div>
                  <label className="text-sm font-medium text-text-main block mb-1">
                    Commands (one per line)
                  </label>
                  <textarea
                    rows={2}
                    value={distillCommands}
                    onChange={(e) => setDistillCommands(e.target.value)}
                    className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs font-mono text-text-main"
                  />
                </div>
                <Button
                  size="sm"
                  icon="auto_awesome"
                  loading={busyKey === "skill.distill"}
                  disabled={!!busyKey}
                  onClick={handleSkillDistill}
                >
                  Distill Skill Draft
                </Button>
                <JsonOutput title="Distilled Skill Draft" data={distillResult} />
              </div>
            </Card>
          </div>
        </div>
      )}

      {activeTab === "lab" && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Card
              title="Intent Contract & EVOI Interrupt Gate"
              subtitle="Verify negative path constraints and Expected Value of Information interrupt gating"
              icon="gavel"
            >
              <div className="space-y-2.5">
                <Input
                  label="Goal"
                  value={contractGoal}
                  onChange={(e) => setContractGoal(e.target.value)}
                />
                <Input
                  label="Invariants (comma-separated)"
                  value={contractInvariants}
                  onChange={(e) => setContractInvariants(e.target.value)}
                />
                <Input
                  label="Negative Constraints / Forbidden Paths (comma-separated)"
                  value={contractNegative}
                  onChange={(e) => setContractNegative(e.target.value)}
                />
                <Input
                  label="Touched Paths (comma-separated)"
                  value={contractTouched}
                  onChange={(e) => setContractTouched(e.target.value)}
                />
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <Select
                    label="Reversibility"
                    options={[
                      { value: "reversible", label: "Reversible" },
                      { value: "irreversible", label: "Irreversible" },
                    ]}
                    value={contractReversibility}
                    onChange={(e) => setContractReversibility(e.target.value)}
                  />
                  <Input
                    label="Uncertainty"
                    value={contractUncertainty}
                    onChange={(e) => setContractUncertainty(e.target.value)}
                  />
                  <Input
                    label="Expected Loss ($)"
                    value={contractExpectedLoss}
                    onChange={(e) => setContractExpectedLoss(e.target.value)}
                  />
                  <Input
                    label="Interrupt Cost ($)"
                    value={contractInterruptCost}
                    onChange={(e) => setContractInterruptCost(e.target.value)}
                  />
                </div>
                <Button
                  size="sm"
                  icon="verified_user"
                  loading={busyKey === "contract.check"}
                  disabled={!!busyKey}
                  onClick={handleContractCheck}
                >
                  Evaluate Contract & EVOI
                </Button>
                <JsonOutput title="Contract & EVOI Verdict" data={contractResult} />
              </div>
            </Card>

            <Card
              title="Z3 SMT-LIB2 & Verilator Formal Oracle"
              subtitle="Execute real Z3 satisfiability checks or probe Verilator RTL availability"
              icon="functions"
            >
              <div className="space-y-3">
                <Select
                  label="Oracle Mode"
                  options={Z3_MODE_OPTIONS}
                  value={z3Mode}
                  onChange={(e) => setZ3Mode(e.target.value)}
                />
                {z3Mode === "smt2" && (
                  <div>
                    <label className="text-sm font-medium text-text-main block mb-1">
                      SMT-LIB2 Formula
                    </label>
                    <textarea
                      rows={6}
                      value={z3Smt2}
                      onChange={(e) => setZ3Smt2(e.target.value)}
                      className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs font-mono text-text-main"
                    />
                  </div>
                )}
                {z3Mode === "invariant" && (
                  <>
                    <div>
                      <label className="text-sm font-medium text-text-main block mb-1">
                        Declarations (one per line)
                      </label>
                      <textarea
                        rows={3}
                        value={z3Declarations}
                        onChange={(e) => setZ3Declarations(e.target.value)}
                        className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs font-mono text-text-main"
                      />
                    </div>
                    <div>
                      <label className="text-sm font-medium text-text-main block mb-1">
                        Assertions (one per line)
                      </label>
                      <textarea
                        rows={3}
                        value={z3Assertions}
                        onChange={(e) => setZ3Assertions(e.target.value)}
                        className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs font-mono text-text-main"
                      />
                    </div>
                  </>
                )}
                <Toggle
                  checked={z3ProbeVerilator}
                  onChange={setZ3ProbeVerilator}
                  label="Include Verilator probe"
                />
                <Button
                  size="sm"
                  icon="functions"
                  loading={busyKey === "z3.verify"}
                  disabled={!!busyKey}
                  onClick={handleZ3Verify}
                >
                  Run Formal Oracle
                </Button>
                <JsonOutput title="Z3 / Verilator Output" data={z3Result} />
              </div>
            </Card>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Card
              title="Red-Team Regression Suite & Brier Bounty"
              subtitle="Execute Chronos regression checks and calibrated breaker bounty tournaments"
              icon="bug_report"
            >
              <div className="space-y-4">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="flex-1 min-w-[160px]">
                    <Input
                      label="Regression Suite"
                      value={regressionSuite}
                      onChange={(e) => setRegressionSuite(e.target.value)}
                      placeholder="all"
                    />
                  </div>
                  <Button
                    size="md"
                    variant="secondary"
                    icon="fact_check"
                    loading={busyKey === "regression.run"}
                    disabled={!!busyKey}
                    onClick={handleRegressionRun}
                  >
                    Run Regression Suite
                  </Button>
                </div>
                <JsonOutput title="Regression Report" data={regressionResult} />

                <div className="border-t border-border-subtle pt-4 space-y-2.5">
                  <p className="text-xs font-semibold text-text-main">Brier Bounty Breaker Tournament</p>
                  <div>
                    <label className="text-xs font-medium text-text-muted block mb-1">
                      Coder Patch
                    </label>
                    <textarea
                      rows={2}
                      value={bountyPatch}
                      onChange={(e) => setBountyPatch(e.target.value)}
                      className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs font-mono text-text-main"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-text-muted block mb-1">
                      Breaker Candidates JSON
                    </label>
                    <textarea
                      rows={5}
                      value={bountyCandidatesText}
                      onChange={(e) => setBountyCandidatesText(e.target.value)}
                      className="w-full rounded-[10px] border border-border bg-bg p-2.5 text-xs font-mono text-text-main"
                    />
                  </div>
                  <Button
                    size="sm"
                    icon="military_tech"
                    loading={busyKey === "bounty.run"}
                    disabled={!!busyKey}
                    onClick={handleBountyRun}
                  >
                    Run Brier Bounty
                  </Button>
                  <JsonOutput title="Brier Bounty Result" data={bountyResult} />
                </div>
              </div>
            </Card>

            <Card
              title="Seeded Deterministic Simulation (DST) Chaos Lab"
              subtitle="Replay deterministic PRNG + virtual-clock chaos faults with verifiable trace digests"
              icon="science"
            >
              <div className="space-y-3">
                <Input
                  label="Deterministic Seed"
                  value={dstSeed}
                  onChange={(e) => setDstSeed(e.target.value)}
                  placeholder="42"
                />
                <Select
                  label="Chaos Scenario"
                  options={DST_SCENARIO_OPTIONS}
                  value={dstScenario}
                  onChange={(e) => setDstScenario(e.target.value)}
                />
                <Button
                  size="sm"
                  icon="bolt"
                  loading={busyKey === "dst.run"}
                  disabled={!!busyKey}
                  onClick={handleDstRun}
                >
                  Run DST Chaos Simulation
                </Button>
                {(dstResult?.simulation?.traceDigest || dstResult?.traceDigest) && (
                  <div className="rounded-lg border border-border-subtle bg-bg px-3 py-2 text-xs">
                    <span className="text-text-muted">Trace Digest: </span>
                    <code className="font-mono text-primary break-all">
                      {dstResult?.simulation?.traceDigest || dstResult?.traceDigest}
                    </code>
                  </div>
                )}
                <JsonOutput title="DST Simulation Trace" data={dstResult} />
              </div>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
