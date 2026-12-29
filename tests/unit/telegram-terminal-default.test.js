import { describe, it, expect } from "vitest";
import { mergeWithDefaults } from "@/lib/db/repos/settingsRepo";

describe("Telegram terminal default", () => {
  it("keeps the Telegram terminal off when the setting is missing", () => {
    expect(mergeWithDefaults({}).telegramTerminalEnabled).toBe(false);
  });

  it("keeps an explicit opt-in to the Telegram terminal", () => {
    expect(mergeWithDefaults({ telegramTerminalEnabled: true }).telegramTerminalEnabled).toBe(true);
  });
});
