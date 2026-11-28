import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const DENIED_ACTIONS = ["read_file", "write_file", "command", "read_url", "execute_url", "mcp"];
const ENV_NAMES = ["HOME", "PATH", "USER", "LOGNAME", "LANG", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 120000;

function failure(status, message) {
  return { response: Response.json({ error: { message, type: "agy_cli_error" } }, { status }), url: "agy://acp/stdio", headers: {}, transformedBody: {} };
}

export class AgyCliExecutor {
  constructor() {
    this.active = 0;
    this.noAuth = true;
  }

  needsRefresh() {
    return false;
  }

  async execute({ model, body, stream, signal }) {
    if (process.env.AGY_CLI_ENABLED !== "1") return failure(503, "AGY CLI is disabled. Set AGY_CLI_ENABLED=1 on a trusted local server to enable host-account access.");
    const parsedLimit = Number.parseInt(process.env.AGY_CLI_MAX_CONCURRENCY || "", 10);
    const maxConcurrency = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(parsedLimit, 8) : 2;
    if (this.active >= maxConcurrency) return failure(429, "AGY CLI concurrency limit reached.");
    if (!body || !Array.isArray(body.messages) || !body.messages.length || typeof model !== "string") return failure(400, "AGY CLI requires a model and nonempty messages.");
    if (body.tools?.length || body.tool_choice && body.tool_choice !== "none") return failure(422, "AGY CLI does not support client tools yet.");
    const messages = [];
    for (const message of body.messages) {
      if (!message || !["system", "developer", "user", "assistant"].includes(message.role) || message.tool_calls?.length || message.function_call) {
        return failure(422, "AGY CLI accepts text-only messages without tool history.");
      }
      const content = Array.isArray(message.content) && message.content.every((part) => part?.type === "text" && typeof part.text === "string")
        ? message.content.map((part) => part.text).join("\n") : message.content;
      if (typeof content !== "string") return failure(422, "AGY CLI accepts text-only messages without tool history.");
      messages.push({ role: message.role, content });
    }
    const prompt = JSON.stringify(messages);
    if (Buffer.byteLength(prompt) > MAX_BYTES) return failure(413, "AGY CLI input exceeds 8 MiB.");
    signal?.throwIfAborted();
    this.active++;
    let cwd;
    let child;
    let lines;
    let timer;
    let killTimer;
    let closed = false;
    let sessionId;
    let nextId = 1;
    let outputBytes = 0;
    let onText = () => {};
    const pending = new Map();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      for (const waiter of pending.values()) waiter.reject(new Error("AGY CLI stopped."));
      pending.clear();
      lines?.close();
      child?.stdin.on("error", () => {});
      child?.stdin.end();
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
        killTimer.unref();
      }
      if (!child) {
        if (cwd) void rm(cwd, { recursive: true, force: true }).catch(() => {});
        this.active--;
      }
    };
    const fail = (error) => {
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      cleanup();
    };
    const abort = () => fail(signal.reason || new DOMException("Aborted", "AbortError"));
    const send = (message) => {
      try { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); }
      catch { fail(new Error("AGY CLI input closed.")); }
    };
    const rpc = (method, params) => new Promise((resolve, reject) => {
      if (closed) return reject(new Error("AGY CLI stopped."));
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
    try {
      cwd = await mkdtemp(join(tmpdir(), "9router-agy-"));
      signal?.throwIfAborted();
      const env = Object.fromEntries(ENV_NAMES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
      child = spawn(process.env.AGY_CLI_BIN || join(homedir(), ".local", "bin", process.platform === "win32" ? "agy.exe" : "agy"), [
        "--settings", JSON.stringify({ permissions: { deny: DENIED_ACTIONS.map((action) => `${action}(*)`) } }),
        "acp", "--sandbox", "--include-default-customizations=false",
      ], { cwd, env, stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true });
      child.on("error", () => fail(new Error("AGY CLI could not start. Check AGY_CLI_BIN and the local installation.")));
      child.stdin.on("error", () => fail(new Error("AGY CLI input closed.")));
      child.once("close", () => {
        this.active--;
        if (cwd) void rm(cwd, { recursive: true, force: true }).catch(() => {});
        clearTimeout(killTimer);
        if (!closed) fail(new Error("AGY CLI exited before the response completed."));
      });
      child.stdout.on("data", (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_BYTES) fail(new Error("AGY CLI output exceeds 8 MiB."));
      });
      lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        if (closed) return;
        let message;
        try { message = JSON.parse(line); } catch { return fail(new Error("AGY CLI returned invalid JSON.")); }
        if (!message || typeof message !== "object" || Array.isArray(message)) return fail(new Error("AGY CLI returned invalid JSON-RPC."));
        if (message.method && message.id !== undefined) {
          if (message.method === "session/request_permission") send({ id: message.id, result: { outcome: { outcome: "cancelled" } } });
          else send({ id: message.id, error: { code: -32601, message: "Client capabilities are disabled." } });
        } else if (message.method === "session/update" && message.params?.sessionId === sessionId) {
          const update = message.params.update;
          if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") onText(update.content.text);
        } else if (pending.has(message.id)) {
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) waiter.reject(new Error(`AGY CLI request failed with code ${message.error.code}.`));
          else waiter.resolve(message.result);
        }
      });
      timer = setTimeout(() => fail(new Error("AGY CLI timed out.")), TIMEOUT_MS);
      signal?.addEventListener("abort", abort, { once: true });
      signal?.throwIfAborted();
      const initialized = await rpc("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "9router", version: "0.5.119" } });
      if (initialized?.protocolVersion !== 1) throw new Error("AGY CLI protocol version is unsupported.");
      const session = await rpc("session/new", { cwd, mcpServers: [] });
      sessionId = session?.sessionId;
      if (!sessionId || !session.models?.availableModels?.some((entry) => entry.modelId === model)) {
        cleanup();
        return failure(404, "The requested model is not available in the AGY CLI account.");
      }
      await rpc("session/set_model", { sessionId, modelId: model });
      // ponytail: text-only isolated ACP sessions; add a client-tool bridge before enabling agent tool workloads.
      const params = { sessionId, prompt: [{ type: "text", text: prompt }] };
      const id = `chatcmpl-${randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      if (!stream) {
        let content = "";
        onText = (text) => { content += text; };
        const result = await rpc("session/prompt", params);
        if (result?.stopReason !== "end_turn") throw new Error("AGY CLI did not complete the turn.");
        cleanup();
        return { response: Response.json({ id, object: "chat.completion", created, model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }), url: "agy://acp/stdio", headers: {}, transformedBody: { model } };
      }
      const encoder = new TextEncoder();
      const responseBody = new ReadableStream({
        start(controller) {
          const emit = (delta, finish_reason = null) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`));
          onText = (text) => emit({ content: text });
          emit({ role: "assistant" });
          rpc("session/prompt", params).then((result) => {
            if (result?.stopReason !== "end_turn") throw new Error("AGY CLI did not complete the turn.");
            emit({}, "stop");
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }).catch((error) => controller.error(error)).finally(cleanup);
        },
        cancel() { cleanup(); },
      });
      return { response: new Response(responseBody, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } }), url: "agy://acp/stdio", headers: {}, transformedBody: { model } };
    } catch (error) {
      cleanup();
      if (signal?.aborted) throw signal.reason;
      return failure(502, error.message);
    }
  }
}
