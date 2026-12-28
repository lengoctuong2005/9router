import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { authorizeAdminRequest } from "@/lib/auth/nativeAdminGuard";
import { getSettings, updateSettings } from "@/lib/localDb";
import { redactSecretText } from "open-sse/utils/secretRedactor.js";
import { callTelegramApi } from "@/lib/telegram/api";
import { isValidTelegramBotToken, withTelegramSettingsLock } from "@/lib/telegram/security";
import {
  startTelegramBot,
  stopTelegramBot,
  restartTelegramBot,
  getTelegramStatus,
  generatePairingCode,
} from "@/lib/telegram/botManager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_PERMISSION_MODES = new Set(["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk"]);

function maskToken(token) {
  if (!token || typeof token !== "string") return "";
  const trimmed = token.trim();
  if (trimmed.length <= 12) return "***";
  return `${trimmed.slice(0, 8)}***${trimmed.slice(-4)}`;
}

function normalizeChatIds(raw) {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((v) => String(v).trim()).filter((v) => /^-?\d+$/.test(v))));
  }
  if (typeof raw === "string") {
    return Array.from(
      new Set(
        raw
          .split(/[,\s]+/)
          .map((v) => v.trim())
          .filter((v) => /^-?\d+$/.test(v))
      )
    );
  }
  return [];
}

async function buildResponsePayload() {
  const settings = await getSettings();
  const dbToken = typeof settings.telegramBotToken === "string" ? settings.telegramBotToken.trim() : "";
  const envToken = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const effectiveToken = dbToken || envToken;
  return {
    config: {
      enabled: settings.telegramEnabled === true,
      configured: Boolean(effectiveToken),
      tokenSource: dbToken ? "db" : envToken ? "env" : "none",
      maskedToken: maskToken(effectiveToken),
      allowedChatIds: Array.isArray(settings.telegramAllowedChatIds) ? settings.telegramAllowedChatIds : [],
      workDir: settings.telegramWorkDir || process.cwd(),
      claudeEnabled: settings.telegramClaudeEnabled !== false,
      claudeModel: settings.telegramClaudeModel || "",
      claudePermissionMode: settings.telegramClaudePermissionMode || "acceptEdits",
      terminalEnabled: settings.telegramTerminalEnabled !== false,
    },
    runtime: getTelegramStatus(),
  };
}

export async function GET(request) {
  const auth = await authorizeAdminRequest(request, { requireWriteOrigin: false });
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json(await buildResponsePayload(), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return NextResponse.json({ error: redactSecretText(err?.message || "Failed to load Telegram status") }, { status: 500 });
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, { requireWriteOrigin: true });
  if (!auth.ok) return auth.response;

  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    const action = typeof body?.action === "string" ? body.action : "";

    if (action === "testToken") {
      const settings = await getSettings();
      const candidate = typeof body.botToken === "string" && body.botToken.trim()
        ? body.botToken.trim()
        : (settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || "").trim();
      if (!candidate) {
        return NextResponse.json({ error: "Bot token is required" }, { status: 400 });
      }
      if (!isValidTelegramBotToken(candidate)) {
        return NextResponse.json({ error: "Invalid Telegram bot token format" }, { status: 400 });
      }
      const me = await callTelegramApi(candidate, "getMe");
      return NextResponse.json({ ok: true, bot: { id: me.id, username: me.username, firstName: me.first_name } });
    }

    if (action === "generatePairCode") {
      const pairing = generatePairingCode();
      return NextResponse.json({ ok: true, pairing, ...(await buildResponsePayload()) });
    }

    if (action === "removeChatId") {
      const target = String(body.chatId || "").trim();
      if (!/^-?\d+$/.test(target)) {
        return NextResponse.json({ error: "Valid chat ID is required" }, { status: 400 });
      }
      await withTelegramSettingsLock(async () => {
        const settings = await getSettings();
        const nextIds = (settings.telegramAllowedChatIds || []).filter((id) => String(id) !== target);
        await updateSettings({ telegramAllowedChatIds: nextIds });
      });
      if (getTelegramStatus().running) await restartTelegramBot();
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "save") {
      const updates = {};
      if (typeof body.enabled === "boolean") updates.telegramEnabled = body.enabled;
      if (typeof body.botToken === "string" && body.botToken.trim()) {
        if (!isValidTelegramBotToken(body.botToken.trim())) {
          return NextResponse.json({ error: "Invalid Telegram bot token format" }, { status: 400 });
        }
        updates.telegramBotToken = body.botToken.trim();
      } else if (body.clearToken === true) {
        updates.telegramBotToken = "";
      }
      if (body.allowedChatIds !== undefined) {
        updates.telegramAllowedChatIds = normalizeChatIds(body.allowedChatIds);
      }
      if (typeof body.workDir === "string") {
        const trimmedDir = body.workDir.trim();
        if (trimmedDir) {
          const resolved = path.resolve(trimmedDir);
          if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
            return NextResponse.json({ error: "Working directory does not exist" }, { status: 400 });
          }
          updates.telegramWorkDir = resolved;
        } else {
          updates.telegramWorkDir = "";
        }
      }
      if (typeof body.claudeEnabled === "boolean") updates.telegramClaudeEnabled = body.claudeEnabled;
      if (typeof body.claudeModel === "string") updates.telegramClaudeModel = body.claudeModel.trim();
      if (typeof body.claudePermissionMode === "string") {
        if (!VALID_PERMISSION_MODES.has(body.claudePermissionMode)) {
          return NextResponse.json({ error: "Invalid Claude permission mode" }, { status: 400 });
        }
        updates.telegramClaudePermissionMode = body.claudePermissionMode;
      }
      if (typeof body.terminalEnabled === "boolean") updates.telegramTerminalEnabled = body.terminalEnabled;

      const current = await withTelegramSettingsLock(async () => {
        await updateSettings(updates);
        return getSettings();
      });
      if (current.telegramEnabled) {
        await restartTelegramBot();
      } else {
        stopTelegramBot();
      }
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "start") {
      const settings = await getSettings();
      const unsavedToken = typeof body.botToken === "string" ? body.botToken.trim() : "";
      const existingToken =
        (typeof settings.telegramBotToken === "string" ? settings.telegramBotToken.trim() : "") ||
        String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
      const candidateToken = unsavedToken || existingToken;
      if (!candidateToken) {
        return NextResponse.json({ error: "Telegram bot token is not configured" }, { status: 400 });
      }
      if (unsavedToken) {
        if (!isValidTelegramBotToken(unsavedToken)) {
          return NextResponse.json({ error: "Invalid Telegram bot token format" }, { status: 400 });
        }
        await callTelegramApi(unsavedToken, "getMe");
        await withTelegramSettingsLock(() => updateSettings({ telegramBotToken: unsavedToken }));
      }
      await startTelegramBot();
      await withTelegramSettingsLock(() => updateSettings({ telegramEnabled: true }));
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "stop") {
      await withTelegramSettingsLock(async () => {
        await updateSettings({ telegramEnabled: false });
        stopTelegramBot();
      });
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "restart") {
      await restartTelegramBot();
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "restartClaude") {
      const settings = await getSettings();
      const st = globalThis.__9routerTelegramBot;
      if (!st?.running || settings.telegramClaudeEnabled === false) {
        return NextResponse.json({ error: "Claude bridge is disabled or bot is stopped" }, { status: 409 });
      }
      st.claude.restart({ resume: false });
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "restartTerminal") {
      const settings = await getSettings();
      const st = globalThis.__9routerTelegramBot;
      if (!st?.running || settings.telegramTerminalEnabled === false) {
        return NextResponse.json({ error: "Terminal is disabled or bot is stopped" }, { status: 409 });
      }
      st.terminal.restart();
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: redactSecretText(err?.message || "Telegram operation failed") }, { status: 500 });
  }
}
