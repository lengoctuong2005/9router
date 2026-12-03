import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HOOK_SCRIPT = path.join(REPO_ROOT, "scripts/agent-board-hook.py");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts/9router-agents");

function runPython(args, { stdin = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn("python3", ["-I", ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - start });
    });
    if (stdin) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

function startStubServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        let parsed = null;
        try {
          parsed = body ? JSON.parse(body) : null;
        } catch {
          parsed = null;
        }
        requests.push({
          method: req.method,
          url: req.url,
          origin: req.headers.origin || "",
          body: parsed,
        });
        handler(req, res, parsed, requests);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

describe("agent-board-hook.py and 9router-agents", () => {
  let tmpDir;
  let stub;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-hook-test-"));
  });

  afterEach(async () => {
    if (stub) {
      await stub.close();
      stub = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("fails open with exit 0 within 1s when no server is listening", async () => {
    const res = await runPython([HOOK_SCRIPT, "pre_tool"], {
      stdin: JSON.stringify({
        session_id: "s-none",
        cwd: tmpDir,
        tool_name: "Edit",
        tool_input: { file_path: path.join(tmpDir, "a.js") },
      }),
      env: { NINEROUTER_PORT: "59997" },
    });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("");
    expect(res.elapsedMs).toBeLessThan(1000);
  });

  it("fails open with exit 0 within 1s when server hangs", async () => {
    stub = await startStubServer(() => {});
    const res = await runPython([HOOK_SCRIPT, "user_prompt"], {
      stdin: JSON.stringify({
        session_id: "s-hang",
        cwd: tmpDir,
        prompt: "hello",
      }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("");
    expect(res.elapsedMs).toBeLessThan(1000);
  });

  it("registers agent on session_start and emits active agents context", async () => {
    stub = await startStubServer((_req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "agent.register") {
        res.end(
          JSON.stringify({
            session_id: body.sessionId,
            otherAgents: [
              { session_id: "other-1", harness: "gemini", status: "active", task: "Edit sidebar" },
            ],
          })
        );
        return;
      }
      res.end("{}");
    });

    const res = await runPython([HOOK_SCRIPT, "session_start", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-start", cwd: tmpDir, model: "claude-sonnet" }),
      env: { NINEROUTER_PORT: String(stub.port), AGENT_BOARD_TASK: "Build hook" },
    });

    expect(res.code).toBe(0);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0].origin).toBe(`http://127.0.0.1:${stub.port}`);
    expect(stub.requests[0].body.action).toBe("agent.register");
    expect(stub.requests[0].body.task).toBe("Build hook");

    const out = JSON.parse(res.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(out.hookSpecificOutput.additionalContext).toContain("other-1");
  });

  it("updates empty task on user_prompt and injects unread meeting room context", async () => {
    stub = await startStubServer((_req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "agent.heartbeat") {
        res.end(JSON.stringify({ session_id: body.sessionId, task: body.task || "" }));
        return;
      }
      if (body?.action === "room.read") {
        res.end(
          JSON.stringify({
            text: '<untrusted_content source="meeting-room:r1">\nTopic: API\n[#1] [note] s2: Ready\n</untrusted_content>',
            totalUnread: 1,
          })
        );
        return;
      }
      res.end("{}");
    });

    const promptText = "Refactor the authentication middleware and add tests";
    const res = await runPython([HOOK_SCRIPT, "user_prompt", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-up", cwd: tmpDir, prompt: promptText }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });

    expect(res.code).toBe(0);
    const actions = stub.requests.map((r) => r.body.action);
    expect(actions).toEqual(["agent.heartbeat", "agent.heartbeat", "room.read"]);
    expect(stub.requests[1].body.task).toBe(promptText);

    const out = JSON.parse(res.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain("meeting-room:r1");
  });

  it("outputs Claude PreToolUse deny JSON when policy is block", async () => {
    stub = await startStubServer((_req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "conflict.check") {
        res.end(
          JSON.stringify({
            policy: "block",
            conflicts: [
              {
                path: path.join(tmpDir, "app.js"),
                otherSessionId: "s-other",
                otherHarness: "gemini",
                reason: "claimed",
              },
            ],
          })
        );
        return;
      }
      res.end("{}");
    });

    const res = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-c",
        cwd: tmpDir,
        tool_name: "Edit",
        tool_input: { file_path: path.join(tmpDir, "app.js") },
      }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });

    expect(res.code).toBe(0);
    expect(stub.requests.map((r) => r.body.action)).toEqual(["conflict.check"]);
    const out = JSON.parse(res.stdout);
    expect(out.hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("s-other"),
    });
  });

  it("outputs Gemini deny JSON on BeforeTool Bash/run_shell_command rm -rf when blocked", async () => {
    stub = await startStubServer((_req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "conflict.check") {
        res.end(
          JSON.stringify({
            policy: "block",
            conflicts: [
              {
                path: "src/index.js",
                otherSessionId: "s-claude",
                otherHarness: "claude",
                reason: "delete_on_claimed",
              },
            ],
          })
        );
        return;
      }
      res.end("{}");
    });

    const res = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "gemini"], {
      stdin: JSON.stringify({
        session_id: "s-gem",
        cwd: tmpDir,
        tool_name: "run_shell_command",
        args: { command: "rm -rf src/index.js && echo done" },
      }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });

    expect(res.code).toBe(0);
    expect(stub.requests[0].body.op).toBe("bash_rm");
    expect(stub.requests[0].body.paths).toEqual(["src/index.js"]);
    const out = JSON.parse(res.stdout);
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("s-claude");
  });

  it("warns and auto-claims editing on pre_tool when policy is warn", async () => {
    stub = await startStubServer((_req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "conflict.check") {
        res.end(
          JSON.stringify([
            {
              path: path.join(tmpDir, "warn.js"),
              otherSessionId: "s-2",
              otherHarness: "claude",
              reason: "recently_edited",
            },
          ])
        );
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const res = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-w",
        cwd: tmpDir,
        tool_name: "Write",
        tool_input: { file_path: path.join(tmpDir, "warn.js") },
      }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });

    expect(res.code).toBe(0);
    expect(stub.requests.map((r) => r.body.action)).toEqual(["conflict.check", "claim.add"]);
    expect(stub.requests[1].body.kind).toBe("editing");
    const out = JSON.parse(res.stdout);
    expect(out.systemMessage).toContain("s-2");
    expect(out.hookSpecificOutput.additionalContext).toContain("s-2");
  });

  it("still prints the conflict warning when claim.add fails with HTTP 500", async () => {
    stub = await startStubServer((_req, res, body) => {
      if (body?.action === "conflict.check") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{ path: path.join(tmpDir, "w.js"), otherSessionId: "s-9", reason: "editing" }]));
        return;
      }
      res.writeHead(500);
      res.end("boom");
    });

    const res = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-x", cwd: tmpDir, tool_name: "Write", tool_input: { file_path: path.join(tmpDir, "w.js") } }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });

    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout).systemMessage).toContain("s-9");
  });

  it("falls back to agent.register when heartbeat fails with HTTP 500", async () => {
    stub = await startStubServer((_req, res, body) => {
      if (body?.action === "agent.heartbeat") {
        res.writeHead(500);
        res.end("boom");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const res = await runPython([HOOK_SCRIPT, "user_prompt", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-hb", cwd: tmpDir, prompt: "do work" }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });

    expect(res.code).toBe(0);
    expect(stub.requests.map((r) => r.body.action)).toContain("agent.register");
  });

  it("does not use a system-injected XML prompt as the task", async () => {
    stub = await startStubServer((_req, res, body) => {
      res.writeHead(body?.action === "agent.heartbeat" ? 500 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await runPython([HOOK_SCRIPT, "user_prompt", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-xml", cwd: tmpDir, prompt: "<task-notification>done</task-notification>" }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    const reg = stub.requests.find((r) => r.body?.action === "agent.register");
    expect(reg.body.task).toBe("");
  });

  it("reports the agent pid above an intermediate sh -c wrapper", async () => {
    stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const stdin = JSON.stringify({ session_id: "s-pid", cwd: tmpDir });
    const res = await new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", `python3 -I ${HOOK_SCRIPT} session_start --harness claude; true`], {
        env: { ...process.env, NINEROUTER_PORT: String(stub.port) },
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code }));
      child.stdin.end(stdin);
    });

    expect(res.code).toBe(0);
    const reg = stub.requests.find((r) => r.body?.action === "agent.register");
    expect(reg.body.pid).toBe(process.pid);
  });

  it("records sha256 on post_tool and ends agent on stop", async () => {
    const filePath = path.join(tmpDir, "data.txt");
    fs.writeFileSync(filePath, "hello agent board\n");
    const expectedSha = crypto.createHash("sha256").update("hello agent board\n").digest("hex");

    stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const postRes = await runPython([HOOK_SCRIPT, "post_tool", "--harness", "gemini"], {
      stdin: JSON.stringify({
        session_id: "s-post",
        cwd: tmpDir,
        tool_name: "replace",
        args: { file_path: filePath },
      }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    expect(postRes.code).toBe(0);
    expect(stub.requests[0].body.action).toBe("event.record");
    expect(stub.requests[0].body.shaAfter).toBe(expectedSha);

    const stopRes = await runPython([HOOK_SCRIPT, "stop"], {
      stdin: JSON.stringify({ session_id: "s-post", cwd: tmpDir }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    expect(stopRes.code).toBe(0);
    expect(stub.requests[1].body.action).toBe("agent.heartbeat");
    expect(stub.requests[1].body.sessionId).toBe("s-post");
    expect(stub.requests[1].body.status).toBe("idle");
    expect(typeof stub.requests[1].body.pid).toBe("number");
    expect(stub.requests[1].body.ppid).toBeUndefined();
    expect(stub.requests[1].body.hookPid).toBeUndefined();

    const endRes = await runPython([HOOK_SCRIPT, "session_end"], {
      stdin: JSON.stringify({ session_id: "s-post", cwd: tmpDir }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    expect(endRes.code).toBe(0);
    expect(stub.requests[2].body).toEqual({
      action: "agent.end",
      sessionId: "s-post",
      status: "done",
    });
  });

  it("sends Bash command to conflict.check, calls shadow.backup on warn, and honors NINEROUTER_OVERRIDE=1", async () => {
    const targetFile = path.join(tmpDir, "danger.txt");
    fs.writeFileSync(targetFile, "important\n");

    stub = await startStubServer((_req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "conflict.check") {
        res.end(
          JSON.stringify({
            policy: "block",
            conflicts: [
              {
                path: targetFile,
                otherSessionId: "s-other",
                otherHarness: "claude",
                reason: "claimed",
              },
            ],
          })
        );
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const res = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-ovr",
        cwd: tmpDir,
        tool_name: "Bash",
        tool_input: { command: `rm -f ${targetFile}` },
      }),
      env: { NINEROUTER_PORT: String(stub.port), NINEROUTER_OVERRIDE: "1" },
    });

    expect(res.code).toBe(0);
    expect(stub.requests.map((r) => r.body.action)).toEqual(["conflict.check", "shadow.backup"]);
    expect(stub.requests[0].body.command).toBe(`rm -f ${targetFile}`);
    expect(stub.requests[0].body.override).toBeUndefined();
    expect(stub.requests[1].body.paths).toEqual([targetFile]);
    expect(stub.requests[1].body.op).toBeUndefined();
    const out = JSON.parse(res.stdout);
    expect(out.systemMessage).toContain("override");
  });

  it("detects python -c and node -e destructive/write calls in Layer 2 shell parsing", async () => {
    const pyTarget = path.join(tmpDir, "py-del.txt");
    const nodeTarget = path.join(tmpDir, "node-del.txt");
    const nodeWriteTarget = path.join(tmpDir, "node-write.txt");
    fs.writeFileSync(pyTarget, "x\n");
    fs.writeFileSync(nodeTarget, "y\n");
    fs.writeFileSync(nodeWriteTarget, "z\n");

    const failsafeRes = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-py-fs",
        cwd: tmpDir,
        tool_name: "Bash",
        tool_input: { command: `python3 -c "import os; os.remove('${pyTarget}')"` },
      }),
      env: { NINEROUTER_PORT: "59996", NINEROUTER_FAILSAFE: "fail-closed-on-delete-only" },
    });
    expect(failsafeRes.code).toBe(0);
    expect(JSON.parse(failsafeRes.stdout).hookSpecificOutput.permissionDecision).toBe("deny");

    stub = await startStubServer((_req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body?.action === "conflict.check") {
        res.end(
          JSON.stringify({
            policy: "warn",
            conflicts: [{ path: nodeTarget, otherSessionId: "s-2", otherHarness: "claude", reason: "claimed" }],
          })
        );
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const nodeDelRes = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-node-del",
        cwd: tmpDir,
        tool_name: "Bash",
        tool_input: { command: `node -e "require('fs').rmSync('${nodeTarget}')"` },
      }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    expect(nodeDelRes.code).toBe(0);
    expect(stub.requests.map((r) => r.body.action)).toEqual(["conflict.check", "shadow.backup"]);
    expect(stub.requests[0].body.op).toBe("delete");
    expect(stub.requests[0].body.paths).toEqual([nodeTarget]);
    expect(stub.requests[1].body.paths).toEqual([nodeTarget]);

    const postWriteRes = await runPython([HOOK_SCRIPT, "post_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-node-w",
        cwd: tmpDir,
        tool_name: "Bash",
        tool_input: { command: `node -e "require('fs').writeFileSync('${nodeWriteTarget}', 'hi')"` },
      }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    expect(postWriteRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toMatchObject({
      action: "event.record",
      path: nodeWriteTarget,
      op: "write",
    });
  });

  it("supports fail-closed-on-delete-only when NINEROUTER_FAILSAFE is set", async () => {
    const res = await runPython([HOOK_SCRIPT, "pre_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-fs",
        cwd: tmpDir,
        tool_name: "Bash",
        tool_input: { command: "rm -rf src/a.js" },
      }),
      env: { NINEROUTER_PORT: "59996", NINEROUTER_FAILSAFE: "fail-closed-on-delete-only" },
    });
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("supports 9router-agents CLI commands", { timeout: 15000 }, async () => {
    stub = await startStubServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET") {
        res.end(JSON.stringify({ agents: [{ session_id: "a1", harness: "claude", status: "active", task: "T" }], claims: { claims: [] }, conflicts: [], rooms: [] }));
        return;
      }
      if (body?.action === "room.read") {
        res.end(JSON.stringify({ text: "Room msg 1" }));
        return;
      }
      res.end(JSON.stringify({ ok: true, action: body?.action }));
    });

    const env = { NINEROUTER_PORT: String(stub.port), AGENT_BOARD_SESSION_ID: "cli-test" };
    const statusRes = await runPython([CLI_SCRIPT, "status"], { env });
    expect(statusRes.code).toBe(0);
    expect(statusRes.stdout).toContain("Agents: 1");

    const claimRes = await runPython([CLI_SCRIPT, "claim", path.join(tmpDir, "x.js"), "--intent", "fix bug"], { env });
    expect(claimRes.code).toBe(0);
    expect(stub.requests.at(-1).body.action).toBe("claim.add");

    const openRes = await runPython([CLI_SCRIPT, "room", "open", "--topic", "Sync", "--mode", "decision"], { env });
    expect(openRes.code).toBe(0);
    expect(stub.requests.at(-1).body.action).toBe("room.create");

    const postRes = await runPython([CLI_SCRIPT, "room", "post", "r1", "Vote yes", "--kind", "vote", "--vote", "yes"], { env });
    expect(postRes.code).toBe(0);
    expect(stub.requests.at(-1).body.action).toBe("room.post");

    const readRes = await runPython([CLI_SCRIPT, "room", "read", "r1"], { env });
    expect(readRes.code).toBe(0);
    expect(readRes.stdout).toContain("Room msg 1");

    const closeRes = await runPython([CLI_SCRIPT, "room", "close", "r1", "--decision", "Approved"], { env });
    expect(closeRes.code).toBe(0);
    expect(stub.requests.at(-1).body.action).toBe("room.close");

    const ackRes = await runPython([CLI_SCRIPT, "room", "ack", "r1", "--message-id", "5"], { env });
    expect(ackRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toEqual({
      action: "room.ack",
      roomId: "r1",
      messageId: 5,
      sessionId: "cli-test",
    });

    const respondRes = await runPython([CLI_SCRIPT, "room", "ack", "r1", "--message-id", "5", "--status", "responded", "--body", "Done"], { env });
    expect(respondRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toEqual({
      action: "room.respond",
      roomId: "r1",
      messageId: 5,
      sessionId: "cli-test",
      body: "Done",
    });

    const badAckRes = await runPython([CLI_SCRIPT, "room", "ack", "r1"], { env });
    expect(badAckRes.code).not.toBe(0);

    const shadowListRes = await runPython([CLI_SCRIPT, "shadow", "list", "--json"], { env });
    expect(shadowListRes.code).toBe(0);
    expect(stub.requests.at(-1).body.action).toBe("shadow.list");

    const restoreRes = await runPython([CLI_SCRIPT, "restore", "bak123", "--force"], { env });
    expect(restoreRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toEqual({ action: "shadow.restore", id: "bak123" });

    const auditRes = await runPython([CLI_SCRIPT, "audit", "--export"], { env });
    expect(auditRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toMatchObject({ action: "audit.export", limit: 50 });
    expect(stub.requests.at(-1).body.export).toBeUndefined();

    const presetRes = await runPython([CLI_SCRIPT, "preset", "strict-refactor", "--project", tmpDir], { env });
    expect(presetRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toMatchObject({ action: "settings.preset", preset: "strict-refactor" });

    const hoCreateRes = await runPython(
      [
        CLI_SCRIPT,
        "handoff",
        "create",
        "--room",
        "r1",
        "--to",
        "s-next",
        "--completed",
        "done X",
        "--remaining",
        "do Y",
        "--dead-ends",
        "avoid Z",
        "--verify-cmd",
        "npm test",
        "--next-action",
        "run Z",
      ],
      { env }
    );
    expect(hoCreateRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toMatchObject({
      action: "handoff.create",
      roomId: "r1",
      to: "s-next",
    });

    const hoAcceptRes = await runPython([CLI_SCRIPT, "handoff", "accept", "--room", "r1"], { env });
    expect(hoAcceptRes.code).toBe(0);
    expect(stub.requests.at(-1).body).toMatchObject({ action: "handoff.accept", roomId: "r1" });
  });

  it("seeds allowedDirs and Project Profile from .9router.json on SessionStart and auto-pulls LOUNGE queue on Stop", async () => {
    const projDir = path.join(tmpDir, "proj-profile");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".9router.json"),
      JSON.stringify({
        default_combo: "fast-chain",
        smart_mode: "balanced",
        verify_fast_cmd: "npm test",
        allowed_dirs: ["src", "tests"],
        mcp_working_set: ["context7"],
      })
    );

    stub = await startStubServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/native-agents/queue" && body?.action === "claim") {
        if (body.verifyFastPassed === false) {
          res.end(JSON.stringify({ claimed: false, paused: true, reason: "verify_fast_failed", task: null }));
          return;
        }
        res.end(JSON.stringify({ claimed: true, paused: false, task: { id: "t-42", title: "Next queued fix" } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, otherAgents: [] }));
    });

    const startRes = await runPython([HOOK_SCRIPT, "session_start", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-prof", cwd: projDir, model: "sonnet" }),
      env: { NINEROUTER_PORT: String(stub.port) },
    });
    expect(startRes.code).toBe(0);
    expect(stub.requests[0].body.action).toBe("agent.register");
    expect(stub.requests[0].body.allowedDirs).toEqual(["src", "tests"]);
    const startOut = JSON.parse(startRes.stdout);
    expect(startOut.hookSpecificOutput.additionalContext).toContain("[Project Profile]");
    expect(startOut.hookSpecificOutput.additionalContext).toContain("combo=fast-chain");

    const stopClaimRes = await runPython([HOOK_SCRIPT, "stop", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-prof", cwd: projDir }),
      env: { NINEROUTER_PORT: String(stub.port), NINEROUTER_AUTO_PULL: "1", NINEROUTER_VERIFY_FAST_PASSED: "1" },
    });
    expect(stopClaimRes.code).toBe(0);
    const stopClaimOut = JSON.parse(stopClaimRes.stdout);
    expect(stopClaimOut.hookSpecificOutput.additionalContext).toContain("Next queued fix");

    const stopPauseRes = await runPython([HOOK_SCRIPT, "stop", "--harness", "claude"], {
      stdin: JSON.stringify({ session_id: "s-prof", cwd: projDir }),
      env: { NINEROUTER_PORT: String(stub.port), NINEROUTER_AUTO_PULL: "1", NINEROUTER_VERIFY_FAST_PASSED: "0" },
    });
    expect(stopPauseRes.code).toBe(0);
    const stopPauseOut = JSON.parse(stopPauseRes.stdout);
    expect(stopPauseOut.hookSpecificOutput.additionalContext).toContain("paused");
  });

  it("emits contract-drift on source file post_tool and silent-spin warning on repeated tool failures", async () => {
    const jsPath = path.join(tmpDir, "api.js");
    fs.writeFileSync(jsPath, "export function ping() { return 1; }\n");

    stub = await startStubServer((req, res, body) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/native-agents/silent-spin") {
        res.end(JSON.stringify({
          status: "REPEATED_TOOL_FAILURE",
          isRepeatedFailure: true,
          hint: "Stop retrying after 2 consecutive tool failures.",
        }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const env = { NINEROUTER_PORT: String(stub.port), LOOP_GUARD_STATE_DIR: tmpDir };
    const driftRes = await runPython([HOOK_SCRIPT, "post_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-drift-1",
        cwd: tmpDir,
        tool_name: "Write",
        tool_input: { file_path: jsPath },
      }),
      env,
    });
    expect(driftRes.code).toBe(0);
    const driftReq = stub.requests.find((r) => r.url === "/api/native-agents/contract-drift");
    expect(driftReq).toBeTruthy();
    expect(driftReq.body).toMatchObject({
      repoRoot: tmpDir,
      filePath: jsPath,
      sessionId: "s-drift-1",
    });
    expect(driftReq.body.content).toContain("export function ping");

    const fail1 = await runPython([HOOK_SCRIPT, "post_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-spin-hook",
        cwd: tmpDir,
        tool_name: "Bash",
        is_error: true,
      }),
      env,
    });
    expect(fail1.code).toBe(0);
    expect(stub.requests.filter((r) => r.url === "/api/native-agents/silent-spin")).toHaveLength(0);

    const fail2 = await runPython([HOOK_SCRIPT, "post_tool", "--harness", "claude"], {
      stdin: JSON.stringify({
        session_id: "s-spin-hook",
        cwd: tmpDir,
        tool_name: "Bash",
        is_error: true,
      }),
      env,
    });
    expect(fail2.code).toBe(0);
    expect(stub.requests.filter((r) => r.url === "/api/native-agents/silent-spin")).toHaveLength(1);
    const spinOut = JSON.parse(fail2.stdout);
    expect(spinOut.hookSpecificOutput.additionalContext).toContain("[Silent Spin Watchdog]");
  });
});
