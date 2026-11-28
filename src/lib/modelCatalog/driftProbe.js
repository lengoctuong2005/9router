const MAX_DRIFT_ENTRIES = 500;
const driftMap = (globalThis._9routerCatalogDrift ??= new Map());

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
}
