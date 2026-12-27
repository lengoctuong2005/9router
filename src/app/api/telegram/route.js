import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { authorizeAdminRequest } from "@/lib/auth/nativeAdminGuard";
import { getSettings, updateSettings } from "@/lib/localDb";
import { callTelegramApi } from "@/lib/telegram/api";
import {
  isValidTelegramBotToken,
  sanitizeTelegramOutput,
  withTelegramSettingsLock,
} from "@/lib/telegram/security";
import {
  startTelegramBot,
  stopTelegramBot,
  restartTelegramBot,
  getTelegramStatus,
  generatePairingCode,
  stopChatClaude,
  stopChatTerminal,
  stopChatSessions,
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
    return Array.from(new Set(raw.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v))));
  }
  if (typeof raw === "string") {
    return Array.from(
      new Set(
        raw
          .split(/[,\s]+/)
          .map((v) => v.trim())
          .filter((v) => /^\d+$/.test(v))
      )
    );
  }
  return [];
}

function getEffectiveToken(settings) {
  const dbToken = typeof settings?.telegramBotToken === "string" ? settings.telegramBotToken.trim() : "";
  const envToken = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  return dbToken || envToken;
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
  } catch {
    return NextResponse.json({ error: "Failed to load Telegram status" }, { status: 500 });
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, { requireWriteOrigin: true });
  if (!auth.ok) return auth.response;

  let activeToken = "";
  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || typeof body.action !== "string" || !body.action.trim()) {
      return NextResponse.json({ error: "Action is required" }, { status: 400 });
    }
    const action = body.action.trim();

    if (action === "testToken") {
      const settings = await getSettings();
      const candidate = typeof body.botToken === "string" && body.botToken.trim()
        ? body.botToken.trim()
        : getEffectiveToken(settings);
      if (!candidate) {
        return NextResponse.json({ error: "Bot token is required" }, { status: 400 });
      }
      if (!isValidTelegramBotToken(candidate)) {
        return NextResponse.json({ error: "Invalid Telegram bot token format" }, { status: 400 });
      }
      activeToken = candidate;
      const me = await callTelegramApi(candidate, "getMe");
      return NextResponse.json({ ok: true, bot: { id: me.id, username: me.username, firstName: me.first_name } });
    }

    if (action === "generatePairCode") {
      const pairing = generatePairingCode();
      return NextResponse.json({ ok: true, pairing, ...(await buildResponsePayload()) });
    }

    if (action === "removeChatId") {
      const target = String(body.chatId || "").trim();
      if (!/^\d+$/.test(target)) {
        return NextResponse.json({ error: "Valid private chat ID is required" }, { status: 400 });
      }
      await withTelegramSettingsLock(async () => {
        const settings = await getSettings();
        const nextIds = (settings.telegramAllowedChatIds || []).filter((id) => String(id) !== target);
        await updateSettings({ telegramAllowedChatIds: nextIds });
      });
      stopChatSessions(target);
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "save") {
      const updates = {};
      if (typeof body.enabled === "boolean") updates.telegramEnabled = body.enabled;
      if (typeof body.botToken === "string" && body.botToken.trim()) {
        const trimmedToken = body.botToken.trim();
        if (!isValidTelegramBotToken(trimmedToken)) {
          return NextResponse.json({ error: "Invalid Telegram bot token format" }, { status: 400 });
        }
        updates.telegramBotToken = trimmedToken;
        activeToken = trimmedToken;
      } else if (body.clearToken === true) {
        updates.telegramBotToken = "";
        if (!String(process.env.TELEGRAM_BOT_TOKEN || "").trim()) {
          updates.telegramEnabled = false;
        }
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

      const { previousAllowed, current } = await withTelegramSettingsLock(async () => {
        const prev = await getSettings();
        await updateSettings(updates);
        const next = await getSettings();
        return {
          previousAllowed: Array.isArray(prev.telegramAllowedChatIds) ? prev.telegramAllowedChatIds.map(String) : [],
          current: next,
        };
      });

      activeToken = activeToken || getEffectiveToken(current);

      if (updates.telegramAllowedChatIds !== undefined) {
        const nextSet = new Set(normalizeChatIds(current.telegramAllowedChatIds));
        for (const oldId of previousAllowed) {
          if (!nextSet.has(oldId)) stopChatSessions(oldId);
        }
      }

      if (current.telegramClaudeEnabled === false) {
        const st = globalThis.__9routerTelegramBot;
        for (const chatId of Array.from(st?.claudeChats?.keys() || [])) stopChatClaude(chatId);
      }
      if (current.telegramTerminalEnabled === false) {
        const st = globalThis.__9routerTelegramBot;
        for (const chatId of Array.from(st?.terminalChats?.keys() || [])) stopChatTerminal(chatId);
      }

      if (current.telegramEnabled && activeToken) {
        await restartTelegramBot();
      } else {
        stopTelegramBot();
      }
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "start") {
      const providedToken = typeof body.botToken === "string" ? body.botToken.trim() : "";
      if (providedToken) {
        if (!isValidTelegramBotToken(providedToken)) {
          return NextResponse.json({ error: "Invalid Telegram bot token format" }, { status: 400 });
        }
        activeToken = providedToken;
        await callTelegramApi(providedToken, "getMe");
        await withTelegramSettingsLock(async () => {
          await updateSettings({ telegramBotToken: providedToken, telegramEnabled: true });
          await restartTelegramBot();
        });
        return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
      }
      const errResp = await withTelegramSettingsLock(async () => {
        const current = await getSettings();
        activeToken = getEffectiveToken(current);
        if (!activeToken) {
          return NextResponse.json({ error: "Telegram bot token is not configured" }, { status: 400 });
        }
        await startTelegramBot();
        await updateSettings({ telegramEnabled: true });
        return null;
      });
      if (errResp) return errResp;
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
      const errResp = await withTelegramSettingsLock(async () => {
        const current = await getSettings();
        activeToken = getEffectiveToken(current);
        if (!activeToken) {
          return NextResponse.json({ error: "Telegram bot token is not configured" }, { status: 400 });
        }
        await restartTelegramBot();
        await updateSettings({ telegramEnabled: true });
        return null;
      });
      if (errResp) return errResp;
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "stopClaude") {
      const st = globalThis.__9routerTelegramBot;
      for (const chatId of Array.from(st?.claudeChats?.keys() || [])) stopChatClaude(chatId);
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "stopTerminal") {
      const st = globalThis.__9routerTelegramBot;
      for (const chatId of Array.from(st?.terminalChats?.keys() || [])) stopChatTerminal(chatId);
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "restartClaude") {
      const st = globalThis.__9routerTelegramBot;
      const settings = await getSettings();
      if (!st?.running) {
        return NextResponse.json({ error: "Start the Telegram bot first" }, { status: 409 });
      }
      if (settings.telegramClaudeEnabled === false) {
        return NextResponse.json({ error: "Claude bridge is disabled in settings" }, { status: 409 });
      }
      for (const chatId of Array.from(st?.claudeChats?.keys() || [])) stopChatClaude(chatId);
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    if (action === "restartTerminal") {
      const st = globalThis.__9routerTelegramBot;
      const settings = await getSettings();
      if (!st?.running) {
        return NextResponse.json({ error: "Start the Telegram bot first" }, { status: 409 });
      }
      if (settings.telegramTerminalEnabled === false) {
        return NextResponse.json({ error: "Terminal is disabled in settings" }, { status: 409 });
      }
      for (const chatId of Array.from(st?.terminalChats?.keys() || [])) stopChatTerminal(chatId);
      return NextResponse.json({ ok: true, ...(await buildResponsePayload()) });
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 });
  } catch (err) {
    const safeError = sanitizeTelegramOutput(err?.message || "Telegram operation failed", activeToken);
    return NextResponse.json({ error: safeError }, { status: 500 });
  }
}
