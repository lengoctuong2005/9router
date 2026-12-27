const MAX_DRIFT_ENTRIES = 500;
const driftMap = (globalThis._9routerCatalogDrift ??= new Map());
const logitBaselineMap = (globalThis._9routerLogitBaselines ??= new Map());

const BOOLEAN_FIELDS = ["vision", "image", "pdf", "audioInput", "videoInput", "audio", "toolCall", "reasoning"];
const NUMERIC_LIMIT_FIELDS = ["contextWindow", "maxOutput"];

const MODALITY_PATTERNS = [
  { field: "vision", regex: /\b(image|vision|multimodal)\b/i },
  { field: "pdf", regex: /\b(pdf|document)\b/i },
  { field: "audioInput", regex: /\b(audio|speech|voice)\b/i },
  { field: "videoInput", regex: /\b(video)\b/i },
];

const UNSUPPORTED_RE = /(not\s+support|unsupported|does\s+not\s+support|invalid\s+modality|cannot\s+process|not\s+allowed)/i;
const CONTEXT_EXCEEDED_RE = /(context[_\s-]?length|maximum\s+context|too\s+many\s+tokens|token\s+limit|exceeds?\s+the\s+model)/i;
const CONTEXT_NUMBER_RE = /(?:limit|maximum|max|exceeded|context(?:\s+length)?)\s*(?:is|of|:)?\s*(\d{4,7})\s*(?:tokens?)?/i;

function makeKey(provider, model) {
  return `${String(provider || "").toLowerCase()}:${String(model || "").toLowerCase()}`;
}

function recordDriftEntry(provider, model, overridePatch, newFindings) {
  const key = makeKey(provider, model);
  if (!driftMap.has(key) && driftMap.size >= MAX_DRIFT_ENTRIES) {
    const oldestKey = driftMap.keys().next().value;
    if (oldestKey !== undefined) driftMap.delete(oldestKey);
  }
  const prev = driftMap.get(key);
  const override = { ...(prev?.override || {}), ...overridePatch };
  const findings = [...(prev?.findings || []), ...newFindings].slice(-20);
  const entry = {
    key,
    provider: String(provider || ""),
    model: String(model || ""),
    override,
    findings,
    hits: (prev?.hits || 0) + 1,
    updatedAt: Date.now(),
  };
  driftMap.set(key, entry);
  return entry;
}

export function detectCatalogDrift(liveCapabilities, storedCapabilities) {
  if (!liveCapabilities || !storedCapabilities) {
    return { hasDrift: false, diffs: [] };
  }
  const diffs = [];
  for (const field of BOOLEAN_FIELDS) {
    if (typeof liveCapabilities[field] === "boolean" && typeof storedCapabilities[field] === "boolean") {
      if (liveCapabilities[field] !== storedCapabilities[field]) {
        diffs.push({ field, stored: storedCapabilities[field], live: liveCapabilities[field] });
      }
    }
  }
  for (const field of NUMERIC_LIMIT_FIELDS) {
    const liveVal = liveCapabilities[field];
    const storedVal = storedCapabilities[field];
    if (typeof liveVal === "number" && Number.isFinite(liveVal) && typeof storedVal === "number" && Number.isFinite(storedVal)) {
      if (liveVal !== storedVal) {
        diffs.push({ field, stored: storedVal, live: liveVal });
      }
    }
  }
  return { hasDrift: diffs.length > 0, diffs };
}

export function probeModelCapabilityDrift({
  provider,
  model,
  observedError = "",
  observedStatus = null,
  observedFeatures = null,
  storedCapabilities = null,
} = {}) {
  const key = makeKey(provider, model);
  if (!provider || !model) {
    return { detected: false, key, override: null, findings: [] };
  }

  const errorText = typeof observedError === "string"
    ? observedError
    : (observedError?.message || JSON.stringify(observedError || ""));
  const overridePatch = {};
  const newFindings = [];

  if ((observedStatus === 400 || observedStatus === 422) && errorText && UNSUPPORTED_RE.test(errorText)) {
    for (const { field, regex } of MODALITY_PATTERNS) {
      if (regex.test(errorText)) {
        if (!storedCapabilities || storedCapabilities[field] !== false) {
          overridePatch[field] = false;
          newFindings.push({
            type: "modality_unsupported",
            field,
            stored: storedCapabilities?.[field] ?? true,
            observed: false,
            status: observedStatus,
          });
        }
      }
    }
  }

  if (errorText && CONTEXT_EXCEEDED_RE.test(errorText)) {
    const match = errorText.match(CONTEXT_NUMBER_RE);
    const observedLimit = match ? Number.parseInt(match[1], 10) : null;
    const storedLimit = storedCapabilities?.contextWindow ?? null;
    if (
      observedLimit &&
      Number.isFinite(observedLimit) &&
      (storedLimit === null || observedLimit < storedLimit)
    ) {
      overridePatch.contextWindow = observedLimit;
      newFindings.push({
        type: "context_window_exceeded",
        field: "contextWindow",
        stored: storedLimit,
        observed: observedLimit,
        status: observedStatus,
      });
    } else if (!observedLimit) {
      overridePatch.contextWindowExceeded = true;
      newFindings.push({
        type: "context_window_exceeded",
        field: "contextWindow",
        stored: storedLimit,
        observed: null,
        status: observedStatus,
      });
    }
  }

  if (observedFeatures && storedCapabilities) {
    const { hasDrift, diffs } = detectCatalogDrift(observedFeatures, storedCapabilities);
    if (hasDrift) {
      for (const diff of diffs) {
        overridePatch[diff.field] = diff.live;
        newFindings.push({
          type: "feature_drift",
          field: diff.field,
          stored: diff.stored,
          observed: diff.live,
          status: observedStatus,
        });
      }
    }
  }

  if (newFindings.length === 0) {
    return { detected: false, key, override: null, findings: [] };
  }

  const entry = recordDriftEntry(provider, model, overridePatch, newFindings);
  return {
    detected: true,
    key: entry.key,
    override: { ...entry.override },
    findings: newFindings,
  };
}

export function getRuntimeDriftOverride(provider, model) {
  if (!provider || !model) return null;
  const entry = driftMap.get(makeKey(provider, model));
  return entry ? { ...entry.override } : null;
}

export function listDriftFindings() {
  const out = [];
  for (const entry of driftMap.values()) {
    out.push({
      key: entry.key,
      provider: entry.provider,
      model: entry.model,
      override: { ...entry.override },
      findings: [...entry.findings],
      hits: entry.hits,
      updatedAt: entry.updatedAt,
    });
  }
  return out;
}

export function resetDriftProbeState() {
  driftMap.clear();
  logitBaselineMap.clear();
}

export function persistDriftOverride(db, entry) {
  if (!db || typeof db.run !== "function" || !entry?.provider || !entry?.model) {
    return null;
  }
  const key = entry.key || makeKey(entry.provider, entry.model);
  const override = entry.override && typeof entry.override === "object" ? entry.override : {};
  const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now();
  const hasExplicitHits = Number.isFinite(entry.hits) && entry.hits > 0;
  const hitsVal = hasExplicitHits ? Math.trunc(entry.hits) : 1;

  db.run(
    `INSERT INTO model_drift_overrides (key, provider, model, override_json, hits, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       provider = excluded.provider,
       model = excluded.model,
       override_json = excluded.override_json,
       hits = CASE WHEN ? THEN excluded.hits ELSE model_drift_overrides.hits + 1 END,
       updated_at = excluded.updated_at`,
    [
      key,
      String(entry.provider),
      String(entry.model),
      JSON.stringify(override),
      hitsVal,
      updatedAt,
      hasExplicitHits ? 1 : 0,
    ]
  );

  return {
    key,
    provider: String(entry.provider),
    model: String(entry.model),
    override: { ...override },
    hits: hitsVal,
    updatedAt,
  };
}

export function hydrateDriftOverridesFromDb(db) {
  if (!db || typeof db.all !== "function") return 0;
  let rows = [];
  try {
    rows = db.all(
      `SELECT key, provider, model, override_json, hits, updated_at
       FROM model_drift_overrides
       ORDER BY updated_at ASC`
    );
  } catch {
    return 0;
  }

  let loaded = 0;
  for (const row of rows || []) {
    if (!row?.provider || !row?.model) continue;
    let parsedOverride;
    try {
      parsedOverride = JSON.parse(row.override_json);
    } catch {
      continue;
    }
    if (!parsedOverride || typeof parsedOverride !== "object") continue;

    const key = row.key || makeKey(row.provider, row.model);
    if (!driftMap.has(key) && driftMap.size >= MAX_DRIFT_ENTRIES) {
      const oldestKey = driftMap.keys().next().value;
      if (oldestKey !== undefined) driftMap.delete(oldestKey);
    }
    const prev = driftMap.get(key);
    driftMap.set(key, {
      key,
      provider: String(row.provider),
      model: String(row.model),
      override: { ...(prev?.override || {}), ...parsedOverride },
      findings: prev?.findings || [],
      hits: Number.isFinite(row.hits) ? row.hits : 1,
      updatedAt: Number.isFinite(row.updated_at) ? row.updated_at : Date.now(),
    });
    loaded += 1;
  }
  return loaded;
}

export function shouldPenalizeModelForRequest(provider, model, requirements = {}) {
  const override = getRuntimeDriftOverride(provider, model);
  if (!override) return false;
  if (override.logitDrift === true) {
    return { penalize: true, penalized: true, reason: "logit-drift" };
  }
  if (!requirements || typeof requirements !== "object") return false;

  for (const field of BOOLEAN_FIELDS) {
    if (requirements[field] === true && override[field] === false) {
      return true;
    }
  }

  const reqCaps = requirements.requiredCapabilities;
  if (Array.isArray(reqCaps)) {
    for (const cap of reqCaps) {
      if (override[cap] === false) return true;
    }
  } else if (reqCaps && typeof reqCaps === "object") {
    for (const field of BOOLEAN_FIELDS) {
      if (reqCaps[field] === true && override[field] === false) return true;
    }
  }

  const reqTokens = Number(
    requirements.contextTokens ??
      requirements.estimatedTokens ??
      requirements.promptTokens ??
      requirements.minContextWindow ??
      requirements.contextWindow ??
      0
  );
  if (Number.isFinite(reqTokens) && reqTokens > 0) {
    if (override.contextWindowExceeded === true) return true;
    if (typeof override.contextWindow === "number" && reqTokens > override.contextWindow) {
      return true;
    }
  }

  const reqOutput = Number(requirements.maxOutput ?? 0);
  if (
    Number.isFinite(reqOutput) &&
    reqOutput > 0 &&
    typeof override.maxOutput === "number" &&
    reqOutput > override.maxOutput
  ) {
    return true;
  }

  return false;
}

export async function scheduleCanaryProbeCheck({ probes = [], probeRunner, db = null } = {}) {
  if (!Array.isArray(probes) || typeof probeRunner !== "function") {
    return { checked: 0, driftDetected: 0, persisted: 0, results: [] };
  }

  const results = [];
  let driftDetected = 0;
  let persisted = 0;

  for (const probe of probes) {
    if (!probe || !probe.provider || !probe.model) continue;
    let outcome = null;
    try {
      outcome = await probeRunner(probe);
    } catch (err) {
      outcome = {
        observedStatus: err?.status ?? err?.statusCode ?? 400,
        observedError: err?.message || String(err),
      };
    }

    let probeResult = probeModelCapabilityDrift({
      provider: outcome?.provider ?? probe.provider,
      model: outcome?.model ?? probe.model,
      observedError: outcome?.observedError ?? outcome?.error ?? "",
      observedStatus: outcome?.observedStatus ?? outcome?.status ?? null,
      observedFeatures: outcome?.observedFeatures ?? outcome?.features ?? null,
      storedCapabilities: outcome?.storedCapabilities ?? probe.storedCapabilities ?? null,
    });

    if (!probeResult.detected && outcome?.detected && outcome?.override && typeof outcome.override === "object") {
      const entry = recordDriftEntry(
        outcome.provider ?? probe.provider,
        outcome.model ?? probe.model,
        outcome.override,
        Array.isArray(outcome.findings) ? outcome.findings : [{ type: "canary_probe", override: outcome.override }]
      );
      probeResult = {
        detected: true,
        key: entry.key,
        override: { ...entry.override },
        findings: entry.findings,
      };
    }

    if (probeResult.detected) {
      driftDetected += 1;
      if (db) {
        const entry = driftMap.get(probeResult.key);
        if (entry && persistDriftOverride(db, entry)) {
          persisted += 1;
        }
      }
    }

    results.push({
      provider: probe.provider,
      model: probe.model,
      ...probeResult,
    });
  }

  return {
    checked: results.length,
    driftDetected,
    persisted,
    results,
  };
}

function makeLogitBaselineKey(provider, model, promptSeed) {
  return `${makeKey(provider, model)}::${String(promptSeed ?? "default")}`;
}

function normalizeTopLogprobs(topLogprobs) {
  if (!topLogprobs) return new Map();

  const entries = Array.isArray(topLogprobs)
    ? topLogprobs.map((item) => [item?.token, item?.logprob])
    : topLogprobs instanceof Map
      ? Array.from(topLogprobs.entries())
      : typeof topLogprobs === "object"
        ? Object.entries(topLogprobs)
        : [];

  const valid = [];
  let maxLogprob = -Infinity;
  for (const [rawToken, rawVal] of entries) {
    const token = String(rawToken ?? "");
    const logprob = Number(rawVal);
    if (!token || !Number.isFinite(logprob)) continue;
    valid.push([token, logprob]);
    if (logprob > maxLogprob) maxLogprob = logprob;
  }

  if (valid.length === 0) return new Map();
  const weights = new Map();
  let total = 0;
  for (const [token, logprob] of valid) {
    const w = Math.exp(logprob - maxLogprob);
    if (!Number.isFinite(w) || w <= 0) continue;
    weights.set(token, (weights.get(token) || 0) + w);
    total += w;
  }

  if (total <= 0) return new Map();
  const dist = new Map();
  for (const [token, w] of weights.entries()) {
    dist.set(token, w / total);
  }
  return dist;
}

function computeJensenShannonDivergence(pDist, qDist) {
  const tokens = new Set([...pDist.keys(), ...qDist.keys()]);
  let jsd = 0;
  for (const token of tokens) {
    const p = pDist.get(token) || 0;
    const q = qDist.get(token) || 0;
    const m = 0.5 * (p + q);
    if (m <= 0) continue;
    if (p > 0) jsd += 0.5 * p * Math.log2(p / m);
    if (q > 0) jsd += 0.5 * q * Math.log2(q / m);
  }
  return Math.max(0, Number(jsd.toFixed(8)));
}

export function recordLogitBaseline({ provider, model, promptSeed = "default", topLogprobs } = {}) {
  if (!provider || !model) return null;
  const dist = normalizeTopLogprobs(topLogprobs);
  if (dist.size === 0) return null;

  const seed = String(promptSeed ?? "default");
  const baselineKey = makeLogitBaselineKey(provider, model, seed);
  if (!logitBaselineMap.has(baselineKey) && logitBaselineMap.size >= MAX_DRIFT_ENTRIES) {
    const oldestKey = logitBaselineMap.keys().next().value;
    if (oldestKey !== undefined) logitBaselineMap.delete(oldestKey);
  }

  const entry = {
    key: makeKey(provider, model),
    baselineKey,
    provider: String(provider),
    model: String(model),
    promptSeed: seed,
    distribution: dist,
    updatedAt: Date.now(),
  };
  logitBaselineMap.set(baselineKey, entry);
  return {
    key: entry.key,
    baselineKey: entry.baselineKey,
    provider: entry.provider,
    model: entry.model,
    promptSeed: entry.promptSeed,
    distribution: Object.fromEntries(entry.distribution),
    updatedAt: entry.updatedAt,
  };
}

export function verifyLogitSpotProof({
  provider,
  model,
  promptSeed = "default",
  observedTopLogprobs,
  klThreshold = 0.25,
} = {}) {
  const threshold = Number.isFinite(Number(klThreshold)) ? Number(klThreshold) : 0.25;
  const seed = String(promptSeed ?? "default");
  const key = makeKey(provider, model);
  const baselineKey = makeLogitBaselineKey(provider, model, seed);

  if (!provider || !model) {
    return {
      verified: false,
      hasBaseline: false,
      driftDetected: false,
      divergence: null,
      klThreshold: threshold,
      key,
      baselineKey,
    };
  }

  const baseline = logitBaselineMap.get(baselineKey);
  if (!baseline) {
    return {
      verified: false,
      hasBaseline: false,
      driftDetected: false,
      divergence: null,
      klThreshold: threshold,
      key,
      baselineKey,
    };
  }

  const observedDist = normalizeTopLogprobs(observedTopLogprobs);
  if (observedDist.size === 0) {
    return {
      verified: false,
      hasBaseline: true,
      driftDetected: false,
      divergence: null,
      klThreshold: threshold,
      key,
      baselineKey,
    };
  }

  const divergence = computeJensenShannonDivergence(baseline.distribution, observedDist);
  const driftDetected = divergence >= threshold;

  let entry = null;
  if (driftDetected) {
    entry = recordDriftEntry(
      provider,
      model,
      { logitDrift: true, lastLogitDivergence: divergence },
      [
        {
          type: "logit_spot_proof",
          field: "topLogprobs",
          promptSeed: seed,
          divergence,
          threshold,
        },
      ]
    );
  }

  return {
    verified: !driftDetected,
    hasBaseline: true,
    driftDetected,
    divergence,
    klThreshold: threshold,
    key,
    baselineKey,
    ...(entry ? { override: { ...entry.override }, findings: entry.findings } : {}),
  };
}

export function getLogitSpotProofs() {
  const out = [];
  for (const entry of logitBaselineMap.values()) {
    const driftEntry = driftMap.get(entry.key);
    out.push({
      key: entry.key,
      baselineKey: entry.baselineKey,
      provider: entry.provider,
      model: entry.model,
      promptSeed: entry.promptSeed,
      updatedAt: entry.updatedAt,
      logitDrift: Boolean(driftEntry?.override?.logitDrift),
      lastLogitDivergence: driftEntry?.override?.lastLogitDivergence ?? null,
    });
  }
  return out;
}

export function getDriftSummary(db = null) {
  const merged = new Map();
  if (db && typeof db.all === "function") {
    try {
      const rows = db.all(
        `SELECT key, provider, model, override_json, hits, updated_at
         FROM model_drift_overrides
         ORDER BY updated_at DESC`
      );
      for (const row of rows || []) {
        if (!row?.provider || !row?.model) continue;
        let parsedOverride = {};
        try {
          parsedOverride = JSON.parse(row.override_json);
        } catch {
          continue;
        }
        const key = row.key || makeKey(row.provider, row.model);
        merged.set(key, {
          key,
          provider: String(row.provider),
          model: String(row.model),
          override: parsedOverride && typeof parsedOverride === "object" ? parsedOverride : {},
          hits: Number.isFinite(row.hits) ? row.hits : 1,
          updatedAt: Number.isFinite(row.updated_at) ? row.updated_at : 0,
        });
      }
    } catch {}
  }

  for (const item of listDriftFindings()) {
    merged.set(item.key, {
      key: item.key,
      provider: item.provider,
      model: item.model,
      override: item.override,
      hits: item.hits,
      updatedAt: item.updatedAt,
    });
  }

  return {
    overrides: Array.from(merged.values()),
    logitProofs: getLogitSpotProofs(),
  };
}
