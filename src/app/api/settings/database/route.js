import { NextResponse } from "next/server";
import { exportDb, getSettings, importDb } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { hasValidCliToken, isLocalRequest } from "@/dashboardGuard";

const PASSWORD_HEADER = "x-9r-password";

async function isCliRequest(request) {
  return isLocalRequest(request) && (await hasValidCliToken(request));
}

export async function GET(request) {
  try {
    if (!(await isCliRequest(request)) && !(await verifyDashboardPassword(request.headers.get(PASSWORD_HEADER)))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const payload = await exportDb();
    return NextResponse.json(payload, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.log("Error exporting database:", error);
    return NextResponse.json({ error: "Failed to export database" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const { password, ...payload } = parsed;
    if (!(await isCliRequest(request)) && !(await verifyDashboardPassword(password))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const { withTelegramSettingsLock } = await import("@/lib/telegram/security");
    const { restartTelegramBot, stopTelegramBot } = await import("@/lib/telegram/botManager");
    await withTelegramSettingsLock(async () => {
      const st = globalThis.__9routerTelegramBot;
      if (st) st.maintenance = true;
      stopTelegramBot();
      try {
        await importDb(payload);
      } finally {
        if (globalThis.__9routerTelegramBot) globalThis.__9routerTelegramBot.maintenance = false;
        try {
          const settings = await getSettings();
          applyOutboundProxyEnv(settings);
          if (settings.telegramEnabled && (settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN)) {
            await restartTelegramBot();
          }
        } catch (err) {
          console.warn("[Settings][DatabaseImport] Failed to re-apply runtime state:", err?.message || err);
        }
      }
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error importing database:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to import database" },
      { status: 400 }
    );
  }
}
