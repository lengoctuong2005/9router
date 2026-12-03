#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PROTOCOL_VERSION = "2024-11-05";
const RESOURCE_URI = "9router://board/active";
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_READ_LIMIT = 2000;
const DEFAULT_READ_LIMIT = 200;
const MAX_LINE_LENGTH = 2000;
const READ_CHAR_BUDGET = 100_000;
const OUTPUT_GUARD_MAX_BYTES = 16 * 1024;
const MINIFIED_LINE_THRESHOLD = 2000;
const SYNTAX_CHECK_TIMEOUT_MS = 1500;
const CONTRACT_SOURCE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rs"]);
const MAX_CONTRACT_DRIFT_CHARS = 256 * 1024;
const MAX_SPIN_SESSIONS = 64;
const MAX_SPIN_EVENTS = 20;
const SPIN_RING_MAP = new Map();

const PROTECTED_CONFIGS = new Set([
  "package.json",
  "tsconfig.json",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.json",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "vite.config.ts",
  "vite.config.js",
  "webpack.config.js",
  "tailwind.config.js",
  "tailwind.config.ts",
  ".env",
  ".env.local",
  ".env.production",
  ".vault-key",
  "INVARIANTS.md",
]);

export const TOOLS = [
  {
    name: "board_status",
    description: "Get active agents, file claims, conflicts, and open meeting rooms.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectRoot: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
  },
  {
    name: "claim_files",
    description: "Claim files or glob/repo-lock scope before editing.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId", "paths"],
      properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        paths: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
        kind: { type: "string", enum: ["planned", "editing"] },
        scope: { type: "string", enum: ["file", "glob", "repo-lock"] },
        mode: { type: "string", enum: ["exclusive", "shared-write", "read-pin"] },
        intent: { type: "string", maxLength: 300 },
        cwd: { type: "string", maxLength: 512 },
        projectRoot: { type: "string", maxLength: 512 },
        leaseMinutes: { type: "integer", minimum: 1, maximum: 1440 },
      },
    },
  },
  {
    name: "release_files",
    description: "Release claimed files for a session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        paths: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
        kind: { type: "string", enum: ["released", "done"] },
        readyForReview: { type: "boolean" },
      },
    },
  },
  {
    name: "check_conflicts",
    description: "Check whether paths or a shell command conflict with other active sessions.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        paths: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
        command: { type: "string", minLength: 1, maxLength: 4000 },
        op: { type: "string", enum: ["edit", "write", "create", "delete", "move", "bash_rm"] },
        cwd: { type: "string", maxLength: 512 },
        projectRoot: { type: "string", maxLength: 512 },
      },
    },
  },
  {
    name: "who_edits",
    description: "Check who is currently claiming or recently edited a specific file path.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1024 },
        cwd: { type: "string", maxLength: 512 },
        projectRoot: { type: "string", maxLength: 512 },
      },
    },
  },
  {
    name: "room_inbox",
    description: "Read unread meeting room messages within the 600-token smart window.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        roomId: { type: "string", minLength: 1, maxLength: 128 },
        projectRoot: { type: "string", maxLength: 512 },
        cwd: { type: "string", maxLength: 512 },
        maxTokens: { type: "integer", minimum: 50, maximum: 2000 },
        markAsRead: { type: "boolean" },
      },
    },
  },
  {
    name: "room_post",
    description: "Post a structured message to a meeting room.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId", "sessionId", "body"],
      properties: {
        roomId: { type: "string", minLength: 1, maxLength: 128 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        body: { type: "string", minLength: 1, maxLength: 8000 },
        kind: {
          type: "string",
          enum: [
            "note",
            "proposal",
            "question",
            "objection",
            "vote",
            "decision",
            "handoff",
            "info",
            "critique",
            "review",
            "evidence",
            "warning",
            "blocker",
            "summary",
            "claim_request",
            "conflict_report",
            "test_result",
          ],
        },
        title: { type: "string", maxLength: 120 },
        tldr: { type: "string", maxLength: 200 },
        refs: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
        mentions: {
          type: "array",
          maxItems: 25,
          items: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
    },
  },
  {
    name: "room_vote",
    description: "Cast a vote with rationale in a meeting room.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId", "sessionId", "vote", "rationale"],
      properties: {
        roomId: { type: "string", minLength: 1, maxLength: 128 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        vote: { type: "string", enum: ["yes", "no", "abstain"] },
        rationale: { type: "string", minLength: 1, maxLength: 4000 },
      },
    },
  },
  {
    name: "handoff_create",
    description: "Create a 5-field structured handoff and mark claims pending_handoff.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId", "sessionId", "ticket"],
      properties: {
        roomId: { type: "string", minLength: 1, maxLength: 128 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        to: { type: "string", minLength: 1, maxLength: 128 },
        paths: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
        ticket: {
          type: "object",
          additionalProperties: false,
          required: ["completed", "remaining", "dead_ends", "verify_cmd", "next_action"],
          properties: {
            completed: { type: ["string", "object"], maxLength: 2000 },
            remaining: { type: ["string", "array"], maxLength: 2000 },
            dead_ends: { type: ["string", "array"], maxLength: 2000 },
            verify_cmd: { type: "string", minLength: 1, maxLength: 500 },
            next_action: { type: "string", minLength: 1, maxLength: 1000 },
          },
        },
      },
    },
  },
  {
    name: "handoff_accept",
    description: "Accept a pending handoff and atomically transfer claims to the receiving session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["roomId", "sessionId"],
      properties: {
        roomId: { type: "string", minLength: 1, maxLength: 128 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
  },
  {
    name: "file_read",
    description: "Read a file with 1-based N|content line numbers, sha256 hash, offset/limit window, and binary/budget guards.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1024 },
        offset: { type: "integer", minimum: 1, maximum: 10000000 },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
        ranges: {
          type: ["array", "string"],
          maxItems: 20,
          maxLength: 512,
          items: { type: "string", minLength: 1, maxLength: 64 },
        },
        cwd: { type: "string", maxLength: 512 },
      },
    },
  },
  {
    name: "file_write",
    description: "Atomically write a file with BOM/CRLF/mode preservation, expectSha256 CAS lock, secret scan, and syntax validation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1024 },
        content: { type: "string", maxLength: 1000000 },
        expectSha256: { type: "string", minLength: 64, maxLength: 64 },
        validateSyntax: { type: "boolean" },
        cwd: { type: "string", maxLength: 512 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        challengeId: { type: "string", minLength: 1, maxLength: 128 },
        approvalToken: { type: "string", minLength: 1, maxLength: 256 },
      },
    },
  },
  {
    name: "file_patch",
    description: "Patch a file with 7-strategy fuzzy matching, N| gutter stripping, auto-reindent, dryRun diff preview, and atomic write.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "old", "new"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1024 },
        old: { type: "string", minLength: 1, maxLength: 500000 },
        new: { type: "string", maxLength: 500000 },
        replaceAll: { type: "boolean" },
        dryRun: { type: "boolean" },
        validateSyntax: { type: "boolean" },
        expectSha256: { type: "string", minLength: 64, maxLength: 64 },
        cwd: { type: "string", maxLength: 512 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        challengeId: { type: "string", minLength: 1, maxLength: 128 },
        approvalToken: { type: "string", minLength: 1, maxLength: 256 },
      },
    },
  },
  {
    name: "file_insert",
    description: "Insert text before/after an anchor or at a 1-based line number with CRLF preservation and dryRun preview.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "text"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1024 },
        text: { type: "string", maxLength: 500000 },
        before: { type: "string", minLength: 1, maxLength: 10000 },
        after: { type: "string", minLength: 1, maxLength: 10000 },
        line: { type: "integer", minimum: 1, maximum: 10000000 },
        dryRun: { type: "boolean" },
        validateSyntax: { type: "boolean" },
        expectSha256: { type: "string", minLength: 64, maxLength: 64 },
        cwd: { type: "string", maxLength: 512 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        challengeId: { type: "string", minLength: 1, maxLength: 128 },
        approvalToken: { type: "string", minLength: 1, maxLength: 256 },
      },
    },
  },
  {
    name: "file_batch",
    description: "Apply up to 25 atomic write/patch/insert operations across files with full preflight and rollback on failure.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operations"],
      properties: {
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 25,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["action", "path"],
            properties: {
              action: { type: "string", enum: ["write", "patch", "insert"] },
              path: { type: "string", minLength: 1, maxLength: 1024 },
              content: { type: "string", maxLength: 1000000 },
              old: { type: "string", minLength: 1, maxLength: 500000 },
              new: { type: "string", maxLength: 500000 },
              replaceAll: { type: "boolean" },
              text: { type: "string", maxLength: 500000 },
              before: { type: "string", minLength: 1, maxLength: 10000 },
              after: { type: "string", minLength: 1, maxLength: 10000 },
              line: { type: "integer", minimum: 1, maxLength: 10000000 },
              expectSha256: { type: "string", minLength: 64, maxLength: 64 },
            },
          },
        },
        dryRun: { type: "boolean" },
        validateSyntax: { type: "boolean" },
        cwd: { type: "string", maxLength: 512 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        challengeId: { type: "string", minLength: 1, maxLength: 128 },
        approvalToken: { type: "string", minLength: 1, maxLength: 256 },
      },
    },
  },
  {
    name: "fs_outline",
    description: "Extract structural symbols and line ranges (Lstart-Lend) for code, JSON, Markdown, Python, and HDL files.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1024 },
        cwd: { type: "string", maxLength: 512 },
      },
    },
  },
  {
    name: "fs_search",
    description: "Fast sandboxed code search via ripgrep with enclosing symbol context and output guard.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pattern"],
      properties: {
        pattern: { type: "string", minLength: 1, maxLength: 1024 },
        path: { type: "string", minLength: 1, maxLength: 1024 },
        max: { type: "integer", minimum: 1, maximum: 100 },
        cwd: { type: "string", maxLength: 512 },
      },
    },
  },
  {
    name: "cmd_run",
    description: "Execute a sandboxed non-interactive command with hardline guard, timeout process-group kill, test/build failure filtering, and strike tracking.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1, maxLength: 16384 },
        cwd: { type: "string", maxLength: 512 },
        mode: { type: "string", enum: ["raw", "test", "build"] },
        timeoutSec: { type: "integer", minimum: 1, maximum: 300 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        challengeId: { type: "string", minLength: 1, maxLength: 128 },
        approvalToken: { type: "string", minLength: 1, maxLength: 256 },
      },
    },
  },
  {
    name: "repo_pulse",
    description: "Inspect repository git status, recent commits, build scripts, and 2-level tree without running full shell chains.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cwd: { type: "string", maxLength: 512 },
      },
    },
  },
  {
    name: "fs_undo",
    description: "Restore files from a shadow backup checkpoint via /api/native-agents.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        checkpointId: { type: "string", minLength: 1, maxLength: 128 },
        onlyPaths: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
        dryRun: { type: "boolean" },
        force: { type: "boolean" },
        cwd: { type: "string", maxLength: 512 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
  },
  {
    name: "pad_get",
    description: "Read active TTL-bounded coordination notes from the shared_pad store.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repoRoot: { type: "string", minLength: 1, maxLength: 512 },
        prefix: { type: "string", maxLength: 128 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: "pad_set",
    description: "Set or delete a redacted TTL-bounded entry in the shared_pad coordination store.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["key"],
      properties: {
        action: { type: "string", enum: ["set", "delete"] },
        key: { type: "string", minLength: 1, maxLength: 128 },
        value: { type: "string", maxLength: 4096 },
        repoRoot: { type: "string", minLength: 1, maxLength: 512 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        ttlMs: { type: "integer", minimum: 1000, maximum: 86400000 },
      },
    },
  },
  {
    name: "contract_drift",
    description: "Inspect or acknowledge cross-agent exported API contract drift alerts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repoRoot: { type: "string", minLength: 1, maxLength: 512 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        acknowledge: { type: "boolean" },
      },
    },
  },
  {
    name: "git_slice",
    description: "Plan atomic git commit slices by session attribution or verify a file slice cleanly.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        repoRoot: { type: "string", minLength: 1, maxLength: 512 },
        files: {
          type: "array",
          minItems: 1,
          maxItems: 80,
          items: { type: "string", minLength: 1, maxLength: 512 },
        },
        timeoutMs: { type: "integer", minimum: 500, maximum: 60000 },
      },
    },
  },
  {
    name: "doc_pin",
    description: "Pin sanitized untrusted documentation into the per-repo FTS5 knowledge store.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["docKey", "content"],
      properties: {
        docKey: { type: "string", minLength: 1, maxLength: 128 },
        content: { type: "string", minLength: 1, maxLength: 500000 },
        title: { type: "string", minLength: 1, maxLength: 256 },
        version: { type: "string", maxLength: 64 },
        sourceUrl: { type: "string", maxLength: 1024 },
        projectRoot: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
  },
  {
    name: "doc_search",
    description: "Search pinned FTS5 documentation or list pinned docs for the repository.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        q: { type: "string", maxLength: 512 },
        version: { type: "string", maxLength: 64 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        projectRoot: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
  },
];

export const RESOURCES = [
  {
    uri: RESOURCE_URI,
    name: "Active Agent Board",
    description: "Current active agents, claims, conflicts, and open meeting rooms.",
    mimeType: "application/json",
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

export function getPort(env = process.env) {
  const raw = String(env.NINEROUTER_PORT || env.PORT || "20128").trim();
  return /^\d+$/.test(raw) ? raw : "20128";
}

function validateValueAgainstSchema(val, schema, pathLabel) {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actualType = Array.isArray(val) ? "array" : val === null ? "null" : typeof val;
    const matches = types.some((t) => {
      if (t === "integer") return typeof val === "number" && Number.isInteger(val);
      return actualType === t;
    });
    if (!matches) {
      return `${pathLabel} must be of type ${types.join("|")}`;
    }
  }
  if (schema.enum && !schema.enum.includes(val)) {
    return `${pathLabel} must be one of: ${schema.enum.join(", ")}`;
  }
  if (typeof val === "string") {
    if (val.includes("\0")) return `${pathLabel} must not contain NUL bytes`;
    if (schema.minLength !== undefined && val.trim().length < schema.minLength) {
      return `${pathLabel} must have length >= ${schema.minLength}`;
    }
    if (schema.maxLength !== undefined && val.length > schema.maxLength) {
      return `${pathLabel} must have length <= ${schema.maxLength}`;
    }
  }
  if (typeof val === "number") {
    if (schema.minimum !== undefined && val < schema.minimum) {
      return `${pathLabel} must be >= ${schema.minimum}`;
    }
    if (schema.maximum !== undefined && val > schema.maximum) {
      return `${pathLabel} must be <= ${schema.maximum}`;
    }
  }
  if (Array.isArray(val)) {
    if (schema.minItems !== undefined && val.length < schema.minItems) {
      return `${pathLabel} must have at least ${schema.minItems} items`;
    }
    if (schema.maxItems !== undefined && val.length > schema.maxItems) {
      return `${pathLabel} must have at most ${schema.maxItems} items`;
    }
    if (schema.items) {
      for (let i = 0; i < val.length; i += 1) {
        const err = validateValueAgainstSchema(val[i], schema.items, `${pathLabel}[${i}]`);
        if (err) return err;
      }
    }
  }
  if (val && typeof val === "object" && !Array.isArray(val) && schema.properties) {
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (val[reqKey] === undefined) {
          return `${pathLabel}.${reqKey} is required`;
        }
      }
    }
    for (const [k, v] of Object.entries(val)) {
      if (schema.additionalProperties === false && !Object.prototype.hasOwnProperty.call(schema.properties, k)) {
        return `Unknown property: ${pathLabel}.${k}`;
      }
      if (schema.properties[k] && v !== undefined) {
        const err = validateValueAgainstSchema(v, schema.properties[k], `${pathLabel}.${k}`);
        if (err) return err;
      }
    }
  }
  return null;
}

export function validateToolArgs(toolName, args) {
  const tool = TOOL_MAP.get(toolName);
  if (!tool) return `Unknown tool: ${toolName}`;
  const input = args === undefined ? {} : args;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return "arguments must be an object";
  }
  return validateValueAgainstSchema(input, tool.inputSchema, "arguments");
}

function readCliToken(env = process.env) {
  const direct = String(env.NINEROUTER_CLI_TOKEN || "").trim();
  if (direct) return direct;
  const candidates = [];
  const dataDir = String(env.DATA_DIR || "").trim();
  if (dataDir) candidates.push(path.join(dataDir, ".cli-token"));
  const home = String(env.HOME || os.homedir() || "").trim();
  if (home) candidates.push(path.join(home, ".9router", ".cli-token"));
  for (const filePath of candidates) {
    try {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (raw) return raw;
    } catch {}
  }
  return "";
}

export async function callRestApi(method, pathWithQuery, body = null, env = process.env, timeoutMs = 5000) {
  const port = getPort(env);
  const url = `http://127.0.0.1:${port}${pathWithQuery}`;
  const headers = {
    Origin: `http://127.0.0.1:${port}`,
  };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
  }
  const apiKey = String(env.NINEROUTER_API_KEY || "").trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const cliToken = readCliToken(env);
  if (cliToken) {
    headers["x-9r-cli-token"] = cliToken;
  }
  const adminToken = String(env.NINEROUTER_ADMIN_TOKEN || "").trim();
  if (adminToken) {
    headers["X-Admin-Token"] = adminToken;
  }
  const rawCookie = String(env.NINEROUTER_DASHBOARD_COOKIE || env.NINEROUTER_AUTH_TOKEN || "").trim();
  if (rawCookie && !/[\r\n\0]/.test(rawCookie)) {
    headers.Cookie = rawCookie.includes("=") ? rawCookie : `auth_token=${rawCookie}`;
  }

  const effectiveTimeout = Math.max(1000, Math.min(65000, Number(timeoutMs) || 5000));
  const res = await fetch(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(effectiveTimeout),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(parsed?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.payload = parsed;
    throw err;
  }
  return parsed;
}

function expandHomeAndVars(raw, env = process.env) {
  const home = env.HOME || os.homedir() || "/tmp";
  let out = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  out = out.replace(/\$\{([A-Za-z0-9_]+)\}|\$([A-Za-z0-9_]+)/g, (m, k1, k2) => {
    const k = k1 || k2;
    return env[k] !== undefined ? env[k] : m;
  });
  return out;
}

function resolvePathNonStrict(raw, cwd, env = process.env) {
  const expanded = expandHomeAndVars(raw, env);
  const joined = path.isAbsolute(expanded) ? expanded : path.join(cwd, expanded);
  const parsed = path.parse(joined);
  const parts = joined.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  const queue = [parsed.root || "/", ...parts];
  let res = "";
  let hops = 0;

  while (queue.length > 0) {
    const comp = queue.shift();
    if (comp === "/" || comp === parsed.root) {
      res = comp;
      continue;
    }
    if (comp === "." || !comp) continue;
    if (comp === "..") {
      res = path.dirname(res);
      continue;
    }
    res = path.join(res, comp);
    let st;
    try {
      st = fs.lstatSync(res);
    } catch {
      st = null;
    }
    if (st && st.isSymbolicLink()) {
      if (hops >= 40) throw new Error("symlink loop detected");
      const target = fs.readlinkSync(res);
      hops += 1;
      const targetParsed = path.parse(target);
      if (path.isAbsolute(target)) {
        res = targetParsed.root || "/";
      } else {
        res = path.dirname(res);
      }
      const tParts = target
        .slice(targetParsed.root.length)
        .split(/[\\/]+/)
        .filter(Boolean);
      queue.unshift(...tParts);
    }
  }
  return res;
}

function geminiRoot(env = process.env) {
  const custom = String(env.GEMINI_SYSTEM_ROOT || "").trim();
  if (custom) return custom;
  return path.join(env.HOME || os.homedir() || "/tmp", ".gemini");
}

function parseSandboxStrList(val) {
  if (val === undefined) return [];
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string" || x.length === 0)) {
    throw new Error("[BLOCK] Invalid sandbox configuration");
  }
  return val;
}

function loadSandboxConfig(root, env = process.env) {
  const securityDir = path.join(root, "security");
  const jsonPath = String(env.SANDBOX_CONFIG_PATH || "").trim() || path.join(securityDir, "sandbox.json");
  const yamlPath = path.join(securityDir, "sandbox.yaml");
  if (!fs.existsSync(jsonPath)) {
    if (fs.existsSync(yamlPath)) throw new Error("[BLOCK] Invalid sandbox configuration");
    return { enabled: true, allowedWorkspaces: [], forbiddenDirectories: [] };
  }
  let parsed;
  try {
    const raw = fs.readFileSync(jsonPath, "utf8");
    const cleanRaw = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    parsed = JSON.parse(cleanRaw);
  } catch {
    throw new Error("[BLOCK] Invalid sandbox configuration");
  }
  const sb = parsed?.sandbox;
  if (!sb || typeof sb !== "object" || Array.isArray(sb)) {
    throw new Error("[BLOCK] Invalid sandbox configuration");
  }
  if (sb.enabled !== undefined && typeof sb.enabled !== "boolean") {
    throw new Error("[BLOCK] Invalid sandbox configuration");
  }
  const enabled = sb.enabled === undefined ? true : sb.enabled;
  const allowedWorkspaces = parseSandboxStrList(sb.allowed_workspaces);
  const forbiddenDirectories = parseSandboxStrList(sb.forbidden_directories);
  return { enabled, allowedWorkspaces, forbiddenDirectories };
}

const DEFAULT_FORBIDDEN_DIRS = [
  "/etc",
  "/bin",
  "/sbin",
  "/usr",
  "/boot",
  "/dev",
  "/proc",
  "/sys",
  "/root",
  "/lib",
  "/lib64",
  "/run",
  "/var/run",
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
];

function checkNoSymlinkTarget(targetPath, allowDir = false) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw new Error(`Cannot stat target ${targetPath}: ${err.message}`);
  }
  if (st.isSymbolicLink()) throw new Error(`Symlink target rejected: ${targetPath}`);
  if (!st.isFile() && !(allowDir && st.isDirectory())) {
    throw new Error(`Non-regular file rejected: ${targetPath}`);
  }
}

function isWithinDir(target, dir) {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function validateSandboxPath(rawPath, cwdRaw, allowDir, isWrite, env = process.env) {
  if (!rawPath || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error("Invalid empty or NUL file path");
  }
  if (rawPath.toLowerCase().includes(".vault-key")) {
    throw new Error("[BLOCK] Access to .vault-key is forbidden.");
  }
  const cwdStr = String(cwdRaw || "").trim() || process.cwd();
  let cwdCanon;
  try {
    cwdCanon = fs.realpathSync(expandHomeAndVars(cwdStr, env));
  } catch {
    throw new Error("[BLOCK] Invalid working directory");
  }
  if (!fs.statSync(cwdCanon).isDirectory()) {
    throw new Error("[BLOCK] Working directory is not a directory");
  }
  const rawExpanded = expandHomeAndVars(rawPath.trim(), env);
  const rawJoined = path.isAbsolute(rawExpanded) ? rawExpanded : path.join(cwdCanon, rawExpanded);
  checkNoSymlinkTarget(rawJoined, allowDir);

  const target = resolvePathNonStrict(rawPath.trim(), cwdCanon, env);
  checkNoSymlinkTarget(target, allowDir);

  const filename = path.basename(target);
  if (filename === ".vault-key" || target.toLowerCase().includes(".vault-key")) {
    throw new Error("[BLOCK] .vault-key is strictly protected.");
  }

  const sandboxCfg = loadSandboxConfig(geminiRoot(env), env);
  const allowedResolved = sandboxCfg.allowedWorkspaces.map((p) => resolvePathNonStrict(p, cwdCanon, env));
  const wsEnv = String(env.NINEROUTER_WORKSPACE_ROOT || "").trim();
  if (wsEnv) {
    let wsCanon;
    try {
      wsCanon = fs.realpathSync(expandHomeAndVars(wsEnv, env));
    } catch {
      throw new Error("[BLOCK] Invalid NINEROUTER_WORKSPACE_ROOT");
    }
    if (!isWithinDir(target, wsCanon) && !allowedResolved.some((p) => isWithinDir(target, p))) {
      throw new Error(`[BLOCK] Target outside NINEROUTER_WORKSPACE_ROOT: ${target}`);
    }
  }
  if (cwdCanon === path.parse(cwdCanon).root) {
    throw new Error("[BLOCK] Root directory is forbidden as working directory");
  }
  for (const defForbidden of DEFAULT_FORBIDDEN_DIRS) {
    const fResolved = resolvePathNonStrict(defForbidden, cwdCanon, env);
    if (
      (isWithinDir(target, fResolved) || isWithinDir(cwdCanon, fResolved)) &&
      !(sandboxCfg.enabled && allowedResolved.some((p) => isWithinDir(target, p)))
    ) {
      throw new Error(`[BLOCK] Target or cwd is in a protected system directory: ${target}`);
    }
  }
  if (sandboxCfg.enabled) {
    if (!isWithinDir(target, cwdCanon) && !allowedResolved.some((p) => isWithinDir(target, p))) {
      throw new Error(`[BLOCK] Target outside workspace/sandbox: ${target}`);
    }
    for (const forbidden of sandboxCfg.forbiddenDirectories) {
      const fResolved = resolvePathNonStrict(forbidden, cwdCanon, env);
      if (isWithinDir(target, fResolved)) {
        throw new Error(`[BLOCK] Target is in a forbidden directory: ${target}`);
      }
    }
    if (allowedResolved.length > 0 && !allowedResolved.some((p) => isWithinDir(target, p))) {
      throw new Error("[BLOCK] Target is outside configured allowed workspaces.");
    }
  }

  if (isWrite && PROTECTED_CONFIGS.has(filename) && env.GEMINI_ALLOW_PROTECTED_CONFIG !== "1") {
    throw new Error(`[BLOCK] Protected config '${filename}' requires GEMINI_ALLOW_PROTECTED_CONFIG=1.`);
  }
  return { target, cwdCanon };
}

function validateTargetPath(rawPath, cwdRaw, isWrite, env = process.env) {
  return validateSandboxPath(rawPath, cwdRaw, false, isWrite, env);
}

function validateDirOrFilePath(rawPath, cwdRaw, env = process.env) {
  return validateSandboxPath(rawPath, cwdRaw, true, false, env);
}

function validateCwdOnly(cwdRaw, env = process.env) {
  return validateSandboxPath(".", cwdRaw, true, false, env).cwdCanon;
}

function readRegularBytes(target) {
  checkNoSymlinkTarget(target);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(target, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`Non-regular file rejected: ${target}`);
    if (st.size > MAX_FILE_BYTES) {
      throw new Error(`File exceeds ${MAX_FILE_BYTES} byte limit (${st.size} bytes): ${target}`);
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, null);
      if (n === 0) break;
      offset += n;
    }
    return { raw: buf.subarray(0, offset), mode: st.mode & 0o7777 };
  } finally {
    fs.closeSync(fd);
  }
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function decodeTextBytes(raw, filePath) {
  if (raw.length >= 2 && ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff))) {
    if (raw.length > MAX_FILE_BYTES) throw new Error(`UTF-16 file too large: ${filePath}`);
    const body = raw.subarray(2);
    if (body.length % 2 !== 0) throw new Error(`Binary or truncated UTF-16 file rejected: ${filePath}`);
    let view = body;
    if (raw[0] === 0xfe) {
      view = Buffer.from(body);
      view.swap16();
    }
    const text = view.toString("utf16le");
    const hasCrlf = text.includes("\r\n");
    return { text: text.replace(/\r\n/g, "\n"), hasBom: false, hasCrlf };
  }
  const sample = raw.subarray(0, Math.min(raw.length, 4096));
  if (sample.includes(0)) {
    throw new Error(`Binary file rejected (${raw.length} bytes): ${filePath}`);
  }
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  const body = hasBom ? raw.subarray(3) : raw;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text;
  try {
    text = decoder.decode(body);
  } catch {
    throw new Error(`Non-UTF-8 file rejected: ${filePath}`);
  }
  const hasCrlf = text.includes("\r\n");
  return { text: hasCrlf ? text.replace(/\r\n/g, "\n") : text, hasBom, hasCrlf };
}

function hasLoneUtf16Surrogate(buf) {
  for (let i = 0; i + 2 < buf.length; i += 1) {
    if (buf[i] === 0xed && buf[i + 1] >= 0xa0 && buf[i + 1] <= 0xbf && buf[i + 2] >= 0x80 && buf[i + 2] <= 0xbf) {
      return true;
    }
  }
  const str = buf.toString("utf8");
  const re = /\\u([0-9a-fA-F]{4})/g;
  let match;
  while ((match = re.exec(str)) !== null) {
    const code = Number.parseInt(match[1], 16);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.slice(match.index + 6, match.index + 12);
      const nextM = /^\\u([0-9a-fA-F]{4})$/.exec(next);
      if (!nextM) return true;
      const low = Number.parseInt(nextM[1], 16);
      if (low < 0xdc00 || low > 0xdfff) return true;
      re.lastIndex = match.index + 12;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasLoneUtf16SurrogateStr(str) {
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const SECRET_RULES = [
  [/AIza[0-9A-Za-z_-]{35}/i, "Google API Key"],
  [/(?:AKIA|ASIA)[0-9A-Za-z]{16}/i, "AWS Access Key ID"],
  [/ghp_[0-9A-Za-z]{36}/i, "GitHub PAT"],
  [/gh(?:o|u|s|r)_[0-9A-Za-z]{36}/i, "GitHub Token"],
  [/github_pat_[0-9A-Za-z_]{82}/i, "GitHub Fine-Grained PAT"],
  [/sk-proj-[0-9A-Za-z_-]{48}/i, "OpenAI Project Key"],
  [/sk-(?:svcacct|admin)-[0-9A-Za-z_-]{40}/i, "OpenAI Service Key"],
  [/sk-[0-9A-Za-z]{20}T3BlbkFJ[0-9A-Za-z]{20}/i, "OpenAI Legacy Key"],
  [/sk-ant-(?:api|admin)\d{2}-[0-9A-Za-z_-]{80}/i, "Anthropic API Key"],
  [/hf_[0-9A-Za-z]{34}/i, "HuggingFace Token"],
  [/[srp]k[-_](?:live|test)[-_][0-9A-Za-z]{20}/i, "Stripe Key"],
  [/-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/i, "Private Key"],
  [/Bearer\s+eyJ[A-Za-z0-9_-]{3,}\.[A-Za-z0-9_.-]{6,}/i, "JWT Bearer Token"],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_=-]{4,}/, "JWT Token"],
  [/(?:api_key|api-key|apikey)\s*[:=]\s*(['"])[0-9A-Za-z_+/=-]{20,}\1/i, "API Key"],
  [/(?:password|passwd|secret|token)\s*[:=]\s*(['"])\S{8,}\1/i, "Secret/Token"],
];

function scanSecretsInText(text) {
  for (const [re, label] of SECRET_RULES) {
    if (re.test(text)) return label;
  }
  return null;
}

function redactForActivity(raw, limit = 220) {
  let out = String(raw || "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <REDACTED>")
    .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_=-]{4,}/g, "<REDACTED_JWT>")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|hf_[A-Za-z0-9]{20,}|[srp]k[-_](?:live|test)[-_][A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{12,})\b/gi, "<REDACTED_KEY>")
    .replace(/-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/gi, "<REDACTED_PRIVATE_KEY>")
    .replace(/\b([A-Za-z0-9_-]*(?:password|secret_?(?:access_?)?key|api[-_]?key|apikey|passwd|secret|cookie|token|auth))[ \t]*[:=][ \t]*['"]?([^\s'",;}{\]]+)/gi, "$1=<REDACTED>");
  if (out.length > limit) out = `${out.slice(0, limit)}...`;
  return out;
}

function writeActivityEntry(tool, detail, status, env = process.env) {
  try {
    const custom = String(env.NATIVE_ACTIVITY_PATH || "").trim();
    const target = custom || path.join(env.HOME || os.homedir() || "/tmp", ".9router", "activity.jsonl");
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry = {
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      source: "mcp",
      tool,
      detail: redactForActivity(detail),
      status,
    };
    const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
  }
}

function redactSecretsPreserveLines(input) {
  const lines = String(input || "").split("\n");
  let inPemBlock = false;
  const maskedLines = lines.map((line) => {
    if (/-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/i.test(line)) {
      if (!/-----END [^\n-]+-----/i.test(line)) inPemBlock = true;
      return "[REDACTED_PRIVATE_KEY]";
    }
    if (inPemBlock) {
      if (/-----END [^\n-]+-----/i.test(line)) {
        inPemBlock = false;
      }
      return "[REDACTED_PRIVATE_KEY]";
    }
    return line;
  });
  return maskedLines
    .join("\n")
    .replace(/sk-[0-9A-Za-z_-]{8,}/g, "sk-[REDACTED]")
    .replace(/[srp]k[-_](?:live|test)[-_][0-9A-Za-z]{16,}/gi, "[REDACTED_STRIPE_KEY]")
    .replace(/gh[pousr]_[0-9A-Za-z]{10,}/g, "[REDACTED_TOKEN]")
    .replace(/github_pat_[0-9A-Za-z_]{10,}/g, "[REDACTED_TOKEN]")
    .replace(/AIza[0-9A-Za-z_-]{35,}/gi, "[REDACTED_API_KEY]")
    .replace(/(?:AKIA|ASIA)[0-9A-Za-z]{16}/gi, "[REDACTED_AWS_KEY]")
    .replace(/hf_[0-9A-Za-z]{34,}/gi, "[REDACTED_HF_TOKEN]")
    .replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_=-]{5,}/g, "[REDACTED_JWT]")
    .replace(/Bearer[ \t]+\S+/gi, "Bearer [REDACTED]")
    .replace(
      /\b([A-Za-z0-9_-]*(?:password|secret_?(?:access_?)?key|api[-_]?key|apikey|passwd|secret|cookie|token|auth))[ \t]*[:=][ \t]*['"]?([^\s'",;}{\]]+)/gi,
      "$1=[REDACTED]"
    );
}

function writeSpillLog(prefix, content) {
  const buf = Buffer.from(content, "utf8");
  const sha12 = sha256Hex(buf).slice(0, 12);
  const dir = os.tmpdir();
  const nofollow = fs.constants.O_NOFOLLOW || 0;
  const primary = path.join(dir, `${prefix}-${sha12}.log`);
  const candidates = [
    { target: primary, flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow },
    {
      target: path.join(dir, `${prefix}-${sha12}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.log`),
      flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow,
    },
  ];
  for (const { target, flags } of candidates) {
    try {
      const fd = fs.openSync(target, flags, 0o600);
      try {
        if (process.platform !== "win32") {
          fs.fchmodSync(fd, 0o600);
        }
        let offset = 0;
        while (offset < buf.length) {
          offset += fs.writeSync(fd, buf, offset, buf.length - offset);
        }
      } finally {
        fs.closeSync(fd);
      }
      return target;
    } catch {
    }
  }
  return null;
}

function clampLineChars(line, maxChars) {
  const chars = [...line];
  if (chars.length <= maxChars) return line;
  const keep = Math.max(0, maxChars - 3);
  return `${chars.slice(0, keep).join("")}...`;
}

function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) {
    cut -= 1;
  }
  return buf.subarray(0, cut).toString("utf8");
}

function applyOutputGuard(text, maxBytes = OUTPUT_GUARD_MAX_BYTES, label = "out") {
  const rawLines = text.split("\n");
  if (text.endsWith("\n") && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const isMinified = rawLines.some((l) => l.length > MINIFIED_LINE_THRESHOLD && [...l].length > MINIFIED_LINE_THRESHOLD);
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (!isMinified && totalBytes <= maxBytes) {
    return { text, spilled: false, logPath: null };
  }
  const redacted = redactSecretsPreserveLines(text);
  const prefix = label === "cmd" || label === "cmd_run" ? "9r-cmd" : "9r-out";
  const logPath = writeSpillLog(prefix, redacted);
  const pathDisplay = logPath || "<unavailable>";
  const kb = (totalBytes / 1024).toFixed(1);
  const guidance = `\nOutput ${kb} KB saved at ${pathDisplay}; use fs_search or file_read(ranges=...) to inspect needed lines.`;
  const header = isMinified ? "[MINIFIED/LONG-LINE GUARD]\n" : "";
  const overheadBytes = Buffer.byteLength(header, "utf8") + Buffer.byteLength(guidance, "utf8");
  if (maxBytes <= overheadBytes) {
    return { text: truncateUtf8Bytes(`${header}${guidance}`, maxBytes), spilled: true, logPath };
  }
  const bodyBudget = maxBytes - overheadBytes;
  const redLines = redacted.split("\n");
  if (redacted.endsWith("\n") && redLines[redLines.length - 1] === "") redLines.pop();
  let body = "";
  let bodyBytes = 0;
  for (const line of redLines) {
    const clamped = clampLineChars(line, MINIFIED_LINE_THRESHOLD);
    const sepLen = body.length === 0 ? 0 : 1;
    const clampedBytes = Buffer.byteLength(clamped, "utf8");
    if (bodyBytes + sepLen + clampedBytes > bodyBudget) {
      if (body.length === 0) {
        body = truncateUtf8Bytes(clamped, bodyBudget);
      }
      break;
    }
    if (sepLen === 1) {
      body += "\n";
      bodyBytes += 1;
    }
    body += clamped;
    bodyBytes += clampedBytes;
  }
  return { text: `${header}${body}${guidance}`, spilled: true, logPath };
}

function findInPath(bin) {
  const pathEnv = String(process.env.PATH || "");
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, bin);
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {
    }
  }
  return null;
}

function isNearestPkgEsm(targetPath) {
  let cur = path.dirname(targetPath);
  for (let i = 0; i < 16; i += 1) {
    const pkg = path.join(cur, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        const raw = fs.readFileSync(pkg, "utf8");
        const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
        return JSON.parse(clean)?.type === "module";
      } catch {
        return false;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function extractNodeError(stderr) {
  const lines = String(stderr || "").split("\n");
  for (const l of lines) {
    const t = l.trim();
    if (t.startsWith("SyntaxError:") || t.startsWith("ReferenceError:") || t.startsWith("Error:")) {
      return t;
    }
  }
  return lines.map((l) => l.trim()).find(Boolean) || "JS syntax error";
}

function checkNodeStdin(content, inputType) {
  const res = spawnSync("node", [`--input-type=${inputType}`, "--check"], {
    input: content,
    encoding: "utf8",
    timeout: SYNTAX_CHECK_TIMEOUT_MS,
  });
  if (res.error || res.status === null) return null;
  if (res.status === 0) return "";
  return String(res.stderr || "");
}

function validateYamlStructural(text) {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let inSingle = false;
  let inDouble = false;
  const stack = [];
  let blockParentIndent = null;
  const rawLines = cleaned.split("\n");
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = rawLines[idx].replace(/\r$/, "");
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent += 1;
    if (blockParentIndent !== null) {
      if (!line.trim()) continue;
      if (indent > blockParentIndent) continue;
      blockParentIndent = null;
    }
    if (!inSingle && !inDouble) {
      const leadingWs = (/^[ \t]*/.exec(line) || [""])[0];
      if (leadingWs.includes("\t")) {
        throw new Error(`YAML syntax error at line ${lineNo}: leading tab indentation is forbidden`);
      }
    }
    let lastCodeChar = null;
    let prevCodeChar = null;
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (inDouble) {
        if (c === "\\") {
          i += 1;
          continue;
        }
        if (c === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (c === "'") {
          if (i + 1 < line.length && line[i + 1] === "'") {
            i += 1;
            continue;
          }
          inSingle = false;
        }
        continue;
      }
      if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) break;
      const prevChar = i > 0 ? line[i - 1] : "";
      const canOpenQuote = i === 0 || prevChar === " " || prevChar === "\t" || prevChar === ":" || prevChar === "-" || prevChar === "[" || prevChar === ",";
      if (c === "'" && canOpenQuote) {
        inSingle = true;
        prevCodeChar = lastCodeChar;
        lastCodeChar = c;
      } else if (c === '"' && canOpenQuote) {
        inDouble = true;
        prevCodeChar = lastCodeChar;
        lastCodeChar = c;
      } else if (c === "[" || c === "{") {
        stack.push([c, lineNo]);
      } else if (c === "]") {
        const top = stack.pop();
        if (!top || top[0] !== "[") {
          throw new Error(`YAML syntax error at line ${lineNo}: unexpected ']'`);
        }
      } else if (c === "}") {
        const top = stack.pop();
        if (!top || top[0] !== "{") {
          throw new Error(`YAML syntax error at line ${lineNo}: unexpected '}'`);
        }
      } else if (!/\s/.test(c)) {
        prevCodeChar = lastCodeChar;
        lastCodeChar = c;
      }
    }
    if (!inSingle && !inDouble && stack.length === 0) {
      const codePart = line.split("#")[0].trimEnd();
      const valAfterColon = codePart.includes(":")
        ? codePart.slice(codePart.indexOf(":") + 1).trim()
        : codePart.trimStart().startsWith("-")
          ? codePart.trimStart().slice(1).trim()
          : "";
      if (/^[|>][0-9+-]*$/.test(valAfterColon)) {
        blockParentIndent = indent;
      }
    }
  }
  if (inSingle || inDouble) throw new Error("YAML syntax error: unclosed quote");
  if (stack.length > 0) {
    const [ch, ln] = stack[stack.length - 1];
    throw new Error(`YAML syntax error at line ${ln}: unclosed '${ch}'`);
  }
}

function runHdlLinter(bin, args, content, ext, targetPath) {
  const tmp = path.join(
    os.tmpdir(),
    `9r_hdl_${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`
  );
  const nofollow = fs.constants.O_NOFOLLOW || 0;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow, 0o600);
    try {
      fs.writeSync(fd, content, 0, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return;
  }
  try {
    const dir = targetPath ? path.dirname(targetPath) : null;
    const extra = dir && bin === "verilator" ? [`-I${dir}`] : dir && bin === "iverilog" ? ["-I", dir, "-y", dir] : [];
    const res = spawnSync(bin, [...args, ...extra, tmp], { encoding: "utf8", timeout: SYNTAX_CHECK_TIMEOUT_MS });
    if (!res.error && res.status !== null && res.status !== 0) {
      const msg = String(res.stderr || "")
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean) || "HDL lint error";
      throw new Error(`${bin} error: ${msg}`);
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
    }
  }
}

function looksLikeJsx(content) {
  const sample = String(content || "").slice(0, 65536);
  if (/["']use (?:client|server)["']/.test(sample) || /from\s+["']react["']/.test(sample)) {
    return true;
  }
  return /(?:return\s*\(|=>\s*\()\s*<[A-Za-z_>]/.test(sample) || /<\/[A-Za-z_][A-Za-z0-9_.:-]*\s*>/.test(sample);
}

function isEsmFallbackError(err) {
  return (
    err.includes("Cannot use import statement") ||
    err.includes("Unexpected token 'export'") ||
    err.includes("import declarations may only appear") ||
    err.includes("export declarations may only appear") ||
    err.includes("await is only valid in async functions") ||
    err.includes("import.meta")
  );
}

function verifySyntaxFast(targetPath, content) {
  const ext = path.extname(targetPath).toLowerCase().replace(/^\./, "");
  if (!ext) return;
  if (ext === "json") {
    try {
      const cleanJson = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
      JSON.parse(cleanJson);
    } catch {
      throw new Error("Invalid JSON syntax (or disallowed NaN/Infinity constant)");
    }
  } else if (ext === "py") {
    const res = spawnSync("python3", ["-I", "-c", "import ast,sys; ast.parse(sys.stdin.read(), filename=sys.argv[1])", targetPath], {
      input: content,
      encoding: "utf8",
      timeout: SYNTAX_CHECK_TIMEOUT_MS,
    });
    if (!res.error && res.status !== 0 && res.status !== null) {
      const lines = String(res.stderr || "").trim().split("\n");
      throw new Error(`Python syntax error: ${lines[lines.length - 1] || "SyntaxError"}`);
    }
  } else if (ext === "js" || ext === "mjs" || ext === "cjs") {
    if (ext === "mjs") {
      const err = checkNodeStdin(content, "module");
      if (err) throw new Error(`JS syntax error: ${extractNodeError(err)}`);
    } else if (ext === "cjs") {
      const err = checkNodeStdin(content, "commonjs");
      if (err) throw new Error(`JS syntax error: ${extractNodeError(err)}`);
    } else if (isNearestPkgEsm(targetPath)) {
      const err = checkNodeStdin(content, "module");
      if (err) {
        if (err.includes("Unexpected token '<'") && looksLikeJsx(content)) return;
        throw new Error(`JS syntax error: ${extractNodeError(err)}`);
      }
    } else {
      const err = checkNodeStdin(content, "commonjs");
      if (err) {
        if (isEsmFallbackError(err)) {
          const err2 = checkNodeStdin(content, "module");
          if (err2) {
            if (err2.includes("Unexpected token '<'") && looksLikeJsx(content)) return;
            throw new Error(`JS syntax error: ${extractNodeError(err2)}`);
          }
        } else {
          if (err.includes("Unexpected token '<'") && looksLikeJsx(content)) return;
          throw new Error(`JS syntax error: ${extractNodeError(err)}`);
        }
      }
    }
  } else if (ext === "toml") {
    const res = spawnSync("python3", ["-I", "-c", "import sys,tomllib; tomllib.loads(sys.stdin.read())"], {
      input: content,
      encoding: "utf8",
      timeout: SYNTAX_CHECK_TIMEOUT_MS,
    });
    if (!res.error && res.status !== 0 && res.status !== null) {
      const stderr = String(res.stderr || "");
      if (!stderr.includes("No module named 'tomllib'")) {
        const lines = stderr.trim().split("\n");
        throw new Error(`TOML syntax error: ${lines[lines.length - 1] || "TOML syntax error"}`);
      }
    }
  } else if (ext === "yaml" || ext === "yml") {
    validateYamlStructural(content);
  } else if (ext === "v" || ext === "sv") {
    if (findInPath("verilator")) {
      runHdlLinter("verilator", ["--lint-only"], content, ext, targetPath);
    } else if (findInPath("iverilog")) {
      runHdlLinter("iverilog", ["-t", "null"], content, ext, targetPath);
    }
  }
}

function validateFileContent(targetPath, content, validateSyntax = true) {
  if (hasLoneUtf16SurrogateStr(content)) {
    throw new Error("Content contains invalid lone UTF-16 surrogate characters");
  }
  const buf = Buffer.from(content, "utf8");
  if (hasLoneUtf16Surrogate(buf)) {
    throw new Error("Content contains invalid lone UTF-16 surrogate characters");
  }
  const secretLabel = scanSecretsInText(content);
  if (secretLabel) {
    throw new Error(`[BLOCK] Potential ${secretLabel} detected. Do not write secrets to files.`);
  }
  if (validateSyntax) {
    verifySyntaxFast(targetPath, content);
  }
}

function parseGutterLine(line) {
  const m = /^[ \t]*(\d+)[|\t](.*)$/.exec(line);
  if (!m) return null;
  return { num: Number.parseInt(m[1], 10), rest: m[2] };
}

function checkNoPastedGutter(text, fieldName) {
  const lines = text.split("\n");
  if (lines.length < 2) return;
  const nums = [];
  for (const l of lines) {
    if (!l) continue;
    const p = parseGutterLine(l);
    if (!p) return;
    nums.push(p.num);
  }
  if (nums.length < 2) return;
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] !== nums[i - 1] + 1) return;
  }
  throw new Error(`Refusing ${fieldName} containing consecutive 'N|' line-number gutters`);
}

function stripGutterForOld(oldStr, targetContent) {
  const lines = oldStr.split(/(?<=\n)/);
  if (!lines.length) return null;
  const nums = [];
  const out = [];
  let matched = 0;
  let nonEmpty = 0;
  for (const line of lines) {
    const hasNl = line.endsWith("\n");
    const body = hasNl ? line.slice(0, -1) : line;
    if (body.length > 0) nonEmpty += 1;
    const p = parseGutterLine(body);
    if (p) {
      matched += 1;
      nums.push(p.num);
      out.push(`${p.rest}${hasNl ? "\n" : ""}`);
    } else {
      out.push(line);
    }
  }
  if (matched === 0 || matched * 2 < nonEmpty) return null;
  const stripped = out.join("");
  if (matched === 1) {
    if (nonEmpty !== 1 || !stripped.trim() || targetContent.includes(`${nums[0]}|`)) {
      return null;
    }
  } else {
    let consecutive = true;
    for (let i = 1; i < nums.length; i += 1) {
      if (nums[i] !== nums[i - 1] + 1) {
        consecutive = false;
        break;
      }
    }
    if (!consecutive && targetContent.includes(`${nums[0]}|`)) return null;
  }
  return stripped === oldStr ? null : stripped;
}

function exactSpans(content, needle) {
  if (!needle) return [];
  const spans = [];
  let start = 0;
  while (true) {
    const pos = content.indexOf(needle, start);
    if (pos === -1) break;
    spans.push([pos, pos + needle.length]);
    start = pos + needle.length;
  }
  return spans;
}

function splitLinesWithOffsets(content) {
  const lines = content.split(/(?<=\n)/);
  if (lines.length === 1 && lines[0] === "") return { lines: [], offsets: [0] };
  const offsets = [0];
  let pos = 0;
  for (const l of lines) {
    pos += l.length;
    offsets.push(pos);
  }
  return { lines, offsets };
}

function findLineSpans(content, needle, transform) {
  let needleLines = needle.split("\n");
  if (needle.endsWith("\n") && needleLines[needleLines.length - 1] === "") {
    needleLines = needleLines.slice(0, -1);
  }
  if (needleLines.length === 0 || (needleLines.length === 1 && needleLines[0] === "")) return [];
  const { lines: cLines, offsets } = splitLinesWithOffsets(content);
  const w = needleLines.length;
  if (w > cLines.length) return [];
  const normNeedle = needleLines.map((l) => transform(l.replace(/\r$/, "")));
  const spans = [];
  for (let i = 0; i <= cLines.length - w; i += 1) {
    let ok = true;
    for (let j = 0; j < w; j += 1) {
      const clean = cLines[i + j].replace(/\n$/, "").replace(/\r$/, "");
      if (transform(clean) !== normNeedle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const start = offsets[i];
      let end = offsets[i + w];
      if (!needle.endsWith("\n") && end > start && content[end - 1] === "\n") {
        end -= 1;
        if (end > start && content[end - 1] === "\r") end -= 1;
      }
      spans.push([start, end]);
    }
  }
  return spans;
}

function leadingIndent(line) {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0] : "";
}

function findIndentationFlexibleSpans(content, needle) {
  let needleLines = needle.split("\n");
  if (needle.endsWith("\n") && needleLines[needleLines.length - 1] === "") {
    needleLines = needleLines.slice(0, -1);
  }
  const { lines: cLines, offsets } = splitLinesWithOffsets(content);
  const w = needleLines.length;
  if (w === 0 || w > cLines.length) return [];
  const nonEmptyNeedles = needleLines.filter((l) => l.trim().length > 0);
  const minIndent = nonEmptyNeedles.length
    ? Math.min(...nonEmptyNeedles.map((l) => leadingIndent(l).length))
    : 0;
  const strippedNeedle = needleLines.map((l) => {
    const c = l.replace(/\r$/, "");
    return c.length >= minIndent ? c.slice(minIndent) : c.replace(/^[ \t]+/, "");
  });
  const spans = [];
  for (let i = 0; i <= cLines.length - w; i += 1) {
    const chunk = cLines.slice(i, i + w).map((l) => l.replace(/\n$/, "").replace(/\r$/, ""));
    const nonEmptyC = chunk.filter((l) => l.trim().length > 0);
    const cIndent = nonEmptyC.length ? Math.min(...nonEmptyC.map((l) => leadingIndent(l).length)) : 0;
    let ok = true;
    for (let j = 0; j < w; j += 1) {
      const line = chunk[j];
      const st = line.length >= cIndent ? line.slice(cIndent) : line.replace(/^[ \t]+/, "");
      if (st !== strippedNeedle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const start = offsets[i];
      let end = offsets[i + w];
      if (!needle.endsWith("\n") && end > start && content[end - 1] === "\n") {
        end -= 1;
        if (end > start && content[end - 1] === "\r") end -= 1;
      }
      spans.push([start, end]);
    }
  }
  return spans;
}

function unescapeBasic(text) {
  return text.replace(/\\([ntr"'])/g, (_, ch) => {
    if (ch === "n") return "\n";
    if (ch === "t") return "\t";
    if (ch === "r") return "\r";
    return ch;
  });
}

const UNICODE_PUNCT_MAP = {
  0x2018: "'",
  0x2019: "'",
  0x201c: '"',
  0x201d: '"',
  0x2013: "-",
  0x2014: "-",
  0x00a0: " ",
  0x2002: " ",
  0x2003: " ",
  0x2009: " ",
};

function normalizeUnicodeLine(line) {
  let out = "";
  for (let i = 0; i < line.length; i += 1) {
    const repl = UNICODE_PUNCT_MAP[line.charCodeAt(i)];
    out += repl !== undefined ? repl : line[i];
  }
  return out;
}

function runPreciseStrategies(content, needle) {
  let spans = exactSpans(content, needle);
  if (spans.length) return { strategy: "exact", spans };
  spans = findLineSpans(content, needle, (l) => l.trim());
  if (spans.length) return { strategy: "line_trimmed", spans };
  spans = findLineSpans(content, needle, (l) => l.trim().replace(/[ \t]+/g, " "));
  if (spans.length) return { strategy: "whitespace_normalized", spans };
  spans = findIndentationFlexibleSpans(content, needle);
  if (spans.length) return { strategy: "indentation_flexible", spans };
  const unescaped = unescapeBasic(needle);
  if (unescaped !== needle) {
    spans = exactSpans(content, unescaped);
    if (spans.length) return { strategy: "escape_normalized", spans };
  }
  const trimmed = needle.trim();
  if (trimmed && trimmed !== needle) {
    spans = exactSpans(content, trimmed);
    if (spans.length) return { strategy: "trimmed_boundary", spans };
  }
  spans = findLineSpans(content, needle, normalizeUnicodeLine);
  if (spans.length) return { strategy: "unicode_normalized", spans };
  return { strategy: "", spans: [] };
}

function reindentReplacement(matchedRegion, oldStr, newStr) {
  const tLine = matchedRegion.split("\n").find((l) => l.trim().length > 0) || "";
  const sLine = oldStr.split("\n").find((l) => l.trim().length > 0) || "";
  const targetIndent = leadingIndent(tLine);
  const sourceIndent = leadingIndent(sLine);
  if (targetIndent === sourceIndent) return newStr;
  const lines = newStr.split("\n");
  return lines
    .map((line, idx) => {
      if (idx === lines.length - 1 && line === "" && newStr.endsWith("\n")) return "";
      if (!line.trim()) return "";
      if (sourceIndent && line.startsWith(sourceIndent)) {
        return `${targetIndent}${line.slice(sourceIndent.length)}`;
      }
      return `${targetIndent}${line.replace(/^[ \t]+/, "")}`;
    })
    .join("\n");
}

function detectEscapeDrift(oldRegion, newStr) {
  if (!oldRegion.includes("\\n") && newStr.includes("\\n") && !newStr.includes("\n") && oldRegion.includes("\n")) {
    return "Detected literal \\n escape drift in replacement";
  }
  const oldBs = (oldRegion.match(/\\/g) || []).length;
  const newDbl = (newStr.match(/\\\\/g) || []).length;
  if (!oldRegion.includes("\\\\") && newDbl >= 2 && oldBs > 0 && newDbl >= oldBs) {
    return "Detected backslash doubling drift in replacement";
  }
  return null;
}

function similarityRatio(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const ac = [...a].slice(0, 240);
  const bc = [...b].slice(0, 240);
  const m = ac.length;
  const n = bc.length;
  let prev = new Array(n + 1).fill(0);
  let curr = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      curr[j] = ac[i - 1] === bc[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1]);
    }
    [prev, curr] = [curr, prev];
    curr.fill(0);
  }
  return (2 * prev[n]) / (m + n);
}

function formatNoMatchHint(content, needle) {
  const first = needle.split("\n").map((l) => l.trim()).find(Boolean) || "";
  if (!first) return "old_string not found with any strategy";
  const scored = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const r = similarityRatio(first, lines[i].trim());
    if (r >= 0.35) scored.push([r, i + 1, lines[i].slice(0, 120)]);
  }
  if (!scored.length) return "old_string not found with any strategy";
  scored.sort((x, y) => y[0] - x[0] || x[1] - y[1]);
  return `old_string not found; closest lines -> ${scored
    .slice(0, 3)
    .map(([r, ln, txt]) => `L${ln} (${r.toFixed(2)}): ${txt}`)
    .join(" | ")}`;
}

function buildSimpleDiff(filename, before, after) {
  if (before === after) return "";
  const a = before.split("\n");
  const b = after.split("\n");
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }
  const ctxStart = Math.max(0, prefix - 3);
  const ctxAEnd = Math.min(a.length, aEnd + 3);
  const ctxBEnd = Math.min(b.length, bEnd + 3);
  const lines = [
    `--- a/${filename}`,
    `+++ b/${filename}`,
    `@@ -${ctxStart + 1},${ctxAEnd - ctxStart} +${ctxStart + 1},${ctxBEnd - ctxStart} @@`,
    ...a.slice(ctxStart, prefix).map((l) => ` ${l}`),
    ...a.slice(prefix, aEnd).map((l) => `-${l}`),
    ...b.slice(prefix, bEnd).map((l) => `+${l}`),
    ...a.slice(aEnd, ctxAEnd).map((l) => ` ${l}`),
  ];
  return `${lines.join("\n")}\n`;
}

function applyFuzzyReplace(content, oldStr, newStr, replaceAll, filename) {
  if (!oldStr) throw new Error("old must not be empty");
  if (oldStr === newStr) throw new Error("old and new are identical");
  checkNoPastedGutter(newStr, "new");

  const oldNorm = oldStr.replace(/\r\n/g, "\n");
  const newNorm = newStr.replace(/\r\n/g, "\n");
  let { strategy, spans } = runPreciseStrategies(content, oldNorm);
  let usedOld = oldNorm;

  if (!spans.length) {
    const unguttered = stripGutterForOld(oldNorm, content);
    if (unguttered) {
      const second = runPreciseStrategies(content, unguttered);
      if (second.spans.length) {
        strategy = `gutter+${second.strategy}`;
        spans = second.spans;
        usedOld = unguttered;
      }
    }
  }

  if (!spans.length) {
    if (content.includes(newNorm)) {
      const err = new Error("old not found, but new is already present");
      err.payload = { alreadyApplied: true };
      throw err;
    }
    const err = new Error(formatNoMatchHint(content, oldNorm));
    err.payload = { alreadyApplied: false };
    throw err;
  }

  if (spans.length > 1 && !replaceAll) {
    throw new Error(
      `Ambiguous match: found ${spans.length} occurrences via ${strategy}; pass replaceAll=true or add context`
    );
  }

  const drift = detectEscapeDrift(content.slice(spans[0][0], spans[0][1]), newNorm);
  if (drift) throw new Error(drift);

  let updated = "";
  let lastEnd = 0;
  for (const [start, end] of spans) {
    updated += content.slice(lastEnd, start);
    const region = content.slice(start, end);
    updated +=
      strategy !== "exact" && !strategy.endsWith("+exact")
        ? reindentReplacement(region, usedOld, newNorm)
        : newNorm;
    lastEnd = end;
  }
  updated += content.slice(lastEnd);
  return { updated, strategy, diff: buildSimpleDiff(filename, content, updated) };
}

function applyInsertText(content, text, before, after, line, filename) {
  checkNoPastedGutter(text, "text");
  const modes = [before !== undefined, after !== undefined, line !== undefined].filter(Boolean).length;
  if (modes !== 1) throw new Error("Specify exactly one of before, after, or line");
  const textNorm = text.replace(/\r\n/g, "\n");
  let updated;
  let strategy;
  if (line !== undefined) {
    const lines = content ? content.split(/(?<=\n)/) : [];
    const idx = line <= 1 ? 0 : Math.min(line - 1, lines.length);
    const chunk = textNorm.endsWith("\n") || lines.length === 0 ? textNorm : `${textNorm}\n`;
    updated = `${lines.slice(0, idx).join("")}${chunk}${lines.slice(idx).join("")}`;
    strategy = `line:${line}`;
  } else {
    const anchor = String(before !== undefined ? before : after).replace(/\r\n/g, "\n");
    const found = runPreciseStrategies(content, anchor);
    if (!found.spans.length) throw new Error(formatNoMatchHint(content, anchor));
    if (found.spans.length > 1) throw new Error(`Ambiguous anchor: ${found.spans.length} matches`);
    const [start, end] = found.spans[0];
    if (before !== undefined) {
      const chunk = textNorm.endsWith("\n") ? textNorm : `${textNorm}\n`;
      updated = `${content.slice(0, start)}${chunk}${content.slice(start)}`;
      strategy = `before+${found.strategy}`;
    } else {
      const chunk = textNorm.startsWith("\n") ? textNorm : `\n${textNorm}`;
      updated = `${content.slice(0, end)}${chunk}${content.slice(end)}`;
      strategy = `after+${found.strategy}`;
    }
  }
  return { updated, strategy, diff: buildSimpleDiff(filename, content, updated) };
}

function encodeWithStyle(content, hasBom, hasCrlf) {
  const norm = hasCrlf ? content.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") : content;
  const body = Buffer.from(norm, "utf8");
  return hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
}

function writeAtomicRaw(target, payload, mode) {
  checkNoSymlinkTarget(target);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = path.join(parent, `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(tmp, flags, mode);
  try {
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
    fs.fsyncSync(fd);
    if (process.platform !== "win32") {
      fs.fchmodSync(fd, mode);
    }
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmp);
    } catch {
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
    }
    throw err;
  }
  const expected = sha256Hex(payload);
  const { raw: actualBytes } = readRegularBytes(target);
  const actual = sha256Hex(actualBytes);
  if (actual !== expected) throw new Error(`Post-write sha256 mismatch on ${target}`);
  return actual;
}

function loadExistingForMutation(target, expectSha256, mustExist) {
  try {
    fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      if (mustExist) throw new Error(`File not found: ${target}`);
      if (expectSha256) throw new Error(`Expected sha256 on missing file: ${target}`);
      return null;
    }
    throw err;
  }
  const { raw, mode } = readRegularBytes(target);
  const currentSha = sha256Hex(raw);
  if (expectSha256 && currentSha !== expectSha256) {
    throw new Error(
      `Stale write blocked on ${target}: expected sha256 ${expectSha256.slice(0, 12)}, got ${currentSha.slice(0, 12)}`
    );
  }
  const decoded = decodeTextBytes(raw, target);
  return { raw, decoded, currentSha, mode };
}

function buildAdrSummary(args = {}) {
  const parts = [];
  if (typeof args.intent === "string" && args.intent) parts.push(args.intent);
  if (typeof args.reason === "string" && args.reason) parts.push(args.reason);
  if (typeof args.content === "string" && args.content) parts.push(args.content);
  if (typeof args.new_string === "string" && args.new_string) parts.push(args.new_string);
  if (typeof args.replace === "string" && args.replace) parts.push(args.replace);
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (typeof e?.new_string === "string") parts.push(e.new_string);
      else if (typeof e?.content === "string") parts.push(e.content);
      else if (typeof e?.replace === "string") parts.push(e.replace);
    }
  }
  if (Array.isArray(args.files)) {
    for (const f of args.files) {
      if (typeof f?.content === "string") parts.push(f.content);
    }
  }
  return parts.join("\n").slice(0, 8192);
}

async function checkAdrLocksPreflight(paths, cwdCanon, sessionId, restCaller, env, adrOpts = {}) {
  if (env.NINEROUTER_DISABLE_BOARD === "1" || env.NINEROUTER_ADR_LOCK_HOOK === "0") return;
  if (!restCaller || !paths.length) return;
  if (!sessionId && env.NINEROUTER_ADR_LOCK_HOOK !== "1") return;
  const strict = env.NINEROUTER_ADR_LOCK_STRICT === "1";
  const proposedSummary = typeof adrOpts.proposedSummary === "string" ? adrOpts.proposedSummary : "";
  const overrideToken = typeof adrOpts.overrideToken === "string" ? adrOpts.overrideToken : "";
  try {
    const res = await restCaller(
      "POST",
      "/api/native-agents/adr-lock",
      { action: "check", paths: paths.slice(0, 50), repoRoot: cwdCanon },
      { timeoutMs: 1500 }
    );
    if (res && res.locked) {
      const locks = Array.isArray(res.locks) ? res.locks : null;
      const detail =
        res.contextText ||
        (locks ? locks.map((l) => l.decision || l.glob).filter(Boolean).join("; ") : "") ||
        "protected path";
      if (locks && locks.length > 0) {
        const matchedPaths = [...new Set(locks.flatMap((l) => (Array.isArray(l.matchedPaths) ? l.matchedPaths : [])))];
        const assertPaths = matchedPaths.length > 0 ? matchedPaths : paths.slice(0, 50);
        for (const targetPath of assertPaths) {
          const assertRes = await restCaller(
            "POST",
            "/api/native-agents/adr-lock",
            {
              action: "assert",
              path: targetPath,
              proposedSummary,
              overrideToken,
              repoRoot: cwdCanon,
            },
            { timeoutMs: 1500 }
          );
          if (assertRes && assertRes.allowed === false) {
            throw new Error(`[BLOCK] ADR lock active: ${detail}`);
          }
          if (assertRes && assertRes.allowed === true) {
            continue;
          }
          const summaryLower = proposedSummary.toLowerCase();
          const hasKeywordConflict = locks.some(
            (l) => Array.isArray(l.conflictKeywords) && l.conflictKeywords.some((kw) => summaryLower.includes(String(kw).toLowerCase()))
          );
          if (hasKeywordConflict || !overrideToken) {
            throw new Error(`[BLOCK] ADR lock active: ${detail}`);
          }
        }
        return;
      }
      throw new Error(`[BLOCK] ADR lock active: ${detail}`);
    }
  } catch (err) {
    if (err && String(err.message || "").startsWith("[BLOCK]")) throw err;
    if (err?.status === 409 || err?.payload?.code === "ADR_LOCK_VIOLATION") {
      throw new Error(`[BLOCK] ADR lock active: ${err.message || "ADR lock conflict"}`);
    }
    if (strict) {
      throw new Error(`[BLOCK] ADR lock check failed: ${err?.message || "server unavailable"}`);
    }
  }
}

async function emitContractDriftMcp(filePath, content, cwdCanon, sessionId, restCaller, env) {
  if (env.NINEROUTER_DISABLE_BOARD === "1" || env.NINEROUTER_CONTRACT_DRIFT_HOOK === "0") return;
  if (!restCaller || (!sessionId && env.NINEROUTER_CONTRACT_DRIFT_HOOK !== "1")) return;
  const ext = path.extname(filePath).toLowerCase();
  if (!CONTRACT_SOURCE_EXTS.has(ext)) return;
  await restCaller(
    "POST",
    "/api/native-agents/contract-drift",
    {
      repoRoot: cwdCanon,
      filePath,
      content: String(content || "").slice(0, MAX_CONTRACT_DRIFT_CHARS),
      sessionId: sessionId || "",
    },
    { timeoutMs: 1000 }
  ).catch(() => {});
}

async function recordMcpSpinEvent(sessionKey, event, hasServerTarget, restCaller, env) {
  const key = sessionKey || "default";
  if (!SPIN_RING_MAP.has(key) && SPIN_RING_MAP.size >= MAX_SPIN_SESSIONS) {
    const oldestKey = SPIN_RING_MAP.keys().next().value;
    if (oldestKey !== undefined) SPIN_RING_MAP.delete(oldestKey);
  }
  const prev = SPIN_RING_MAP.get(key) || [];
  const next = [...prev.slice(-(MAX_SPIN_EVENTS - 1)), event];
  SPIN_RING_MAP.set(key, next);
  if (!event.isError) return null;
  let tailFailures = 0;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i]?.isError) tailFailures += 1;
    else break;
  }
  if (tailFailures < 2 || !hasServerTarget || !restCaller || env.NINEROUTER_DISABLE_BOARD === "1") {
    return null;
  }
  try {
    const res = await restCaller(
      "POST",
      "/api/native-agents/silent-spin",
      { action: "evaluate", events: next },
      { timeoutMs: 1000 }
    );
    if (res && typeof res.hint === "string" && res.hint && res.status !== "OK") {
      return res.hint;
    }
  } catch {
  }
  return null;
}

async function agentBoardPreflight(args, paths, createdPaths, op, cwdCanon, backupExisting, restCaller, env) {
  const sessionId = String(args.sessionId || env.NINEROUTER_SESSION_ID || "").trim();
  const allPaths = [];
  for (const p of paths) {
    if (!allPaths.includes(p)) allPaths.push(p);
  }
  for (const p of createdPaths) {
    if (!allPaths.includes(p)) allPaths.push(p);
  }
  const proposedSummary = buildAdrSummary(args);
  const overrideToken = String(args.overrideToken || args.adrOverrideToken || env.NINEROUTER_ADR_OVERRIDE_TOKEN || "").trim();
  await checkAdrLocksPreflight(allPaths, cwdCanon, sessionId, restCaller, env, {
    proposedSummary,
    overrideToken,
  });
  if (!sessionId || !restCaller) return { sessionId: "", checkpointId: null };
  let checkpointId = null;
  try {
    const checkBody = {
      action: "conflict.check",
      sessionId,
      paths: allPaths.slice(0, 50),
      op,
      cwd: cwdCanon,
      projectRoot: cwdCanon,
    };
    if (args.challengeId && args.approvalToken) {
      checkBody.challengeId = args.challengeId;
      checkBody.approvalToken = args.approvalToken;
    }
    const res = await restCaller("POST", "/api/native-agents", checkBody);
    if (res && typeof res === "object" && !Array.isArray(res)) {
      if (res.taintBlocked) {
        throw new Error(`[BLOCK] Agent Board taint guard blocked: ${res.taintBlockReason || "tainted session"}`);
      }
      const policy = String(res.policy || res.conflict_policy || "warn").toLowerCase();
      if (Array.isArray(res.conflicts) && res.conflicts.length > 0 && policy === "block" && !res.overridden) {
        throw new Error("[BLOCK] Agent Board conflict policy blocked file mutation");
      }
    } else if (Array.isArray(res)) {
      if (res.some((item) => String(item?.policy || "").toLowerCase() === "block")) {
        throw new Error("[BLOCK] Agent Board conflict policy blocked file mutation");
      }
    }
    if ((backupExisting && paths.length > 0) || createdPaths.length > 0) {
      const backupBody = {
        action: "shadow.backup",
        sessionId,
        paths: paths.slice(0, 50),
        cwd: cwdCanon,
        projectRoot: cwdCanon,
      };
      if (createdPaths.length > 0) {
        backupBody.createdPaths = createdPaths.slice(0, 50);
      }
      const bRes = await restCaller("POST", "/api/native-agents", backupBody).catch(() => null);
      const rawId = bRes?.id || bRes?.checkpointId || "";
      if (typeof rawId === "string" && rawId.trim()) checkpointId = rawId.trim();
    }
    if (allPaths.length > 0) {
      await restCaller("POST", "/api/native-agents", {
        action: "claim.add",
        sessionId,
        paths: allPaths.slice(0, 50),
        kind: "editing",
        cwd: cwdCanon,
        projectRoot: cwdCanon,
      }).catch(() => {});
    }
  } catch (err) {
    if (err && String(err.message || "").startsWith("[BLOCK]")) throw err;
  }
  return { sessionId, checkpointId };
}

async function sealBackupHashes(checkpointId, hashes, cwdCanon, restCaller) {
  if (!checkpointId || !restCaller) return;
  const entries = Object.entries(hashes || {}).slice(0, 200);
  if (entries.length === 0) return;
  await restCaller("POST", "/api/native-agents", {
    action: "shadow.seal",
    id: checkpointId,
    hashes: Object.fromEntries(entries),
    cwd: cwdCanon,
    projectRoot: cwdCanon,
  }).catch(() => {});
}

async function agentBoardPostRecord(sessionId, tool, op, filePath, shaAfter, cwdCanon, restCaller, env) {
  writeActivityEntry(tool, filePath, "ok", env);
  if (sessionId && restCaller) {
    await restCaller("POST", "/api/native-agents", {
      action: "event.record",
      sessionId,
      path: filePath,
      op,
      tool,
      shaAfter,
      cwd: cwdCanon,
      projectRoot: cwdCanon,
    }).catch(() => {});
  }
}

function parseSingleRange(spec) {
  const trimmed = spec.trim();
  if (!trimmed) throw new Error("Empty line range");
  const dashIdx = trimmed.indexOf("-");
  if (dashIdx !== -1) {
    const a = trimmed.slice(0, dashIdx).trim();
    const b = trimmed.slice(dashIdx + 1).trim();
    if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) {
      throw new Error(`Invalid line range '${trimmed}'`);
    }
    const start = Number.parseInt(a, 10);
    const end = Number.parseInt(b, 10);
    if (start < 1 || end < start) throw new Error(`Invalid line range '${trimmed}'`);
    return [start, end];
  }
  if (!/^\d+$/.test(trimmed)) throw new Error(`Invalid line range '${trimmed}'`);
  const line = Number.parseInt(trimmed, 10);
  if (line < 1) throw new Error(`Invalid line range '${trimmed}'`);
  return [line, line];
}

function parseRangesArg(val) {
  const specs = [];
  if (typeof val === "string") {
    for (const part of val.split(",")) {
      const t = part.trim();
      if (t) specs.push(t);
    }
  } else if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item !== "string") throw new Error("ranges items must be strings");
      for (const part of item.split(",")) {
        const t = part.trim();
        if (t) specs.push(t);
      }
    }
  } else {
    throw new Error("ranges must be a string or array of strings");
  }
  if (specs.length === 0) throw new Error("ranges must not be empty");
  if (specs.length > 20) throw new Error("ranges supports at most 20 intervals");
  const parsed = specs.map(parseSingleRange).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [s, e] of parsed) {
    if (merged.length > 0 && s <= merged[merged.length - 1][1] + 1) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

function execFileRead(args, env) {
  const parsedRanges = args.ranges !== undefined && args.ranges !== null ? parseRangesArg(args.ranges) : null;
  let target;
  try {
    ({ target } = validateTargetPath(args.path, args.cwd, false, env));
  } catch (err) {
    writeActivityEntry("file_read", err.message, "block", env);
    throw err;
  }
  const { raw } = readRegularBytes(target);
  const sha256 = sha256Hex(raw);
  const decoded = decodeTextBytes(raw, target);
  const lines = decoded.text.split("\n");
  if (decoded.text.endsWith("\n") && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;

  if (parsedRanges) {
    const chunks = [];
    let truncatedLines = false;
    let truncated = false;
    let usedChars = 0;

    for (const [start, end] of parsedRanges) {
      const sIdx = Math.min(start - 1, totalLines);
      const eIdx = Math.min(end, totalLines);
      const rangeLines = [];
      for (let i = sIdx; i < eIdx; i += 1) {
        const rawLine = lines[i];
        const formatted = `${i + 1}|${rawLine}`;
        if (formatted.length > MAX_LINE_LENGTH && [...formatted].length > MAX_LINE_LENGTH) {
          truncatedLines = true;
        }
        if ((chunks.length > 0 || rangeLines.length > 0) && usedChars + formatted.length + 1 > READ_CHAR_BUDGET) {
          truncated = true;
          break;
        }
        usedChars += formatted.length + 1;
        rangeLines.push(formatted);
      }
      if (rangeLines.length > 0) chunks.push(rangeLines.join("\n"));
      if (truncated) break;
    }

    const joined = chunks.join("\n...\n");
    const guarded = applyOutputGuard(joined, OUTPUT_GUARD_MAX_BYTES, "file_read");
    if (guarded.spilled) truncated = true;
    return {
      path: target,
      sha256,
      totalLines,
      rangesCount: parsedRanges.length,
      truncated,
      truncatedLines,
      text: guarded.text,
      ...(guarded.logPath ? { logPath: guarded.logPath } : {}),
    };
  }

  const offset = Math.max(1, Number.isInteger(args.offset) ? args.offset : 1);
  const limit = Math.min(MAX_READ_LIMIT, Math.max(1, Number.isInteger(args.limit) ? args.limit : DEFAULT_READ_LIMIT));
  const startIdx = Math.min(offset - 1, totalLines);
  const endIdx = Math.min(startIdx + limit, totalLines);

  const outLines = [];
  let usedChars = 0;
  let lastEmitted = startIdx;
  let truncatedLines = false;
  let truncated = false;

  for (let i = startIdx; i < endIdx; i += 1) {
    const rawLine = lines[i];
    const formatted = `${i + 1}|${rawLine}`;
    if (formatted.length > MAX_LINE_LENGTH && [...formatted].length > MAX_LINE_LENGTH) {
      truncatedLines = true;
    }
    if (outLines.length > 0 && usedChars + formatted.length + 1 > READ_CHAR_BUDGET) {
      truncated = true;
      break;
    }
    usedChars += formatted.length + 1;
    outLines.push(formatted);
    lastEmitted = i + 1;
  }
  if (lastEmitted < endIdx) truncated = true;

  const guarded = applyOutputGuard(outLines.join("\n"), OUTPUT_GUARD_MAX_BYTES, "file_read");
  if (guarded.spilled) truncated = true;

  return {
    path: target,
    sha256,
    totalLines,
    offset,
    limit,
    nextOffset: lastEmitted < totalLines ? lastEmitted + 1 : null,
    truncated,
    truncatedLines,
    text: guarded.text,
    ...(guarded.logPath ? { logPath: guarded.logPath } : {}),
  };
}

async function execFileWrite(args, restCaller, env) {
  let target;
  let cwdCanon;
  try {
    ({ target, cwdCanon } = validateTargetPath(args.path, args.cwd, true, env));
  } catch (err) {
    writeActivityEntry("file_write", err.message, "block", env);
    throw err;
  }
  checkNoPastedGutter(args.content, "content");
  const existing = loadExistingForMutation(target, args.expectSha256, false);
  const normalized = args.content.replace(/\r\n/g, "\n");
  const validateSyntax = args.validateSyntax !== false;
  try {
    validateFileContent(target, normalized, validateSyntax);
  } catch (err) {
    writeActivityEntry("file_write", err.message, "block", env);
    throw err;
  }
  const hasBom = existing ? existing.decoded.hasBom : false;
  const hasCrlf = existing ? existing.decoded.hasCrlf : false;
  const mode = existing ? existing.mode : 0o644;
  const created = !existing;
  const backupPaths = created ? [] : [target];
  const createdPaths = created ? [target] : [];
  const { sessionId, checkpointId } = await agentBoardPreflight(
    args,
    backupPaths,
    createdPaths,
    created ? "create" : "write",
    cwdCanon,
    !created,
    restCaller,
    env
  );
  const payload = encodeWithStyle(normalized, hasBom, hasCrlf);
  const sha256 = writeAtomicRaw(target, payload, mode);
  if (checkpointId) {
    await sealBackupHashes(checkpointId, { [target]: sha256 }, cwdCanon, restCaller);
  }
  await agentBoardPostRecord(sessionId, "file_write", created ? "create" : "write", target, sha256, cwdCanon, restCaller, env);
  await emitContractDriftMcp(target, normalized, cwdCanon, sessionId, restCaller, env);
  return {
    path: target,
    sha256,
    bytes: payload.length,
    created,
    ...(checkpointId ? { checkpointId } : {}),
  };
}

async function execFilePatch(args, restCaller, env) {
  const dryRun = Boolean(args.dryRun);
  let target;
  let cwdCanon;
  try {
    ({ target, cwdCanon } = validateTargetPath(args.path, args.cwd, !dryRun, env));
  } catch (err) {
    writeActivityEntry("file_patch", err.message, "block", env);
    throw err;
  }
  const existing = loadExistingForMutation(target, args.expectSha256, true);
  const { updated, strategy, diff } = applyFuzzyReplace(
    existing.decoded.text,
    args.old,
    args.new,
    Boolean(args.replaceAll),
    path.basename(target)
  );
  const validateSyntax = args.validateSyntax !== false;
  try {
    validateFileContent(target, updated, validateSyntax);
  } catch (err) {
    writeActivityEntry("file_patch", err.message, "block", env);
    throw err;
  }
  const guardedDiff = applyOutputGuard(diff, OUTPUT_GUARD_MAX_BYTES, "diff");
  if (dryRun) {
    return {
      path: target,
      strategy,
      dryRun: true,
      sha256: existing.currentSha,
      diff: guardedDiff.text,
      ...(guardedDiff.logPath ? { diffLogPath: guardedDiff.logPath } : {}),
    };
  }
  const { sessionId, checkpointId } = await agentBoardPreflight(args, [target], [], "edit", cwdCanon, true, restCaller, env);
  const payload = encodeWithStyle(updated, existing.decoded.hasBom, existing.decoded.hasCrlf);
  const sha256 = writeAtomicRaw(target, payload, existing.mode);
  if (checkpointId) {
    await sealBackupHashes(checkpointId, { [target]: sha256 }, cwdCanon, restCaller);
  }
  await agentBoardPostRecord(sessionId, "file_patch", "edit", target, sha256, cwdCanon, restCaller, env);
  await emitContractDriftMcp(target, updated, cwdCanon, sessionId, restCaller, env);
  return {
    path: target,
    strategy,
    dryRun: false,
    sha256,
    diff: guardedDiff.text,
    ...(checkpointId ? { checkpointId } : {}),
    ...(guardedDiff.logPath ? { diffLogPath: guardedDiff.logPath } : {}),
  };
}

async function execFileInsert(args, restCaller, env) {
  const dryRun = Boolean(args.dryRun);
  let target;
  let cwdCanon;
  try {
    ({ target, cwdCanon } = validateTargetPath(args.path, args.cwd, !dryRun, env));
  } catch (err) {
    writeActivityEntry("file_insert", err.message, "block", env);
    throw err;
  }
  const existing = loadExistingForMutation(target, args.expectSha256, true);
  const { updated, strategy, diff } = applyInsertText(
    existing.decoded.text,
    args.text,
    args.before,
    args.after,
    args.line,
    path.basename(target)
  );
  const validateSyntax = args.validateSyntax !== false;
  try {
    validateFileContent(target, updated, validateSyntax);
  } catch (err) {
    writeActivityEntry("file_insert", err.message, "block", env);
    throw err;
  }
  const guardedDiff = applyOutputGuard(diff, OUTPUT_GUARD_MAX_BYTES, "diff");
  if (dryRun) {
    return {
      path: target,
      strategy,
      dryRun: true,
      sha256: existing.currentSha,
      diff: guardedDiff.text,
      ...(guardedDiff.logPath ? { diffLogPath: guardedDiff.logPath } : {}),
    };
  }
  const { sessionId, checkpointId } = await agentBoardPreflight(args, [target], [], "edit", cwdCanon, true, restCaller, env);
  const payload = encodeWithStyle(updated, existing.decoded.hasBom, existing.decoded.hasCrlf);
  const sha256 = writeAtomicRaw(target, payload, existing.mode);
  if (checkpointId) {
    await sealBackupHashes(checkpointId, { [target]: sha256 }, cwdCanon, restCaller);
  }
  await agentBoardPostRecord(sessionId, "file_insert", "edit", target, sha256, cwdCanon, restCaller, env);
  return {
    path: target,
    strategy,
    dryRun: false,
    sha256,
    diff: guardedDiff.text,
    ...(checkpointId ? { checkpointId } : {}),
    ...(guardedDiff.logPath ? { diffLogPath: guardedDiff.logPath } : {}),
  };
}

async function execFileBatch(args, restCaller, env) {
  const ops = args.operations || [];
  const dryRun = Boolean(args.dryRun);
  let cwdCanon = null;
  const states = new Map();
  const order = [];
  const diffs = [];

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    let target;
    let c;
    try {
      ({ target, cwdCanon: c } = validateTargetPath(op.path, args.cwd, !dryRun, env));
    } catch (err) {
      writeActivityEntry("file_batch", err.message, "block", env);
      throw new Error(`Operation #${i}: ${err.message}`);
    }
    if (!cwdCanon) cwdCanon = c;
    if (!states.has(target)) {
      const loaded = loadExistingForMutation(target, op.expectSha256, op.action !== "write");
      states.set(
        target,
        loaded
          ? {
              target,
              existed: true,
              originalRaw: loaded.raw,
              originalSha: loaded.currentSha,
              originalMode: loaded.mode,
              hasBom: loaded.decoded.hasBom,
              hasCrlf: loaded.decoded.hasCrlf,
              overlay: loaded.decoded.text,
              created: false,
              mutated: false,
            }
          : {
              target,
              existed: false,
              originalRaw: Buffer.alloc(0),
              originalSha: "",
              originalMode: 0o644,
              hasBom: false,
              hasCrlf: false,
              overlay: "",
              created: true,
              mutated: false,
            }
      );
      order.push(target);
    } else if (op.expectSha256) {
      const prevSt = states.get(target);
      if (prevSt.mutated || !prevSt.existed || prevSt.originalSha !== op.expectSha256) {
        throw new Error(`Operation #${i}: expectSha256 mismatch on ${target}`);
      }
    }
    const st = states.get(target);
    const filename = path.basename(target);
    if (op.action === "write") {
      if (op.content === undefined) throw new Error(`Operation #${i}: content required`);
      checkNoPastedGutter(op.content, "content");
      const next = op.content.replace(/\r\n/g, "\n");
      diffs.push(buildSimpleDiff(filename, st.overlay, next));
      st.overlay = next;
      st.mutated = true;
    } else if (op.action === "patch") {
      if (op.old === undefined || op.new === undefined) throw new Error(`Operation #${i}: old and new required`);
      const res = applyFuzzyReplace(st.overlay, op.old, op.new, Boolean(op.replaceAll), filename);
      st.overlay = res.updated;
      st.mutated = true;
      diffs.push(res.diff);
    } else if (op.action === "insert") {
      if (op.text === undefined) throw new Error(`Operation #${i}: text required`);
      const res = applyInsertText(st.overlay, op.text, op.before, op.after, op.line, filename);
      st.overlay = res.updated;
      st.mutated = true;
      diffs.push(res.diff);
    }
  }

  const validateSyntax = args.validateSyntax !== false;
  for (const key of order) {
    const st = states.get(key);
    try {
      validateFileContent(st.target, st.overlay, validateSyntax);
    } catch (err) {
      writeActivityEntry("file_batch", err.message, "block", env);
      throw new Error(`Validation failed for ${st.target}: ${err.message}`);
    }
  }

  const guardedDiffs = diffs.map((d) => applyOutputGuard(d, OUTPUT_GUARD_MAX_BYTES, "diff").text);
  if (dryRun) {
    return { dryRun: true, filesCount: order.length, diffs: guardedDiffs };
  }

  const existingPaths = order.filter((k) => !states.get(k).created);
  const createdPaths = order.filter((k) => states.get(k).created);
  const effectiveCwd = cwdCanon || process.cwd();
  const { sessionId, checkpointId } = await agentBoardPreflight(
    args,
    existingPaths,
    createdPaths,
    "edit",
    effectiveCwd,
    true,
    restCaller,
    env
  );
  const committed = [];
  const files = [];
  const sealedHashes = {};

  for (const key of order) {
    const st = states.get(key);
    const payload = encodeWithStyle(st.overlay, st.hasBom, st.hasCrlf);
    try {
      const sha256 = writeAtomicRaw(st.target, payload, st.originalMode);
      committed.push(key);
      files.push({ path: st.target, sha256, created: st.created });
      sealedHashes[st.target] = sha256;
    } catch (err) {
      let rolledBack = 0;
      const rbErrors = [];
      for (const prevKey of [...committed].reverse()) {
        const prev = states.get(prevKey);
        try {
          if (prev.existed) writeAtomicRaw(prev.target, prev.originalRaw, prev.originalMode);
          else fs.unlinkSync(prev.target);
          rolledBack += 1;
        } catch (re) {
          rbErrors.push(`${prev.target}: ${re.message}`);
        }
      }
      const rbNote = rbErrors.length
        ? `rolled back ${rolledBack}/${committed.length} file(s); rollback errors: ${rbErrors.join("; ")}`
        : `rolled back ${rolledBack}/${committed.length} file(s)`;
      throw new Error(`Batch commit failed on ${st.target} (${rbNote}): ${err.message}`);
    }
  }

  if (checkpointId) {
    await sealBackupHashes(checkpointId, sealedHashes, effectiveCwd, restCaller);
  }

  for (const f of files) {
    await agentBoardPostRecord(sessionId, "file_batch", "edit", f.path, f.sha256, effectiveCwd, restCaller, env);
  }
  return {
    dryRun: false,
    files,
    diffs: guardedDiffs,
    ...(checkpointId ? { checkpointId } : {}),
  };
}

function countBraceDelta(line) {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "{") delta += 1;
    else if (ch === "}") delta -= 1;
  }
  return delta;
}

function startsWithKeyword(trimmed, kw) {
  if (!trimmed.startsWith(kw)) return false;
  const rest = trimmed.slice(kw.length);
  return (
    rest === "" ||
    rest[0] === " " ||
    rest[0] === "\t" ||
    rest[0] === "(" ||
    rest[0] === "<" ||
    rest[0] === ":"
  );
}

const BRACE_LANG_PREFIXES = [
  "pub fn",
  "pub async fn",
  "pub struct",
  "pub enum",
  "pub trait",
  "pub mod",
  "pub type",
  "pub const",
  "pub(crate) fn",
  "pub(crate) struct",
  "pub(crate) enum",
  "pub(crate) trait",
  "pub(crate) mod",
  "fn",
  "async fn",
  "struct",
  "enum",
  "impl",
  "trait",
  "mod",
  "export default function",
  "export async function",
  "export function",
  "export class",
  "export interface",
  "export type",
  "export const",
  "export enum",
  "async function",
  "function",
  "class",
  "interface",
  "func",
  "module",
  "macromodule",
  "package",
];

function isBraceLangSymbol(trimmed) {
  if (
    !trimmed ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("#")
  ) {
    return false;
  }
  for (const p of BRACE_LANG_PREFIXES) {
    if (startsWithKeyword(trimmed, p)) {
      if (p === "export const" || p === "pub const") {
        return trimmed.includes("=>") || trimmed.includes("function") || trimmed.includes("class ");
      }
      return true;
    }
  }
  if (
    (trimmed.startsWith("const ") || trimmed.startsWith("let ")) &&
    (trimmed.includes("=>") || trimmed.includes("= function") || trimmed.includes("= async"))
  ) {
    return true;
  }
  if ((trimmed.startsWith("type ") || trimmed.startsWith("export type ")) && trimmed.includes("=")) {
    return true;
  }
  return false;
}

function isRustCharLiteralAt(line, idx) {
  if (idx + 2 >= line.length) return false;
  if (line[idx + 1] === "\\") {
    const closeIdx = line.indexOf("'", idx + 2);
    return closeIdx !== -1 && closeIdx <= idx + 12;
  }
  return line[idx + 2] === "'";
}

function scanBraceLine(line, isRust = false) {
  let delta = 0;
  let sawOpen = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") {
      if (!isRust || isRustCharLiteralAt(line, i)) {
        inSingle = true;
      }
    } else if (ch === "{") {
      delta += 1;
      sawOpen = true;
    } else if (ch === "}") {
      delta -= 1;
    }
  }
  return { delta, sawOpen };
}

function findBraceSpanEnd(lines, startIdx, isRust = false) {
  let depth = 0;
  let sawOpen = false;
  const maxScan = Math.min(startIdx + 1500, lines.length);
  for (let idx = startIdx; idx < maxScan; idx += 1) {
    const { delta, sawOpen: lineSawOpen } = scanBraceLine(lines[idx], isRust);
    if (!sawOpen && lineSawOpen) sawOpen = true;
    depth += delta;
    if (sawOpen && depth <= 0) return idx + 1;
    if (idx === startIdx + 2 && !sawOpen) return null;
  }
  return null;
}

function cleanSig(line) {
  return clampLineChars(line.trim().replace(/\{+$/, "").trim(), 120);
}

function extractOutlineItems(lines, ext) {
  const items = [];
  if (ext === "md" || ext === "markdown") {
    let inFence = false;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const t = lines[idx].trim();
      if (t.startsWith("```") || t.startsWith("~~~")) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && t.startsWith("#")) {
        items.push(`L${idx + 1}: ${clampLineChars(t, 120)}`);
      }
    }
    return items;
  }
  if (ext === "json") {
    let depth = 0;
    let inStr = false;
    let topKeyStart = null;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const lineTrim = line.trim();
      if (depth === 1 && !inStr && lineTrim.startsWith('"')) {
        const colonPos = lineTrim.indexOf('":');
        if (colonPos !== -1 && !topKeyStart) {
          topKeyStart = [idx + 1, lineTrim.slice(0, colonPos + 1)];
        }
      }
      let openedThisLine = false;
      for (let i = 0; i < line.length; i += 1) {
        const c = line[i];
        if (inStr) {
          if (c === "\\") {
            i += 1;
            continue;
          }
          if (c === '"') inStr = false;
        } else if (c === '"') {
          inStr = true;
        } else if (c === "{" || c === "[") {
          depth += 1;
          openedThisLine = true;
        } else if (c === "}" || c === "]") {
          depth -= 1;
          if (depth === 1 && topKeyStart) {
            const [startLn, keyName] = topKeyStart;
            topKeyStart = null;
            items.push(idx + 1 > startLn ? `L${startLn}-L${idx + 1}: ${keyName}` : `L${startLn}: ${keyName}`);
          }
        }
      }
      if (depth === 1 && topKeyStart && !openedThisLine && !lineTrim.endsWith(":")) {
        const [startLn, keyName] = topKeyStart;
        topKeyStart = null;
        items.push(`L${startLn}: ${keyName}`);
      }
    }
    return items;
  }
  if (ext === "py") {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const trimmed = line.trimStart();
      if (startsWithKeyword(trimmed, "def") || startsWithKeyword(trimmed, "async def") || startsWithKeyword(trimmed, "class")) {
        const symIndent = line.length - trimmed.length;
        let endLn = idx + 1;
        for (let j = idx + 1; j < lines.length; j += 1) {
          const nxt = lines[j];
          const nxtTrim = nxt.trim();
          if (!nxtTrim || nxtTrim.startsWith("#")) continue;
          const nxtIndent = nxt.length - nxt.trimStart().length;
          if (nxtIndent <= symIndent) break;
          endLn = j + 1;
        }
        const sig = cleanSig(trimmed.replace(/:+$/, ""));
        items.push(endLn > idx + 1 ? `L${idx + 1}-L${endLn}: ${sig}` : `L${idx + 1}: ${sig}`);
      }
    }
    return items;
  }
  if (ext === "v" || ext === "sv") {
    const kwPairs = [
      ["module", "endmodule"],
      ["macromodule", "endmodule"],
      ["interface", "endinterface"],
      ["package", "endpackage"],
      ["function", "endfunction"],
      ["task", "endtask"],
    ];
    for (let idx = 0; idx < lines.length; idx += 1) {
      const trimmed = lines[idx].trim();
      const pair = kwPairs.find(([kw]) => startsWithKeyword(trimmed, kw));
      if (pair) {
        let endLn = null;
        for (let j = idx + 1; j < lines.length; j += 1) {
          if (startsWithKeyword(lines[j].trim(), pair[1])) {
            endLn = j + 1;
            break;
          }
        }
        const sig = cleanSig(trimmed);
        items.push(endLn ? `L${idx + 1}-L${endLn}: ${sig}` : `L${idx + 1}: ${sig}`);
      }
    }
    return items;
  }
  const isRust = ext === "rs";
  let inBlockComment = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx].trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
      inBlockComment = true;
      continue;
    }
    if (isBraceLangSymbol(trimmed)) {
      const sig = cleanSig(trimmed);
      const endLn = findBraceSpanEnd(lines, idx, isRust);
      items.push(endLn ? `L${idx + 1}-L${endLn}: ${sig}` : `L${idx + 1}: ${sig}`);
    }
  }
  return items;
}

function execFsOutline(args, env) {
  let target;
  try {
    ({ target } = validateTargetPath(args.path, args.cwd, false, env));
  } catch (err) {
    writeActivityEntry("fs_outline", err.message, "block", env);
    throw err;
  }
  const { raw } = readRegularBytes(target);
  const sha256 = sha256Hex(raw);
  const decoded = decodeTextBytes(raw, target);
  const lines = decoded.text.split("\n");
  if (decoded.text.endsWith("\n") && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;
  const ext = path.extname(target).toLowerCase().replace(/^\./, "");
  const allItems = extractOutlineItems(lines, ext);
  let truncated = allItems.length > 80;
  const capped = allItems.slice(0, 80);
  const guarded = applyOutputGuard(capped.join("\n"), OUTPUT_GUARD_MAX_BYTES, "fs_outline");
  if (guarded.spilled) truncated = true;
  return {
    path: target,
    sha256,
    totalLines,
    outline: guarded.text,
    truncated,
    ...(guarded.logPath ? { logPath: guarded.logPath } : {}),
  };
}

function findEnclosingSymbol(lines, line1Based, isRust = false) {
  if (!line1Based || !lines.length) return null;
  const idx = Math.min(line1Based - 1, lines.length - 1);
  const start = Math.max(0, idx - 120);
  const targetIndent = lines[idx].length - lines[idx].trimStart().length;
  let balance = 0;
  for (let j = idx; j >= start; j -= 1) {
    const trimmed = lines[j].trim();
    const { delta } = scanBraceLine(lines[j], isRust);
    if (j < idx) balance -= delta;
    if (isBraceLangSymbol(trimmed)) {
      if (j === idx || balance < 0) {
        return clampLineChars(trimmed.replace(/\{+$/, "").trim(), 60);
      }
    } else if (
      startsWithKeyword(trimmed, "def") ||
      startsWithKeyword(trimmed, "async def") ||
      startsWithKeyword(trimmed, "class")
    ) {
      const symIndent = lines[j].length - lines[j].trimStart().length;
      if (j === idx || targetIndent > symIndent) {
        return clampLineChars(trimmed.replace(/\{+$/, "").trim(), 60);
      }
    }
    if (j === idx && delta !== 0) {
      balance -= delta;
    }
  }
  return null;
}

function fallbackPlainSearch(root, pattern, maxMatches) {
  const skipDirs = new Set(["node_modules", ".git", "target", ".next", "dist", "build", "__pycache__", ".venv"]);
  const results = [];
  const stack = [root];
  while (stack.length > 0 && results.length < maxMatches) {
    const cur = stack.pop();
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      const name = path.basename(cur);
      if (skipDirs.has(name)) continue;
      let children;
      try {
        children = fs.readdirSync(cur).sort().map((c) => path.join(cur, c));
      } catch {
        continue;
      }
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push(children[i]);
      }
      continue;
    }
    if (!st.isFile() || st.size > 1_048_576) continue;
    const name = path.basename(cur);
    if (
      name === ".vault-key" ||
      name === "package-lock.json" ||
      name.endsWith(".lock") ||
      cur.toLowerCase().includes(".vault-key")
    ) {
      continue;
    }
    let raw;
    try {
      raw = fs.readFileSync(cur);
    } catch {
      continue;
    }
    if (isLikelyBinary(raw)) continue;
    let text;
    try {
      text = decodeTextBytes(raw, cur).text;
    } catch {
      continue;
    }
    const fLines = text.split("\n");
    for (let idx = 0; idx < fLines.length; idx += 1) {
      if (fLines[idx].includes(pattern)) {
        results.push([cur, idx + 1, fLines[idx]]);
        if (results.length >= maxMatches) break;
      }
    }
  }
  return results;
}

function execFsSearch(args, env) {
  const pattern = String(args.pattern || "").trim();
  if (!pattern) throw new Error("pattern is required");
  const rawPath = args.path !== undefined ? args.path : ".";
  const maxMatches = Math.min(100, Math.max(1, Number.isInteger(args.max) ? args.max : 30));
  let target;
  let cwdCanon;
  try {
    ({ target, cwdCanon } = validateDirOrFilePath(rawPath, args.cwd, env));
  } catch (err) {
    writeActivityEntry("fs_search", err.message, "block", env);
    throw err;
  }

  const res = spawnSync(
    "rg",
    [
      "--json",
      "--max-count",
      String(maxMatches),
      "-g",
      "!node_modules",
      "-g",
      "!.git",
      "-g",
      "!*.lock",
      "-g",
      "!package-lock.json",
      "-g",
      "!target",
      "-g",
      "!.next",
      "--",
      pattern,
      target,
    ],
    {
      cwd: cwdCanon,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    }
  );

  let rawHits = [];
  let hitTruncated = false;

  if (res.error && res.error.code !== "ENOBUFS") {
    if (res.error.code === "ENOENT") {
      rawHits = fallbackPlainSearch(target, pattern, maxMatches + 1);
      if (rawHits.length > maxMatches) {
        rawHits.length = maxMatches;
        hitTruncated = true;
      }
    } else if (res.error.code === "ETIMEDOUT") {
      throw new Error("fs_search timed out after 5s");
    } else {
      throw new Error(res.error.message || "rg search failed");
    }
  } else if (!res.error && res.status === null) {
    const errMsg = String(res.stderr || "").trim();
    throw new Error(errMsg || "rg search terminated by signal");
  } else if (!res.error && res.status > 1) {
    const errMsg = String(res.stderr || "").trim();
    throw new Error(errMsg || "rg search failed");
  } else {
    if (res.error?.code === "ENOBUFS") hitTruncated = true;
    for (const line of String(res.stdout || "").split("\n")) {
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type !== "match" || !parsed.data) continue;
      const fpath = String(parsed.data.path?.text || "");
      if (!fpath || fpath.toLowerCase().includes(".vault-key")) continue;
      const ln = Math.max(1, Number(parsed.data.line_number) || 1);
      const txt = String(parsed.data.lines?.text || "").replace(/[\r\n]+$/, "");
      if (rawHits.length >= maxMatches) {
        hitTruncated = true;
        break;
      }
      rawHits.push([fpath, ln, txt]);
    }
  }

  const fileCache = new Map();
  const matches = [];
  const formattedLines = [];

  for (const [fpath, ln, txt] of rawHits) {
    const fullPath = path.isAbsolute(fpath) ? fpath : path.join(cwdCanon, fpath);
    if (!fileCache.has(fpath) && fileCache.size < 30) {
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isFile() && st.size <= 512 * 1024) {
          const content = fs.readFileSync(fullPath, "utf8");
          fileCache.set(fpath, content.split("\n"));
        }
      } catch {
      }
    }
    const isRust = path.extname(fullPath).toLowerCase() === ".rs";
    const enclosing = fileCache.has(fpath) ? findEnclosingSymbol(fileCache.get(fpath), ln, isRust) : null;
    const cleanTxt = clampLineChars(txt.trim(), 240);
    formattedLines.push(enclosing ? `${fpath}:${ln} [${enclosing}]: ${cleanTxt}` : `${fpath}:${ln}: ${cleanTxt}`);
    matches.push({
      path: fpath,
      line: ln,
      text: cleanTxt,
      ...(enclosing ? { enclosing } : {}),
    });
  }

  const guarded = applyOutputGuard(formattedLines.join("\n"), OUTPUT_GUARD_MAX_BYTES, "fs_search");
  return {
    matches,
    count: matches.length,
    truncated: hitTruncated || guarded.spilled,
    text: guarded.text,
    ...(guarded.logPath ? { logPath: guarded.logPath } : {}),
  };
}

function shlexSplit(input) {
  const tokens = [];
  let current = "";
  let inToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    if (/\s/.test(c)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
    } else if (c === "'") {
      inToken = true;
      i += 1;
      while (i < input.length && input[i] !== "'") {
        current += input[i];
        i += 1;
      }
      if (i >= input.length) return null;
    } else if (c === '"') {
      inToken = true;
      i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\") {
          const nxt = input[i + 1];
          if (nxt === undefined) return null;
          if (nxt === '"' || nxt === "\\" || nxt === "$" || nxt === "`" || nxt === "\n") {
            if (nxt !== "\n") current += nxt;
            i += 2;
            continue;
          }
          current += "\\";
          i += 1;
          continue;
        }
        current += input[i];
        i += 1;
      }
      if (i >= input.length) return null;
    } else if (c === "\\") {
      inToken = true;
      const nxt = input[i + 1];
      if (nxt === undefined) return null;
      if (nxt !== "\n") current += nxt;
      i += 1;
    } else {
      inToken = true;
      current += c;
    }
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function normalizeCmdForHardline(command) {
  let s1 = "";
  for (const ch of command) {
    const code = ch.codePointAt(0);
    if (code >= 0xff01 && code <= 0xff5e) {
      s1 += String.fromCodePoint(code - 0xfee0);
    } else if (code === 0x3000) {
      s1 += " ";
    } else {
      s1 += ch;
    }
  }
  const s2 = s1.replace(/\0/g, "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  return s2
    .replace(/\\\r\n/g, "")
    .replace(/\\\n/g, "")
    .replace(/\$IFS|\$\{IFS\}/g, " ")
    .replace(/''|""/g, "");
}

function checkGitSegment(seg) {
  if (!seg.length) return null;
  let idx = seg[0] === "sudo" ? 1 : 0;
  if (idx >= seg.length) return null;
  const bin = path.basename(seg[idx]);
  if (bin !== "git") return null;
  const rest = seg.slice(idx + 1);
  if (rest[0] === "reset" && rest.includes("--hard")) return "git reset --hard";
  if (rest[0] === "push" && (rest.includes("--force") || rest.includes("-f"))) return "git push --force";
  return null;
}

function checkGitHardline(s) {
  const tokens = shlexSplit(s) || s.trim().split(/\s+/).filter(Boolean);
  let seg = [];
  for (const tok of tokens) {
    if (tok === "&&" || tok === "||" || tok === ";" || tok === "|") {
      const hit = checkGitSegment(seg);
      if (hit) return hit;
      seg = [];
    } else {
      seg.push(tok);
    }
  }
  return checkGitSegment(seg);
}

function checkHardlineCandidateMcp(s) {
  const lower = s.toLowerCase();
  if (lower.includes(".vault-key")) return "vault-key access";
  if (/(?:^|[^A-Za-z0-9_])rm\s+-[a-z]*r[a-z]*f\s+\/(?:\*|\s|;|&|\||$)|(?:^|[^A-Za-z0-9_])rm\s+-[a-z]*f[a-z]*r\s+\/(?:\*|\s|;|&|\||$)/i.test(lower)) {
    return "rm -rf root/wildcard";
  }
  if (/>\s*\/dev\/(?:sd|nvme|hd|mmcblk|vd|xvd)/i.test(lower)) return "raw device redirect";
  if (/(?:^|[^A-Za-z0-9_])dd\s+[^\n]*(?:^|[^A-Za-z0-9_])of=\/dev\/(?:sd|nvme|hd|mmcblk|vd|xvd)/i.test(lower)) {
    return "raw disk wipe via dd";
  }
  if (/(?:^|[;&|\n\s])mkfs(?:\.[a-z0-9]+)?(?=$|[^A-Za-z0-9_])/i.test(lower)) return "filesystem format";
  if (/(?:^|[;&|\n\s])kill\s+-1(?=$|[^A-Za-z0-9_])/i.test(lower)) return "kill all processes";
  if (/(?:^|[;&|\n\s])(?:shutdown|reboot|halt|poweroff)(?=$|[^A-Za-z0-9_.-])/i.test(lower)) {
    return "host power control";
  }
  if (s.replace(/\s+/g, "").includes(":(){:|:&};:")) return "fork bomb";
  return checkGitHardline(s);
}

function detectHardlineCommandForMcp(command) {
  if (!command) return null;
  if ([...command].length > 128_000) return "command exceeds hardline parser budget (128000 chars)";
  const direct = checkHardlineCandidateMcp(command);
  if (direct) return direct;
  return checkHardlineCandidateMcp(normalizeCmdForHardline(command));
}

async function agentBoardPreflightCmd(sessionId, command, cwdCanon, challengeId, approvalToken, restCaller) {
  if (!sessionId || !restCaller) return;
  const body = {
    action: "conflict.check",
    sessionId,
    paths: [],
    command,
    cwd: cwdCanon,
    projectRoot: cwdCanon,
  };
  if (challengeId && approvalToken) {
    body.challengeId = challengeId;
    body.approvalToken = approvalToken;
  }
  let res;
  try {
    res = await restCaller("POST", "/api/native-agents", body);
  } catch (err) {
    if (err && typeof err.status === "number" && err.status >= 400) {
      throw new Error(`[BLOCK] Agent Board preflight failed (HTTP ${err.status}): ${err.message}`);
    }
    return;
  }
  if (!res || typeof res !== "object") return;
  if (res.taintBlocked) {
    throw new Error(`[BLOCK] Agent Board taint guard blocked: ${res.taintBlockReason || "tainted session"}`);
  }
  if (Array.isArray(res.shellGuard)) {
    for (const item of res.shellGuard) {
      if (item?.verdict === "block") {
        throw new Error(`[BLOCK] ${item.reason || "shellGuard blocked command"}`);
      }
    }
  }
  const policy = String(res.policy || res.conflict_policy || "warn").toLowerCase();
  if (Array.isArray(res.conflicts) && res.conflicts.length > 0 && policy === "block" && !res.overridden) {
    throw new Error("[BLOCK] Agent Board conflict policy blocked command");
  }
}

function loopStatePath(sessionId, env = process.env) {
  const base = String(env.LOOP_GUARD_STATE_DIR || "").trim() || os.tmpdir();
  const sid = sha256Hex(Buffer.from(sessionId, "utf8")).slice(0, 16);
  return path.join(base, `ag_loop_guard_${sid}.json`);
}

function extractErrorSignature(text) {
  const picked = [];
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || /^[-=]+$/.test(trimmed)) continue;
    picked.push(trimmed);
    if (picked.length === 2) break;
  }
  if (!picked.length) return null;
  const sample = picked.join(" ").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!sample) return null;
  const sigId = sha256Hex(Buffer.from(sample, "utf8")).slice(0, 16);
  return { sigId, sample };
}

function writeLoopState(targetPath, obj) {
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(tmp, flags, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(obj));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, targetPath);
    if (process.platform !== "win32") fs.chmodSync(targetPath, 0o600);
  } catch {
  }
}

function recordErrorStrike(sessionId, errorText, env = process.env) {
  if (!sessionId) return { count: 0, warning: "" };
  const sig = extractErrorSignature(errorText);
  if (!sig) return { count: 0, warning: "" };
  const target = loopStatePath(sessionId, env);
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    parsed = {};
  }
  const window = Array.isArray(parsed.window) ? parsed.window : [];
  const editStreaks = parsed.edit_streaks && typeof parsed.edit_streaks === "object" && !Array.isArray(parsed.edit_streaks) ? parsed.edit_streaks : {};
  const strikes = parsed.error_strikes && typeof parsed.error_strikes === "object" && !Array.isArray(parsed.error_strikes) ? { ...parsed.error_strikes } : {};
  const prevCount = Number(strikes[sig.sigId]?.count) || 0;
  const newCount = prevCount + 1;
  const nowSecs = Math.floor(Date.now() / 1000);
  strikes[sig.sigId] = { count: newCount, sample: sig.sample, last_ts: nowSecs };
  const entries = Object.entries(strikes)
    .sort((a, b) => {
      const tsDiff = (Number(b[1]?.last_ts) || 0) - (Number(a[1]?.last_ts) || 0);
      if (tsDiff !== 0) return tsDiff;
      const curDiff = (b[0] === sig.sigId ? 1 : 0) - (a[0] === sig.sigId ? 1 : 0);
      if (curDiff !== 0) return curDiff;
      return a[0].localeCompare(b[0]);
    })
    .slice(0, 20);
  writeLoopState(target, {
    window,
    edit_streaks: editStreaks,
    error_strikes: Object.fromEntries(entries),
    updated_at: nowSecs,
  });
  let warning = "";
  if (newCount >= 3) {
    warning = "Repeated error signature (3x+): consider calling fs_undo to revert to a clean checkpoint and change strategy.";
  } else if (newCount === 2) {
    warning = "Repeated error signature (2x): read definitions and callers instead of guessing.";
  }
  return { count: newCount, warning };
}

function clearErrorStrikes(sessionId, env = process.env) {
  if (!sessionId) return;
  const target = loopStatePath(sessionId, env);
  if (!fs.existsSync(target)) return;
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    return;
  }
  writeLoopState(target, {
    window: Array.isArray(parsed.window) ? parsed.window : [],
    edit_streaks: parsed.edit_streaks && typeof parsed.edit_streaks === "object" && !Array.isArray(parsed.edit_streaks) ? parsed.edit_streaks : {},
    error_strikes: {},
    updated_at: Math.floor(Date.now() / 1000),
  });
}

function isFailureSignalLine(line) {
  const low = line.toLowerCase();
  return (
    low.includes("error") ||
    low.includes("failed") ||
    low.includes("fail ") ||
    low.startsWith("fail") ||
    low.includes("panic") ||
    low.includes("traceback") ||
    low.includes("exception") ||
    low.includes("assert") ||
    low.includes("fatal") ||
    low.includes("errno") ||
    low.includes("-->") ||
    low.trimStart().startsWith("at ")
  );
}

function extractFailureLines(text, maxLines) {
  const all = text.split("\n");
  if (!all.length) return "";
  const picked = [];
  const seen = new Set();
  for (let idx = 0; idx < all.length && picked.length < maxLines; idx += 1) {
    if (isFailureSignalLine(all[idx])) {
      for (let k = idx; k <= Math.min(idx + 2, all.length - 1) && picked.length < maxLines; k += 1) {
        if (all[k].trim() && !seen.has(k)) {
          seen.add(k);
          picked.push(all[k]);
        }
      }
    }
  }
  if (!picked.length) {
    const nonEmpty = all.filter((l) => l.trim());
    return nonEmpty.slice(-maxLines).join("\n");
  }
  return picked.join("\n");
}

function summarizeSuccessLines(text, mode, durationMs) {
  const nonEmpty = text.split("\n").filter((l) => l.trim());
  if (!nonEmpty.length) return `${mode} passed (${durationMs} ms)`;
  let chosen = nonEmpty
    .filter((l) => {
      const low = l.toLowerCase();
      return (
        low.includes("test result:") ||
        low.includes("passed") ||
        low.includes("finished") ||
        low.includes("succeeded") ||
        low.includes("compiled")
      );
    })
    .slice(0, 3);
  if (!chosen.length) chosen = nonEmpty.slice(-3);
  return `${chosen.join("\n")} (${durationMs} ms)`;
}

function runShellBounded(command, cwdCanon, timeoutSec, env) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn("sh", ["-c", command], {
      cwd: cwdCanon,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...env,
        CI: "true",
        GIT_PAGER: "cat",
        PAGER: "cat",
        NO_COLOR: "1",
        TERM: "dumb",
        DEBIAN_FRONTEND: "noninteractive",
        GIT_TERMINAL_PROMPT: "0",
        NPM_CONFIG_YES: "true",
      },
    });
    const maxCap = 2 * 1024 * 1024;
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let settled = false;

    child.stdout.on("data", (d) => {
      if (outLen < maxCap) {
        const take = d.subarray(0, maxCap - outLen);
        outChunks.push(take);
        outLen += take.length;
      }
    });
    child.stderr.on("data", (d) => {
      if (errLen < maxCap) {
        const take = d.subarray(0, maxCap - errLen);
        errChunks.push(take);
        errLen += take.length;
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
        }
      }
    }, timeoutSec * 1000);

    child.on("error", (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new Error(`Failed spawning shell: ${err.message}`));
      }
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        exitCode: timedOut ? 124 : code === null ? 1 : code,
        timedOut,
        durationMs: Date.now() - started,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

async function execCmdRun(args, restCaller, env) {
  const command = String(args.command || "").trim();
  if (!command) throw new Error("command is required");
  const mode = args.mode || "raw";
  if (!["raw", "test", "build"].includes(mode)) throw new Error("mode must be raw, test, or build");
  const timeoutSec = Math.min(300, Math.max(1, Number.isInteger(args.timeoutSec) ? args.timeoutSec : 60));

  const hardlineReason = detectHardlineCommandForMcp(command);
  if (hardlineReason) {
    const msg = `[BLOCK] Hardline destructive command rejected: ${hardlineReason}`;
    writeActivityEntry("cmd_run", msg, "block", env);
    throw new Error(msg);
  }

  let cwdCanon;
  try {
    cwdCanon = validateCwdOnly(args.cwd, env);
  } catch (err) {
    writeActivityEntry("cmd_run", err.message, "block", env);
    throw err;
  }

  const sessionId = String(args.sessionId || env.NINEROUTER_SESSION_ID || "").trim();
  if (sessionId) {
    try {
      await agentBoardPreflightCmd(sessionId, command, cwdCanon, args.challengeId, args.approvalToken, restCaller);
    } catch (err) {
      writeActivityEntry("cmd_run", err.message, "block", env);
      throw err;
    }
  }

  const outcome = await runShellBounded(command, cwdCanon, timeoutSec, env);
  let combined = "";
  if (outcome.stdout && outcome.stderr) {
    combined = `${outcome.stdout.replace(/\n+$/, "")}\n[stderr]\n${outcome.stderr}`;
  } else {
    combined = outcome.stdout || outcome.stderr || "";
  }
  const combinedRedacted = redactSecretsPreserveLines(combined);

  let logPath = null;
  let strikeCount = 0;
  let strikeWarning = "";
  let rawText;

  if (mode === "test" || mode === "build") {
    if (outcome.exitCode === 0 && !outcome.timedOut) {
      if (sessionId) clearErrorStrikes(sessionId, env);
      rawText = summarizeSuccessLines(combinedRedacted, mode, outcome.durationMs);
    } else {
      logPath = writeSpillLog("9r-cmd", combinedRedacted);
      let snippet = extractFailureLines(combinedRedacted, 40);
      if (outcome.timedOut) {
        snippet = snippet ? `Command timed out after ${timeoutSec}s\n${snippet}` : `Command timed out after ${timeoutSec}s`;
      }
      if (sessionId) {
        const strike = recordErrorStrike(sessionId, snippet, env);
        strikeCount = strike.count;
        strikeWarning = strike.warning;
      }
      rawText = snippet;
    }
  } else if (outcome.timedOut) {
    rawText = combinedRedacted ? `Command timed out after ${timeoutSec}s\n${combinedRedacted}` : `Command timed out after ${timeoutSec}s`;
  } else {
    rawText = combinedRedacted;
  }

  const guarded = applyOutputGuard(rawText, OUTPUT_GUARD_MAX_BYTES, "cmd_run");
  if (!logPath) logPath = guarded.logPath;

  writeActivityEntry("cmd_run", command, outcome.exitCode === 0 && !outcome.timedOut ? "ok" : "err", env);
  return {
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    durationMs: outcome.durationMs,
    logPath,
    text: guarded.text,
    errorStrikeCount: strikeCount,
    errorStrikeWarning: strikeWarning,
  };
}

function collectRepoTree(root) {
  const skip = new Set(["node_modules", ".git", "target", ".next", "dist", "build", "__pycache__", ".venv"]);
  const lines = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return lines;
  }
  const top = entries
    .filter((e) => !skip.has(e.name))
    .map((e) => ({ name: e.name, isDir: e.isDirectory(), fullPath: path.join(root, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const item of top) {
    if (lines.length >= 36) break;
    if (item.isDir) {
      lines.push(`  ${item.name}/`);
      try {
        const subs = fs
          .readdirSync(item.fullPath, { withFileTypes: true })
          .filter((e) => !skip.has(e.name))
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, 6);
        for (const sub of subs) {
          if (lines.length >= 36) break;
          lines.push(`    ${sub.name}${sub.isDirectory() ? "/" : ""}`);
        }
      } catch {
      }
    } else {
      lines.push(`  ${item.name}`);
    }
  }
  return lines;
}

function execRepoPulse(args, env) {
  let cwdCanon;
  try {
    cwdCanon = validateCwdOnly(args.cwd, env);
  } catch (err) {
    writeActivityEntry("repo_pulse", err.message, "block", env);
    throw err;
  }

  let branch = "";
  let dirtyCount = 0;
  const statusLines = [];
  const gs = spawnSync("git", ["-C", cwdCanon, "status", "--short", "--branch"], {
    encoding: "utf8",
    timeout: 500,
    maxBuffer: 65536,
  });
  if (!gs.error && gs.status === 0) {
    const rawLines = String(gs.stdout || "").split("\n");
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i];
      if (i === 0 && line.startsWith("## ")) {
        branch = line.slice(3).split("...")[0].trim();
      } else if (line.trim()) {
        dirtyCount += 1;
        if (statusLines.length < 8) statusLines.push(`  ${line}`);
      }
    }
  }

  const commits = [];
  const gl = spawnSync("git", ["-C", cwdCanon, "log", "-n", "3", "--oneline"], {
    encoding: "utf8",
    timeout: 500,
    maxBuffer: 32768,
  });
  if (!gl.error && gl.status === 0) {
    for (const line of String(gl.stdout || "").split("\n")) {
      if (line.trim()) commits.push(`  ${clampLineChars(line, 100)}`);
    }
  }

  const commands = [];
  const pkgPath = path.join(cwdCanon, "package.json");
  try {
    if (fs.statSync(pkgPath).isFile()) {
      const raw = fs.readFileSync(pkgPath, "utf8");
      const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      if (parsed?.scripts && typeof parsed.scripts === "object") {
        const names = Object.keys(parsed.scripts).slice(0, 12);
        if (names.length) commands.push(`npm scripts: ${names.join(", ")}`);
      }
    }
  } catch {
  }
  const mkPath = path.join(cwdCanon, "Makefile");
  try {
    if (fs.statSync(mkPath).isFile()) {
      const raw = fs.readFileSync(mkPath, "utf8");
      const targets = [];
      for (const line of raw.split("\n")) {
        if (!line || /^[.#\t ]/.test(line)) continue;
        const colon = line.indexOf(":");
        if (colon !== -1 && !line.slice(0, colon).includes("=") && !line.slice(colon + 1).startsWith("=")) {
          const tn = line.slice(0, colon).trim();
          if (tn && /^[A-Za-z0-9_.-]+$/.test(tn)) {
            targets.push(tn);
            if (targets.length >= 12) break;
          }
        }
      }
      if (targets.length) commands.push(`make: ${targets.join(", ")}`);
    }
  } catch {
  }
  if (fs.existsSync(path.join(cwdCanon, "Cargo.toml"))) commands.push("cargo: check, test, build");
  if (fs.existsSync(path.join(cwdCanon, "pyproject.toml"))) commands.push("python: pytest, python3");

  const tree = collectRepoTree(cwdCanon);
  const summary = [
    `cwd: ${cwdCanon}`,
    `git: branch=${branch || "(none)"} dirty=${dirtyCount}`,
  ];
  if (statusLines.length) summary.push("changes:", ...statusLines);
  if (commits.length) summary.push("commits:", ...commits);
  if (commands.length) summary.push(`commands: ${commands.join(" | ")}`);
  if (tree.length) summary.push("tree:", ...tree);

  const guarded = applyOutputGuard(summary.join("\n"), OUTPUT_GUARD_MAX_BYTES, "repo_pulse");
  return {
    cwd: cwdCanon,
    branch,
    dirtyCount,
    text: guarded.text,
  };
}

async function execFsUndo(args, restCaller, env) {
  const checkpointId = String(args.checkpointId || "").trim() || "last";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(checkpointId)) {
    throw new Error("Invalid checkpointId");
  }
  let cwdCanon = null;
  if (String(args.cwd || "").trim()) {
    try {
      cwdCanon = validateCwdOnly(args.cwd, env);
    } catch (err) {
      writeActivityEntry("fs_undo", err.message, "block", env);
      throw err;
    }
  }
  let onlyPathsResolved = null;
  if (Array.isArray(args.onlyPaths)) {
    onlyPathsResolved = [];
    for (const rp of args.onlyPaths) {
      try {
        const { target } = validateSandboxPath(rp, args.cwd, false, false, env);
        onlyPathsResolved.push(target);
      } catch (err) {
        writeActivityEntry("fs_undo", err.message, "block", env);
        throw err;
      }
    }
  }
  const sessionId = String(args.sessionId || env.NINEROUTER_SESSION_ID || "").trim();
  const body = {
    action: "shadow.restore",
    id: checkpointId,
    ...(sessionId ? { sessionId } : {}),
    ...(onlyPathsResolved && onlyPathsResolved.length > 0 ? { onlyPaths: onlyPathsResolved } : {}),
    ...(args.dryRun !== undefined ? { dryRun: Boolean(args.dryRun) } : {}),
    ...(args.force !== undefined ? { force: Boolean(args.force) } : {}),
    ...(cwdCanon ? { cwd: cwdCanon, projectRoot: cwdCanon } : {}),
  };
  return restCaller("POST", "/api/native-agents", body);
}

async function executeTool(name, args, restCaller, env = process.env) {
  switch (name) {
    case "board_status": {
      const qs = args.projectRoot ? `?projectRoot=${encodeURIComponent(args.projectRoot)}` : "";
      return restCaller("GET", `/api/native-agents${qs}`, null);
    }
    case "claim_files":
      return restCaller("POST", "/api/native-agents", {
        action: "claim.add",
        ...args,
      });
    case "release_files":
      return restCaller("POST", "/api/native-agents", {
        action: "claim.release",
        ...args,
      });
    case "check_conflicts":
      return restCaller("POST", "/api/native-agents", {
        action: "conflict.check",
        ...args,
      });
    case "who_edits":
      return restCaller("POST", "/api/native-agents", {
        action: "conflict.check",
        ...args,
      });
    case "room_inbox":
      return restCaller("POST", "/api/native-agents", {
        action: "room.read",
        ...args,
      });
    case "room_post":
      return restCaller("POST", "/api/native-agents", {
        action: "room.post",
        from: args.sessionId,
        ...args,
      });
    case "room_vote":
      return restCaller("POST", "/api/native-agents", {
        action: "room.vote",
        from: args.sessionId,
        ...args,
      });
    case "handoff_create":
      return restCaller("POST", "/api/native-agents", {
        action: "handoff.create",
        from: args.sessionId,
        ...args,
      });
    case "handoff_accept":
      return restCaller("POST", "/api/native-agents", {
        action: "handoff.accept",
        ...args,
      });
    case "file_read":
      return execFileRead(args, env);
    case "file_write":
      return execFileWrite(args, restCaller, env);
    case "file_patch":
      return execFilePatch(args, restCaller, env);
    case "file_insert":
      return execFileInsert(args, restCaller, env);
    case "file_batch":
      return execFileBatch(args, restCaller, env);
    case "fs_outline":
      return execFsOutline(args, env);
    case "fs_search":
      return execFsSearch(args, env);
    case "cmd_run":
      return execCmdRun(args, restCaller, env);
    case "repo_pulse":
      return execRepoPulse(args, env);
    case "fs_undo":
      return execFsUndo(args, restCaller, env);
    case "pad_get": {
      const p = new URLSearchParams();
      if (args.repoRoot) p.set("repoRoot", args.repoRoot);
      if (args.prefix) p.set("prefix", args.prefix);
      if (args.limit !== undefined) p.set("limit", String(args.limit));
      const qs = p.toString();
      return restCaller("GET", `/api/native-agents/shared-pad${qs ? `?${qs}` : ""}`, null);
    }
    case "pad_set":
      return restCaller("POST", "/api/native-agents/shared-pad", {
        ...args,
        sessionId: args.sessionId || env.NINEROUTER_SESSION_ID || undefined,
      });
    case "contract_drift": {
      if (args.acknowledge) {
        return restCaller("POST", "/api/native-agents/contract-drift", {
          action: "acknowledge",
          repoRoot: args.repoRoot,
          sessionId: args.sessionId || env.NINEROUTER_SESSION_ID || "",
          limit: args.limit,
        });
      }
      const p = new URLSearchParams();
      if (args.repoRoot) p.set("repoRoot", args.repoRoot);
      if (args.sessionId) p.set("sessionId", args.sessionId);
      if (args.limit !== undefined) p.set("limit", String(args.limit));
      const qs = p.toString();
      return restCaller("GET", `/api/native-agents/contract-drift${qs ? `?${qs}` : ""}`, null);
    }
    case "git_slice": {
      if (Array.isArray(args.files) && args.files.length > 0) {
        const tMs = Number.isFinite(Number(args.timeoutMs))
          ? Math.max(5000, Math.min(65000, Number(args.timeoutMs) + 2000))
          : 30000;
        return restCaller("POST", "/api/native-agents/git-slice", args, { timeoutMs: tMs });
      }
      const p = new URLSearchParams();
      if (args.repoRoot) p.set("repoRoot", args.repoRoot);
      const qs = p.toString();
      return restCaller("GET", `/api/native-agents/git-slice${qs ? `?${qs}` : ""}`, null);
    }
    case "doc_pin":
      return restCaller("POST", "/api/knowledge/doc-pin", args);
    case "doc_search": {
      const p = new URLSearchParams();
      if (args.q) p.set("q", args.q);
      if (args.version) p.set("version", args.version);
      if (args.limit !== undefined) p.set("limit", String(args.limit));
      if (args.projectRoot) p.set("projectRoot", args.projectRoot);
      const qs = p.toString();
      return restCaller("GET", `/api/knowledge/doc-pin${qs ? `?${qs}` : ""}`, null);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export async function handleJsonRpcMessage(msg, options = {}) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return jsonRpcError(msg?.id, -32600, "Invalid Request");
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined;

  if (typeof method !== "string" || !method) {
    return isNotification ? null : jsonRpcError(id, -32600, "Invalid Request");
  }

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  const restCaller = options.restCaller || ((m, p, b, opts) => callRestApi(m, p, b, options.env || process.env, opts?.timeoutMs));

  switch (method) {
    case "initialize":
      return jsonRpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: "9router-agent-board",
          version: "2.0.0",
        },
      });

    case "ping":
      return jsonRpcResult(id, {});

    case "tools/list":
      return jsonRpcResult(id, { tools: TOOLS });

    case "tools/call": {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      if (typeof toolName !== "string" || !TOOL_MAP.has(toolName)) {
        return jsonRpcError(id, -32602, `Unknown tool: ${String(toolName)}`);
      }
      const validationError = validateToolArgs(toolName, toolArgs);
      if (validationError) {
        return jsonRpcError(id, -32602, validationError);
      }
      const callEnv = options.env || process.env;
      const spinSession = String(toolArgs?.sessionId || callEnv.NINEROUTER_SESSION_ID || "").trim() || "default";
      const hasServerTarget = Boolean(options.restCaller || callEnv.NINEROUTER_PORT || callEnv.PORT);
      try {
        const result = await executeTool(toolName, toolArgs, restCaller, callEnv);
        if (toolName === "cmd_run" && result && result.exitCode !== 0) {
          const spinWarning = await recordMcpSpinEvent(
            spinSession,
            { tool: toolName, status: "error", isError: true },
            hasServerTarget,
            restCaller,
            callEnv
          );
          if (spinWarning) result.spinWarning = spinWarning;
        } else if (["file_write", "file_patch", "file_insert", "file_batch", "cmd_run"].includes(toolName)) {
          await recordMcpSpinEvent(
            spinSession,
            { tool: toolName, status: "completed", isError: false },
            false,
            null,
            callEnv
          );
        }
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (err) {
        const spinWarning = await recordMcpSpinEvent(
          spinSession,
          { tool: toolName, status: "error", isError: true },
          hasServerTarget,
          restCaller,
          callEnv
        );
        return jsonRpcResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: err.message,
                details: err.payload || null,
                ...(spinWarning ? { spinWarning } : {}),
              }),
            },
          ],
          isError: true,
        });
      }
    }

    case "resources/list":
      return jsonRpcResult(id, { resources: RESOURCES });

    case "resources/read": {
      const uri = params?.uri;
      if (uri !== RESOURCE_URI) {
        return jsonRpcError(id, -32002, `Resource not found: ${String(uri)}`);
      }
      try {
        const data = await restCaller("GET", "/api/native-agents", null);
        return jsonRpcResult(id, {
          contents: [
            {
              uri: RESOURCE_URI,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            },
          ],
        });
      } catch (err) {
        return jsonRpcError(id, -32603, err.message);
      }
    }

    default:
      return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

export function startStdioServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        output.write(`${JSON.stringify(jsonRpcError(null, -32700, "Parse error"))}\n`);
        return;
      }
      const response = await handleJsonRpcMessage(parsed, options);
      if (response !== null) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    });
  });

  return rl;
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isDirectRun) {
  startStdioServer();
}
