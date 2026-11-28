import assert from "node:assert/strict";
import { mkdtemp, writeFile, copyFile, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { AgyCliExecutor } from "../open-sse/executors/agy-cli.js";

const dir = await mkdtemp(join(tmpdir(), "9router-agy-test-"));
const binary = join(dir, "agy");
const previous = { ...process.env };
await writeFile(binary, `#!${process.execPath}
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
assert.equal(args[0], "--settings");
assert.equal(args[2], "acp");
assert.ok(args.includes("--sandbox"));
assert.ok(args.includes("--include-default-customizations=false"));
assert.ok(!args.some(x => x.includes("skip-permissions")));
assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, undefined);
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
assert.ok(settings.permissions.deny.includes("command(*)"));
assert.ok(settings.permissions.deny.includes("read_file(*)"));
assert.ok(settings.permissions.deny.includes("mcp(*)"));
const send = x => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...x }) + "\\n");
let promptId;
createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    if (process.argv[1].includes("invalid-agy")) return process.stdout.write("null\\n");
    assert.deepEqual(m.params.clientCapabilities, {});
    send({ id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    assert.deepEqual(m.params.mcpServers, []);
    send({ id: m.id, result: { sessionId: "test", models: { availableModels: [{ modelId: "test" }] } } });
  } else if (m.method === "session/set_model") {
    assert.equal(m.params.modelId, "test");
    send({ id: m.id, result: {} });
  } else if (m.method === "session/prompt") {
    if (m.params.prompt[0].text.includes("hang")) return;
    promptId = m.id;
    send({ id: 991, method: "session/request_permission", params: { sessionId: "test" } });
  } else if (m.id === 991) {
    assert.equal(m.result.outcome.outcome, "cancelled");
    send({ id: 992, method: "fs/read_text_file", params: { path: "/private" } });
  } else if (m.id === 992) {
    assert.equal(m.error.code, -32601);
    send({ method: "session/update", params: { sessionId: "other", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "leak" } } } });
    send({ method: "session/update", params: { sessionId: "test", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } });
    send({ id: promptId, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o700 });

const executor = new AgyCliExecutor();
const args = { model: "test", body: { messages: [{ role: "user", content: "test" }] }, stream: false };
async function waitForExit() {
  for (let i = 0; executor.active && i < 100; i++) await delay(20);
  assert.equal(executor.active, 0);
}
try {
  delete process.env.AGY_CLI_ENABLED;
  assert.equal((await executor.execute(args)).response.status, 503);
  process.env.AGY_CLI_ENABLED = "1";
  process.env.AGY_CLI_BIN = binary;
  process.env.PATH = `${dirname(process.execPath)}:${process.env.PATH}`;
  const invalidBinary = join(dir, "invalid-agy");
  await copyFile(binary, invalidBinary);
  process.env.AGY_CLI_BIN = invalidBinary;
  assert.equal((await executor.execute(args)).response.status, 502);
  await waitForExit();
  process.env.AGY_CLI_BIN = binary;
  assert.equal((await executor.execute({ ...args, body: { ...args.body, tools: [{}] } })).response.status, 422);
  assert.equal((await executor.execute({ ...args, body: { messages: [{ role: "tool", content: "x" }] } })).response.status, 422);
  assert.equal((await executor.execute({ ...args, model: "unknown" })).response.status, 404);
  await waitForExit();
  assert.equal((await executor.execute({ ...args, body: null })).response.status, 400);
  const textParts = await executor.execute({ ...args, body: { messages: [{ role: "user", content: [{ type: "text", text: "test" }] }] } });
  assert.equal((await textParts.response.json()).choices[0].message.content, "hello");
  await waitForExit();
  const response = await executor.execute(args);
  assert.equal(response.response.status, 200);
  assert.equal((await response.response.json()).choices[0].message.content, "hello");
  const streamed = await executor.execute({ ...args, stream: true });
  const text = await streamed.response.text();
  assert.ok(text.includes('"content":"hello"'));
  assert.ok(text.includes("data: [DONE]"));
  assert.ok(!text.includes("leak"));
  await waitForExit();
  const controller = new AbortController();
  const blocked = executor.execute({ ...args, body: { messages: [{ role: "user", content: "hang" }] }, signal: controller.signal });
  const abortTimer = setTimeout(() => controller.abort(), 100);
  await assert.rejects(blocked, { name: "AbortError" });
  clearTimeout(abortTimer);
  await waitForExit();
  const controllers = [new AbortController(), new AbortController()];
  const workers = controllers.map(c => executor.execute({ ...args, body: { messages: [{ role: "user", content: "hang" }] }, signal: c.signal }).catch(error => error));
  assert.equal((await executor.execute(args)).response.status, 429);
  controllers.forEach(c => c.abort());
  await Promise.all(workers);
  await waitForExit();
  console.log("PASS: AGY CLI opt-in, validation, model selection, permission denial, SSE, cancellation and concurrency");
} finally {
  for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
  Object.assign(process.env, previous);
  await rm(dir, { recursive: true, force: true });
}
