import { redactSecretText } from "open-sse/utils/secretRedactor.js";

const BOT_TOKEN_RE = /^\d{4,20}:[A-Za-z0-9_-]{16,128}$/;

let settingsLockChain = Promise.resolve();

export function isPrivateSender(chat, from) {
  return (
    chat?.type === "private" &&
    chat.id != null &&
    from?.id != null &&
    from.is_bot !== true &&
    String(chat.id) === String(from.id)
  );
}

export function isValidTelegramBotToken(token) {
  return typeof token === "string" && BOT_TOKEN_RE.test(token.trim());
}

export function sanitizeTelegramOutput(text, activeToken = "") {
  let out = redactSecretText(String(text ?? ""));
  const tok = typeof activeToken === "string" ? activeToken.trim() : "";
  if (tok && tok.length >= 4) {
    out = out.split(tok).join("[REDACTED]");
  }
  return out;
}

export function childEnvironment() {
  const env = {};
  for (const key of ["PATH", "HOME", "ZDOTDIR", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "COMSPEC", "PATHEXT"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

export function withTelegramSettingsLock(task) {
  const run = settingsLockChain.then(task, task);
  settingsLockChain = run.catch(() => {});
  return run;
}
