const SKIP_STATUSES = new Set([401, 402, 403, 406, 429]);
const SKIP_MSG_RE = /image|multimodal|vision|modality|unsupported|not support|reasoning_effort|deprecated|temperature|subscription|valid.*plan|embedding|quota|insufficient|model not found|context length|organization policy|disallowed|allowedmodels|failed_precondition/i;

export function classifyRealToolOutcome(outcome) {
  if (!outcome || typeof outcome !== "object") return "FAIL";
  if (
    outcome.hasCredentials === false ||
    outcome.missingCredentials === true ||
    outcome.allRateLimited === true ||
    outcome.creds === null ||
    outcome.creds === false
  ) {
    return "SKIP";
  }
  if (outcome.skip === true) return "SKIP";

  const status = Number(outcome.status);
  if (Number.isFinite(status) && (SKIP_STATUSES.has(status) || status >= 500)) {
    return "SKIP";
  }
  const msg = String(outcome.error ?? outcome.raw ?? "");
  if (status === 400 && SKIP_MSG_RE.test(msg)) {
    return "SKIP";
  }
  if (outcome.malformed === true) return "FAIL";
  if (outcome.ok === false || outcome.success === false || outcome.error) {
    return "FAIL";
  }
  if (Number.isFinite(status) && status >= 400) {
    return "FAIL";
  }
  if (Array.isArray(outcome.toolUses) && outcome.toolUses.length === 0) {
    return "SKIP";
  }
  if (typeof outcome.toolCallCount === "number" && outcome.toolCallCount === 0) {
    return "SKIP";
  }
  if (outcome.requiresToolUse === true && !outcome.toolUses?.length && !(outcome.toolCallCount > 0)) {
    return "SKIP";
  }
  if (outcome.ok === true || outcome.success === true || status === 200) {
    return "PASS";
  }
  return "FAIL";
}
