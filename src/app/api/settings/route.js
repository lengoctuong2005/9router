import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { isWeakSecretValue, PASSWORD_POLICY_VERSION } from "@/lib/auth/dashboardSession";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["password", "passwordPolicyVersion", "mitmSudoEncrypted", "telegramBotToken"];

const NUMERIC_BOUNDS = {
  modelsCacheTtlSec: [0, 300],
  upstreamConnectTimeoutMs: [5000, 180000],
  mcpBridgeIdleTimeoutSec: [30, 1800],
  toolPruningMaxTools: [4, 64],
};

export async function GET() {
  try {
    const settings = await getSettings();
    const { password, oidcClientSecret, telegramBotToken, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    safeSettings.telegramConfigured = !!(telegramBotToken || process.env.TELEGRAM_BOT_TOKEN);
    
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    
    return NextResponse.json({ 
      ...safeSettings, 
      enableRequestLogs,
      enableTranslator,
      hasPassword: !!password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error getting settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

const MAX_PROMPT_CONFIG_BYTES = 1024 * 1024;

function validatePromptConfig(config) {
  if (!Array.isArray(config?.presets) || typeof config.active !== "string") return "Invalid prompt presets";
  if (Buffer.byteLength(JSON.stringify(config)) > MAX_PROMPT_CONFIG_BYTES) return "Prompt presets exceed 1 MB";

  const names = new Set();
  const hasText = value => typeof value === "string" && value.trim();
  for (const preset of config.presets) {
    if (!hasText(preset?.name) || preset.name !== preset.name.trim()) return "Enter a preset name";
    const key = preset.name.toLowerCase();
    if (names.has(key)) return "Preset names must be unique";
    names.add(key);
    if (typeof preset.system !== "string" || !Array.isArray(preset.pairs)) return "Invalid prompt preset";
    if (preset.pairs.some(pair => !hasText(pair?.user) || !hasText(pair?.assistant))) {
      return "Complete both messages in each pair";
    }
  }
  if (config.presets.length ? !config.presets.some(p => p.name === config.active) : config.active !== "") {
    return "Invalid active preset";
  }
  return null;
}

export async function PATCH(request) {
  try {
    const body = await request.json();
    if (body.customPromptConfig !== undefined) {
      const error = validatePromptConfig(body.customPromptConfig);
      if (error) return NextResponse.json({ error }, { status: 400 });
      const { active, presets } = body.customPromptConfig;
      body.customPromptConfig = {
        active,
        presets: presets.map(({ name, system, pairs }) => ({
          name, system, pairs: pairs.map(({ user, assistant }) => ({ user, assistant })),
        })),
      };
    }
    if ((body.customPromptEnabled !== undefined && typeof body.customPromptEnabled !== "boolean") ||
        (body.customPrompt !== undefined && typeof body.customPrompt !== "string")) {
      return NextResponse.json({ error: "Invalid custom prompt settings" }, { status: 400 });
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of Object.keys(body)) {
      if (PROTECTED_SETTING_KEYS.includes(key) || key.startsWith("telegram")) delete body[key];
    }

    // If updating password, hash it
    if (body.newPassword) {
      const settings = await getSettings();
      const currentHash = settings.password;

      // Verify current password if it exists
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(body.currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        // Allow empty currentPassword or default "123456"
        if (body.currentPassword && body.currentPassword !== "123456") {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      if (typeof body.newPassword !== "string" || isWeakSecretValue(body.newPassword, 12)) {
        return NextResponse.json(
          { error: "Password must be at least 12 characters and not a common weak password" },
          { status: 400 }
        );
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
      body.passwordPolicyVersion = PASSWORD_POLICY_VERSION;
      delete body.newPassword;
      delete body.currentPassword;
    }

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (!body.oidcClientSecret || !String(body.oidcClientSecret).trim()) {
        delete body.oidcClientSecret;
      }
    }

    for (const [key, [min, max]] of Object.entries(NUMERIC_BOUNDS)) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
        const val = body[key];
        if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val) || val < min || val > max) {
          return NextResponse.json(
            { error: `${key} must be an integer between ${min} and ${max}` },
            { status: 400 }
          );
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "dailyBudgetUsd") && body.dailyBudgetUsd !== undefined) {
      const val = body.dailyBudgetUsd;
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 100000) {
        return NextResponse.json(
          { error: "dailyBudgetUsd must be a finite number between 0 and 100000" },
          { status: 400 }
        );
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "dailyBudgetFallbackCombo") && body.dailyBudgetFallbackCombo !== undefined) {
      const val = body.dailyBudgetFallbackCombo;
      if (typeof val !== "string" || val.length > 128) {
        return NextResponse.json(
          { error: "dailyBudgetFallbackCombo must be a string of at most 128 characters" },
          { status: 400 }
        );
      }
    }

    const settings = await updateSettings(body);
    globalThis.__9routerInvalidateModelsCache?.();

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    const { password, oidcClientSecret, telegramBotToken, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    safeSettings.telegramConfigured = !!(telegramBotToken || process.env.TELEGRAM_BOT_TOKEN);
    return NextResponse.json(safeSettings, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error updating settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
