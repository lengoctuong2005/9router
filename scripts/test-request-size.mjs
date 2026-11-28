import assert from "node:assert/strict";
import { BaseExecutor } from "../open-sse/executors/base.js";

const executor = new BaseExecutor("antigravity", {
  baseUrls: ["https://a.invalid", "https://b.invalid"],
  retry: { 413: { attempts: 3 }, 502: { attempts: 0 } },
});
let calls = 0;
const args = {
  model: "test", stream: false, credentials: {},
  directFetch: async (_url, options) => {
    calls++;
    return new Response(options.body);
  },
};
const tools = [{ functionDeclarations: Array.from({ length: 384 }, (_, i) => ({
  name: `tool_${i}`, description: "X".repeat(1175),
  parameters: { type: "object", properties: { input: { type: "string", description: "Y".repeat(200) } } },
})) }];
const LIMIT = 4194304;
const body = { request: { contents: [{ role: "user", parts: [{ text: "Z".repeat(3800 * 1024) }] }], tools } };
const snapshot = structuredClone(body);
assert.ok(Buffer.byteLength(JSON.stringify(body)) > LIMIT);
const oversized = await executor.execute({ ...args, body });
assert.equal(oversized.response.status, 413);
assert.equal(calls, 0, "oversized requests must not fetch or retry");
assert.deepEqual(body, snapshot, "size validation must not prune tools or history");
assert.equal(oversized.transformedBody, body);
assert.equal((await oversized.response.json()).error.type, "request_too_large");

for (const bytes of [LIMIT - 1, LIMIT, LIMIT + 1]) {
  const boundary = { request: { contents: [{ parts: [{ text: "" }] }] } };
  boundary.request.contents[0].parts[0].text = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(boundary)));
  const before = calls;
  const result = await executor.execute({ ...args, body: boundary });
  assert.equal(result.response.status, bytes > LIMIT ? 413 : 200);
  assert.equal(calls - before, bytes > LIMIT ? 0 : 1);
  await result.response.text();
}
const unicodeBody = { request: { contents: [{ parts: [{ text: "漢".repeat(1500000) }] }] } };
assert.ok(JSON.stringify(unicodeBody).length < LIMIT);
assert.ok(Buffer.byteLength(JSON.stringify(unicodeBody)) > LIMIT);
assert.equal((await executor.execute({ ...args, body: unicodeBody })).response.status, 413);

const small = { request: { contents: [{ parts: [{ text: "keep history" }] }], tools: [{ functionDeclarations: tools[0].functionDeclarations.map(({ name }) => ({ name })) }] } };
const accepted = await executor.execute({ ...args, body: small });
assert.deepEqual(await accepted.response.json(), small);
assert.equal(small.request.tools[0].functionDeclarations.length, 384);

const other = new BaseExecutor("other", { baseUrl: "https://other.invalid" });
assert.equal((await other.execute({ ...args, body })).response.status, 200);
const image = await executor.execute({ ...args, body: { ...body, requestType: "image_gen" } });
assert.equal(image.response.status, 200);
await image.response.text();
const controller = new AbortController();
controller.abort();
await assert.rejects(executor.execute({ ...args, body, signal: controller.signal }), { name: "AbortError" });
console.log("PASS: request byte limits, no data loss, no upstream retries, UTF-8 and provider isolation");
