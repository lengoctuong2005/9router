// Re-export from open-sse with localDb integration
import { getModelAliases, getComboByName, getProviderNodes, getProviderConnections } from "@/lib/localDb";
import {
  hasActiveProviderConnection,
  getProviderConnections as repoGetProviderConnections,
} from "@/lib/db/repos/connectionsRepo.js";
import { parseModel as parseModelCore, resolveModelAliasFromMap, getModelInfoCore } from "open-sse/services/model.js";
import REGISTRY from "open-sse/providers/registry/index.js";

// Local provider alias overrides (HMR-friendly, applied on top of open-sse map)
const LOCAL_PROVIDER_ALIASES = {
  xmtp: "xiaomi-tokenplan",
  "xiaomi-tokenplan": "xiaomi-tokenplan",
};

const RESERVED_PROVIDER_PREFIXES = new Set(Object.keys(LOCAL_PROVIDER_ALIASES));
for (const entry of REGISTRY) {
  RESERVED_PROVIDER_PREFIXES.add(entry.id);
  if (entry.alias) RESERVED_PROVIDER_PREFIXES.add(entry.alias);
  for (const alias of entry.aliases || []) RESERVED_PROVIDER_PREFIXES.add(alias);
}

export function parseModel(modelStr) {
  const parsed = parseModelCore(modelStr);
  if (parsed?.providerAlias && LOCAL_PROVIDER_ALIASES[parsed.providerAlias]) {
    return { ...parsed, provider: LOCAL_PROVIDER_ALIASES[parsed.providerAlias] };
  }
  return parsed;
}

/**
 * Resolve model alias from localDb
 */
export async function resolveModelAlias(alias) {
  const aliases = await getModelAliases();
  return resolveModelAliasFromMap(alias, aliases);
}

/**
 * Get full model info (parse or resolve)
 */
export async function getModelInfo(modelStr, options) {
  const parsed = parseModel(modelStr);

  if (!parsed.isAlias) {
    // Provider-node prefixes are user-defined. They must not override built-in
    // provider ids/aliases such as `cf`, `cloudflare-ai`, `openai`, or `hf`.
    if (!RESERVED_PROVIDER_PREFIXES.has(parsed.providerAlias)) {
      const openaiNodes = await getProviderNodes({ type: "openai-compatible" });
      const matchedOpenAI = openaiNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedOpenAI) {
        return { provider: matchedOpenAI.id, model: parsed.model };
      }

      const anthropicNodes = await getProviderNodes({ type: "anthropic-compatible" });
      const matchedAnthropic = anthropicNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedAnthropic) {
        return { provider: matchedAnthropic.id, model: parsed.model };
      }

      const embeddingNodes = await getProviderNodes({ type: "custom-embedding" });
      const matchedEmbedding = embeddingNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedEmbedding) {
        return { provider: matchedEmbedding.id, model: parsed.model };
      }
    }
    return {
      provider: parsed.provider,
      model: parsed.model
    };
  }

  // Check if this is a combo name before resolving as alias
  // This prevents combo names from being incorrectly routed to providers
  const combo = await getComboByName(parsed.model);
  if (combo) {
    // Return null provider to signal this should be handled as combo
    // The caller (handleChat) will detect this and handle it as combo
    return { provider: null, model: parsed.model };
  }

  const info = await getModelInfoCore(modelStr, getModelAliases);
  return options?.strictProvider ? info : fallbackToClaudeOAuth(info);
}

const CLAUDE_TIER_COMBO_MAP = [
  { pattern: /^claude-fable(?:$|[-.])/i, combo: "Fable", agModel: "gemini-4-hydrogen-high" },
  { pattern: /^claude-opus(?:$|[-.])/i, combo: "Opus", agModel: "claude-opus-5-5" },
  { pattern: /^claude-sonnet(?:$|[-.])/i, combo: "Sonnet", agModel: "claude-sonnet-5-5" },
  { pattern: /^claude-haiku(?:$|[-.])/i, combo: "Haiku", agModel: "gemini-3.8-flash-high" },
];

async function hasActiveProvider(provider) {
  if (getProviderConnections === repoGetProviderConnections) {
    return await hasActiveProviderConnection(provider);
  }
  return (await getProviderConnections({ provider, isActive: true })).length > 0;
}

export async function getComboModels(modelStr) {
  if (modelStr.includes("/")) return null;

  const combo = await getComboByName(modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    return combo.models;
  }

  const tierMatch = CLAUDE_TIER_COMBO_MAP.find((entry) => entry.pattern.test(modelStr));
  if (tierMatch && !(await hasActiveProvider("anthropic")) && !(await hasActiveProvider("claude"))) {
    const tierCombo = await getComboByName(tierMatch.combo);
    if (tierCombo && tierCombo.models && tierCombo.models.length > 0) {
      return tierCombo.models;
    }
  }
  return null;
}

async function fallbackToClaudeOAuth(info) {
  if (info?.provider !== "anthropic") return info;
  if (await hasActiveProvider("anthropic")) return info;
  if (await hasActiveProvider("claude")) return { ...info, provider: "claude" };
  const tierMatch = CLAUDE_TIER_COMBO_MAP.find((entry) => entry.pattern.test(info.model || ""));
  const fallbackModel = tierMatch ? tierMatch.agModel : "claude-sonnet-5-5";
  if (await hasActiveProvider("agy")) {
    return { provider: "agy", model: fallbackModel };
  }
  if (await hasActiveProvider("antigravity")) {
    return { provider: "antigravity", model: fallbackModel };
  }
  return info;
}
