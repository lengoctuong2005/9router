#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const PROTOCOL_VERSION = "2024-11-05";
const RESOURCE_URI = "9router://board/active";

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

export async function callRestApi(method, pathWithQuery, body = null, env = process.env) {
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
  const adminToken = String(env.NINEROUTER_ADMIN_TOKEN || "").trim();
  if (adminToken) {
    headers["X-Admin-Token"] = adminToken;
  }

  const res = await fetch(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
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

async function executeTool(name, args, restCaller) {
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

  const restCaller = options.restCaller || ((m, p, b) => callRestApi(m, p, b, options.env || process.env));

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
      try {
        const result = await executeTool(toolName, toolArgs, restCaller);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (err) {
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ error: err.message, details: err.payload || null }) }],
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
