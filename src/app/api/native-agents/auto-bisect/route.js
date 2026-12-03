import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { authorizeAdminRequest, jsonResponse } from "@/lib/auth/nativeAdminGuard";
import { classifyFailureOrigin } from "@/lib/agents/autoBisect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEDICATED_ADMIN_ORIGIN_KEYS = [
  "NATIVE_AGENTS_ADMIN_ORIGIN",
  "NATIVE_CONTROL_ADMIN_ORIGIN",
  "ADMIN_ORIGIN",
];

const FORBIDDEN_ARG_TOKENS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "--import",
  "-r",
  "--require",
  "--yes",
  "-y",
  "exec",
  "-exec",
  "dlx",
  "-c",
  "--command",
  "--loader",
  "--experimental-loader",
  "--test-global-setup",
]);
const GLUED_SHORT_FLAG_RE = /^-[erpcm]/;
const SHELL_META_RE = /[;&|`$><\r\n\\]/;
const SAFE_TEST_SCRIPT_RE = /^test([:_-][a-zA-Z0-9._-]+)?$/;

function validateTestCommand(testCmd, args) {
  if (!Array.isArray(args)) {
    return "args must be an array of strings";
  }
  for (const arg of args) {
    if (typeof arg !== "string" || !arg || arg.includes("\0") || SHELL_META_RE.test(arg)) {
      return "args contains invalid or shell metacharacter argument";
    }
    const flagName = arg.split("=")[0];
    if (FORBIDDEN_ARG_TOKENS.has(flagName) || GLUED_SHORT_FLAG_RE.test(flagName)) {
      return `Forbidden test argument: ${flagName}`;
    }
  }
  switch (testCmd) {
    case "npm":
    case "pnpm":
    case "yarn":
      if (args[0] === "test") return null;
      if (args[0] === "run" && SAFE_TEST_SCRIPT_RE.test(args[1] || "")) return null;
      return `${testCmd} requires 'test' or 'run test*' subcommand`;
    case "npx":
      if (args[0] === "vitest" && args[1] === "run") return null;
      return "npx requires 'vitest run' subcommand";
    case "cargo":
    case "go":
      if (args[0] === "test") return null;
      return `${testCmd} requires 'test' subcommand`;
    case "node":
      if (args[0] === "--test") return null;
      return "node requires '--test' flag";
    case "pytest":
      return null;
    default:
      return "testCmd is not in the safe test command allowlist";
  }
}

function resolveGitRepoCwd(rawCwd) {
  const cwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!cwd || cwd.includes("\0")) return null;
  const resolved = path.resolve(cwd);
  try {
    if (!fs.statSync(resolved).isDirectory()) return null;
    const out = execFileSync("git", ["-C", resolved, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
      shell: false,
    });
    return out.trim() === "true" ? resolved : null;
  } catch {
    return null;
  }
}

export async function POST(request) {
  const auth = await authorizeAdminRequest(request, {
    requireWriteOrigin: true,
    dedicatedOriginKeys: DEDICATED_ADMIN_ORIGIN_KEYS,
  });
  if (!auth.ok) return auth.response;

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Request body must be a JSON object" }, 400);
  }

  if (body.action !== "classify") {
    return jsonResponse({ error: "Unsupported auto-bisect action" }, 400);
  }

  const testCmd = typeof body.testCmd === "string" ? body.testCmd.trim() : "";
  const args = body.args === undefined ? [] : body.args;
  const cmdError = validateTestCommand(testCmd, args);
  if (cmdError) {
    return jsonResponse({ error: cmdError }, 400);
  }

  const cwd = resolveGitRepoCwd(body.cwd);
  if (!cwd) {
    return jsonResponse({ error: "cwd must be an existing directory inside a git repository" }, 400);
  }

  try {
    const result = await classifyFailureOrigin({
      testCmd,
      args,
      cwd,
      baseRef: body.baseRef,
      reruns: body.reruns,
      timeoutMs: body.timeoutMs,
    });
    return jsonResponse(result, 200);
  } catch (err) {
    return jsonResponse({ error: err?.message || "Failed to classify failure origin" }, 400);
  }
}
