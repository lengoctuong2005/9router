import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  providerStrategies: {},
  quotaVisibility: {},
  comboStrategy: "fallback",
  comboStickyRoundRobinLimit: 1,
  comboStrategies: {},
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  requireApiKey: true,
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:9router:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: false,
  observabilityMaxRecords: 1000,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  observabilityMaxJsonSize: 5,
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
  mitmRouterBaseUrl: DEFAULT_MITM_ROUTER_BASE,
  dnsToolEnabled: {},
  rtkEnabled: true,
  toolPruningEnabled: false,
  toolPruningMaxTools: 12,
  headroomEnabled: false,
  headroomUrl: DEFAULT_HEADROOM_URL,
  headroomCompressUserMessages: false,
  headroomTimeoutMs: 3000,
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  customPromptEnabled: false,
  customPrompt: "",
  customPromptConfig: null,
  // REA allow: replace built-in security-policy paragraphs with REA guidance.
  reaAllowEnabled: false,
  antigravityFilterBypassEnabled: true,
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  // Per-provider user header overrides applied at dispatch: { [providerId]: { headers: {..} } }
  providerOverrides: {},
  modelsCacheTtlSec: 30,
  upstreamConnectTimeoutMs: 15000,
  mcpBridgeIdleTimeoutSec: 180,
  dailyBudgetUsd: 0,
  dailyBudgetFallbackCombo: "",
  perKeyDailyBudgetUsd: 0,
  sessionBudgetUsd: 0,
  verificationReservePct: 0.15,
  runawayRpmLimit: 60,
  runawayErrorRepeatLimit: 4,
  runawayFallbackCombo: "",
  visionTileOptimizerEnabled: true,
  visionMaxDimension: 1568,
  dejaVuHintEnabled: true,
  telegramEnabled: false,
  telegramBotToken: "",
  telegramAllowedChatIds: [],
  telegramWorkDir: "",
  telegramClaudeEnabled: true,
  telegramClaudeModel: "",
  telegramClaudePermissionMode: "acceptEdits",
  telegramTerminalEnabled: false,
};

const SETTINGS_CACHE_TTL_MS = 5000;

export function invalidateSettingsCache() {
  globalThis._9routerSettingsCache = null;
}

async function readRaw() {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? parseJson(row.data, {}) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...structuredClone(DEFAULT_SETTINGS), ...(raw || {}) };
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = structuredClone(defVal);
      }
    }
  }
  if (merged.capacityAdapter && typeof merged.capacityAdapter === "object") {
    for (const capKey of Object.keys(merged.capacityAdapter)) {
      const entry = merged.capacityAdapter[capKey];
      if (Array.isArray(entry?.models)) {
        entry.models = entry.models.map((m) =>
          m === "oc/mimo-v2.5-free" ? "oc/mimo-v2.6-flash-free" : m
        );
      }
    }
  }
  const config = merged.customPromptConfig;
  if (!Array.isArray(config?.presets)) {
    merged.customPromptConfig = legacyPromptConfig(merged.customPrompt);
  } else {
    merged.customPrompt = config.presets.find(p => p?.name === config.active)?.system ?? "";
  }
  return merged;
}

function legacyPromptConfig(system) {
  if (typeof system !== "string" || !system) return { active: "", presets: [] };
  const name = "Default";
  return { active: name, presets: [{ name, system, pairs: [] }] };
}

function getRuntimeTuningPath() {
  const baseDir = process.env.DATA_DIR
    ? path.dirname(path.resolve(process.env.DATA_DIR))
    : path.join(os.homedir(), ".9router");
  return path.join(baseDir, "runtime-tuning.json");
}

export async function getSettings() {
  const db = await getAdapter();
  const cache = globalThis._9routerSettingsCache;
  if (cache && cache.adapter === db && Date.now() - cache.ts < SETTINGS_CACHE_TTL_MS) {
    return structuredClone(cache.value);
  }
  const row = db.get(`SELECT data FROM settings WHERE id = 1`);
  const merged = mergeWithDefaults(row ? parseJson(row.data, {}) : {});
  try {
    if (!fs.existsSync(getRuntimeTuningPath())) {
      syncRuntimeTuningFile(merged);
    }
  } catch {
  }
  globalThis._9routerSettingsCache = {
    adapter: db,
    value: structuredClone(merged),
    ts: Date.now(),
  };
  return structuredClone(merged);
}

function syncRuntimeTuningFile(merged) {
  try {
    const target = getRuntimeTuningPath();
    const baseDir = path.dirname(target);
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    }
    const tmp = `${target}.tmp.${process.pid}`;
    const payload = JSON.stringify({
      mcpBridgeIdleTimeoutSec: merged.mcpBridgeIdleTimeoutSec,
      upstreamConnectTimeoutMs: merged.upstreamConnectTimeoutMs,
      modelsCacheTtlSec: merged.modelsCacheTtlSec,
    });
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch {
  }
}

export async function updateSettings(updates) {
  const db = await getAdapter();
  let next;
  db.transaction(function () {
    const row = db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    next = { ...current, ...updates };
    // Legacy clients edit only the active preset's system text, never its pairs.
    if (typeof updates.customPrompt === "string" && !updates.customPromptConfig) {
      const config = current.customPromptConfig;
      const active = config?.presets?.find(p => p.name === config.active);
      if (active) active.system = updates.customPrompt;
      else next.customPromptConfig = legacyPromptConfig(updates.customPrompt);
    }
    if (next.customPromptConfig) delete next.customPrompt;
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  invalidateSettingsCache();
  const merged = mergeWithDefaults(next);
  syncRuntimeTuningFile(merged);
  return structuredClone(merged);
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

export async function exportSettings() {
  return await readRaw();
}
