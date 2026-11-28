import assert from "node:assert/strict";
import { BaseExecutor } from "../open-sse/executors/base.js";

const executor = new BaseExecutor("test", {
  baseUrl: "https://example.invalid/chat",
  retry: { 503: { attempts: 1, delayMs: 500 }, 502: { attempts: 0 } },
});
const controller = new AbortController();
let calls = 0;
let cancelled = 0;
const started = performance.now();
const result = executor.execute({
  model: "test",
  body: {},
  stream: false,
  credentials: {},
  signal: controller.signal,
  directFetch: async () => {
    calls++;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 503 });
  },
  log: { debug() { setTimeout(() => controller.abort(), 10); } },
});
await assert.rejects(result, { name: "AbortError" });
assert.equal(calls, 1, "aborted backoff must not send a second request");
assert.equal(cancelled, 1, "retry must release the failed response stream");
assert.ok(performance.now() - started < 400, "abort must interrupt retry delay");

const alreadyAborted = new AbortController();
alreadyAborted.abort();
await assert.rejects(executor.execute({
  model: "test", body: {}, stream: false, credentials: {}, signal: alreadyAborted.signal,
  directFetch: async () => { throw new Error("must not fetch"); },
}), { name: "AbortError" });

const failover = new BaseExecutor("test", {
  baseUrls: ["https://a.invalid", "https://b.invalid"],
  retry: { 429: { attempts: 0 } },
});
let released = false;
let failoverCalls = 0;
const failoverResult = await failover.execute({
  model: "test", body: {}, stream: false, credentials: {},
  directFetch: async () => {
    failoverCalls++;
    if (failoverCalls === 1) return new Response(new ReadableStream({ cancel() { released = true; } }), { status: 429 });
    assert.ok(released, "release response before fallback");
    return new Response("ok");
  },
});
assert.equal(failoverResult.response.status, 200);
assert.equal(failoverCalls, 2);
assert.equal(await failoverResult.response.text(), "ok");
const timed = new BaseExecutor("test", {
  baseUrl: "https://timeout.invalid",
  timeoutMs: 10,
  retry: { 502: { attempts: 1, delayMs: 0 } },
});
let timeoutCalls = 0;
const recovered = await timed.execute({
  model: "test", body: {}, stream: false, credentials: {},
  directFetch: async (_url, { signal }) => {
    timeoutCalls++;
    if (timeoutCalls > 1) return new Response("recovered");
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  },
});
assert.equal(await recovered.response.text(), "recovered");
assert.equal(timeoutCalls, 2, "connect timeout must remain a retryable network error");

const raced = new AbortController();
let raceCalls = 0;
await assert.rejects(timed.execute({
  model: "test", body: {}, stream: false, credentials: {}, signal: raced.signal,
  directFetch: async (_url, { signal }) => {
    raceCalls++;
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
      raced.abort();
      reject(signal.reason);
    }, { once: true }));
  },
}), (error) => error === raced.signal.reason);
assert.equal(raceCalls, 1, "caller cancellation must win even after connect timeout fires");
console.log("PASS: executor cancellation, response cleanup, URL fallback and connect-timeout race");
