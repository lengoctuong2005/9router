import { isGemini4Model } from "../../providers/capabilities.js";

export function isGemini4ModelId(model) {
  if (!model || typeof model !== "string") return false;
  const cleaned = model.trim().replace(/^[^/]+\//, "").replace(/\[[^\]]+\]$/, "").toLowerCase();
  return (
    cleaned.startsWith("gemini-4") ||
    cleaned.startsWith("gemini-pro-orchestrator") ||
    cleaned.startsWith("gemini-decision-1")
  );
}

export const GEMINI4_BANNED_SAMPLING_KEYS = Object.freeze([
  "temperature",
  "topP",
  "top_p",
  "topK",
  "top_k",
]);

export const GEMINI4_QUOTA_WEIGHTS = Object.freeze({
  hydrogen: 1.0,
  neon: 2.0,
  carbon: 2.7,
  decision: 0.5,
  default: 1.0,
});

const GEMINI4_BANNED_KEYS = Object.freeze([
  "cachedContent",
  "cachedContents",
  "cached_content",
  "cached_contents",
  "thinking_budget",
  "thinkingBudget",
  ...GEMINI4_BANNED_SAMPLING_KEYS,
]);

const THINKING_LEVEL_KEYS = Object.freeze(["thinkingLevel", "thinking_level"]);

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cloneConfigContainers(node) {
  const copy = { ...node };
  for (const gcKey of ["generationConfig", "generation_config"]) {
    if (isPlainObject(copy[gcKey])) {
      const gcCopy = { ...copy[gcKey] };
      for (const tcKey of ["thinkingConfig", "thinking_config"]) {
        if (isPlainObject(gcCopy[tcKey])) {
          gcCopy[tcKey] = { ...gcCopy[tcKey] };
        }
      }
      copy[gcKey] = gcCopy;
    }
  }
  for (const tcKey of ["thinkingConfig", "thinking_config"]) {
    if (isPlainObject(copy[tcKey])) {
      copy[tcKey] = { ...copy[tcKey] };
    }
  }
  return copy;
}

export function cloneGemini4Containers(body) {
  if (!isPlainObject(body)) return body;
  const cloned = cloneConfigContainers(body);
  if (isPlainObject(cloned.request)) {
    cloned.request = cloneConfigContainers(cloned.request);
  }
  return cloned;
}

export function getGemini4QuotaWeight(model) {
  const lower = String(model || "").toLowerCase();
  if (lower.includes("decision-1")) return GEMINI4_QUOTA_WEIGHTS.decision;
  if (lower.includes("carbon")) return GEMINI4_QUOTA_WEIGHTS.carbon;
  if (lower.includes("hydrogen") || lower.includes("argon")) return GEMINI4_QUOTA_WEIGHTS.hydrogen;
  if (lower.includes("neon") || lower.includes("orchestrator")) return GEMINI4_QUOTA_WEIGHTS.neon;
  return GEMINI4_QUOTA_WEIGHTS.default;
}

export function getGemini4ThinkingBounds(model) {
  const lower = String(model || "").toLowerCase();
  if (lower.includes("decision-1")) {
    return { allowed: ["low"], maxLevel: "low", minLevel: "low" };
  }
  if (lower.includes("carbon") || lower.includes("argon")) {
    return { allowed: ["low", "medium", "high"], maxLevel: "high", minLevel: "low" };
  }
  if (lower.includes("neon") || lower.includes("hydrogen")) {
    return { allowed: ["low", "medium", "high", "xhigh"], maxLevel: "xhigh", minLevel: "low" };
  }
  return { allowed: ["low", "medium", "high"], maxLevel: "high", minLevel: "low" };
}

function clampThinkingLevelValue(rawValue, bounds) {
  if (typeof rawValue !== "string") return null;
  const normalized = rawValue.trim().toLowerCase();
  if (!normalized) return null;
  let target;
  if (bounds.maxLevel === "low") {
    target = "low";
  } else if (normalized === "minimal" || normalized === "none" || normalized === "off") {
    target = "low";
  } else if (normalized === "xhigh" || normalized === "max" || normalized === "ultra") {
    target = bounds.allowed.includes("xhigh") ? "xhigh" : bounds.maxLevel;
  } else if (!bounds.allowed.includes(normalized)) {
    target = bounds.minLevel;
  } else {
    target = normalized;
  }
  return target === rawValue ? null : target;
}

export function sanitizeGemini4Request(body, model) {
  if (!body || typeof body !== "object" || !isGemini4Model(model)) {
    return { body, stripped: [], clamped: [] };
  }

  const stripped = [];
  const clamped = [];
  const bounds = getGemini4ThinkingBounds(model);

  const containers = [
    ["", body],
    ["generationConfig", body.generationConfig],
    ["generation_config", body.generation_config],
    ["thinkingConfig", body.thinkingConfig],
    ["thinking_config", body.thinking_config],
    ["generationConfig.thinkingConfig", body.generationConfig?.thinkingConfig],
    ["generationConfig.thinking_config", body.generationConfig?.thinking_config],
    ["generation_config.thinkingConfig", body.generation_config?.thinkingConfig],
    ["generation_config.thinking_config", body.generation_config?.thinking_config],
    ["request", body.request],
    ["request.generationConfig", body.request?.generationConfig],
    ["request.generation_config", body.request?.generation_config],
    ["request.thinkingConfig", body.request?.thinkingConfig],
    ["request.thinking_config", body.request?.thinking_config],
    ["request.generationConfig.thinkingConfig", body.request?.generationConfig?.thinkingConfig],
    ["request.generationConfig.thinking_config", body.request?.generationConfig?.thinking_config],
    ["request.generation_config.thinkingConfig", body.request?.generation_config?.thinkingConfig],
    ["request.generation_config.thinking_config", body.request?.generation_config?.thinking_config],
  ];

  for (const [prefix, target] of containers) {
    if (!target || typeof target !== "object" || Array.isArray(target)) continue;

    for (const key of GEMINI4_BANNED_KEYS) {
      if (Object.prototype.hasOwnProperty.call(target, key)) {
        const hadValue = target[key] !== undefined;
        delete target[key];
        if (hadValue) {
          stripped.push(prefix ? `${prefix}.${key}` : key);
        }
      }
    }

    for (const levelKey of THINKING_LEVEL_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(target, levelKey)) continue;
      const previous = target[levelKey];
      if (typeof previous !== "string" || !previous.trim()) {
        delete target[levelKey];
        if (previous !== undefined) {
          stripped.push(prefix ? `${prefix}.${levelKey}` : levelKey);
        }
        continue;
      }
      const nextLevel = clampThinkingLevelValue(previous, bounds);
      if (nextLevel !== null) {
        target[levelKey] = nextLevel;
        clamped.push({
          field: prefix ? `${prefix}.${levelKey}` : levelKey,
          from: previous,
          to: nextLevel,
        });
      }
    }
  }

  return { body, stripped, clamped };
}
