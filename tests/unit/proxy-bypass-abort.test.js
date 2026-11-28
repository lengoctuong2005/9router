import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(), resolve4: vi.fn(), request: vi.fn(), fetch: vi.fn(), socket: null,
}));

vi.mock("dns", () => ({
  promises: { lookup: mocks.lookup },
  Resolver: class {
    setServers() {}
    resolve4(host, callback) { mocks.resolve4(host, callback); }
  },
}));
vi.mock("net", () => ({ default: { Socket: class { constructor() { return mocks.socket; } } } }));
vi.mock("https", () => ({ default: { request: mocks.request } }));
vi.mock("undici", () => ({ fetch: mocks.fetch, Agent: class {}, ProxyAgent: class {} }));

const originalFetch = globalThis.fetch;
let incoming;
let request;
let respond;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    vi.stubEnv(name, "");
  }
  mocks.lookup.mockResolvedValue({ address: "127.0.0.1" });
  mocks.resolve4.mockImplementation((host, callback) => callback(null, ["203.0.113.10"]));
  mocks.fetch.mockRejectedValue(new Error("Unexpected fallback fetch"));
  incoming = new PassThrough();
  incoming.statusCode = 200;
  incoming.statusMessage = "OK";
  incoming.headers = { "content-type": "text/event-stream" };
  incoming.on("error", () => {});
  mocks.socket = new EventEmitter();
  mocks.socket.connect = vi.fn((port, ip, callback) => { queueMicrotask(callback); });
  mocks.socket.destroy = vi.fn();
  request = new EventEmitter();
  request.write = vi.fn();
  request.end = vi.fn();
  request.destroy = vi.fn((error) => { incoming.destroy(error); });
  mocks.request.mockImplementation((options, callback) => { respond = callback; return request; });
});

afterEach(() => {
  incoming.destroy();
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
});

async function openResponse(signal) {
  const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
  const pending = proxyAwareFetch("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", { signal });
  await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
  respond(incoming);
  return pending;
}

describe("DNS bypass response cancellation", () => {
  it.each(["reader", "text"])("aborts an in-progress %s after headers", async (mode) => {
    const controller = new AbortController();
    const response = await openResponse(controller.signal);
    const pending = mode === "reader" ? response.body.getReader().read() : response.text();
    const outcome = pending.then((value) => ({ value }), (error) => ({ error }));
    controller.abort();
    if (!incoming.destroyed) incoming.end();
    const { error } = await outcome;
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(mocks.socket.destroy).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ name: "AbortError" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("removes the abort listener when the body closes", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const response = await openResponse(controller.signal);
    const body = response.text();
    incoming.end("complete");
    expect(await body).toBe("complete");
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("abort", expect.any(Function)));
    controller.abort();
    expect(request.destroy).not.toHaveBeenCalled();
  });

  it("cancels before headers without falling back", async () => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const controller = new AbortController();
    const pending = proxyAwareFetch("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", {
      signal: controller.signal,
    });
    const outcome = pending.catch((error) => error);
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
    controller.abort();
    expect(await outcome).toBe(controller.signal.reason);
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(mocks.socket.destroy).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("does not connect after cancellation during DNS lookup", async () => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const controller = new AbortController();
    let releaseLookup;
    mocks.lookup.mockImplementation(() => new Promise((resolve) => { releaseLookup = resolve; }));
    const pending = proxyAwareFetch("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", {
      signal: controller.signal,
    });
    const outcome = pending.catch((error) => error);
    await vi.waitFor(() => expect(mocks.lookup).toHaveBeenCalledOnce());
    controller.abort();
    releaseLookup({ address: "127.0.0.1" });
    expect(await outcome).toBe(controller.signal.reason);
    expect(mocks.socket.connect).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("keeps custom abort reasons while closing the response body", async () => {
    const controller = new AbortController();
    const response = await openResponse(controller.signal);
    const outcome = response.body.getReader().read().catch((error) => error);
    controller.abort("client cancelled");
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(mocks.socket.destroy).toHaveBeenCalledOnce();
  });

  it("does not open a socket or replay an already canceled request", async () => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const controller = new AbortController();
    controller.abort();
    await expect(proxyAwareFetch("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", {
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.socket.connect).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["Headers", new Headers({ "x-custom": "from-headers" }), { "x-custom": "from-headers" }],
    ["tuple array", [["x-tuple", "from-tuple"]], { "x-tuple": "from-tuple" }],
    ["duplicate tuple array", [["x-dup", "a"], ["x-dup", "b"]], { "x-dup": "a, b" }],
  ])("normalizes %s headers in createBypassRequest", async (_label, headers, expected) => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const pending = proxyAwareFetch("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", { headers });
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
    const reqOptions = mocks.request.mock.calls[0][0];
    expect(reqOptions.headers).toMatchObject({ ...expected, Host: "daily-cloudcode-pa.googleapis.com" });
    respond(incoming);
    incoming.end("ok");
    await pending;
  });
});

describe("proxy abort propagation", () => {
  it.each([true, false])("propagates abort reason from proxyCapable adapter without wrapping (strictProxy=%s)", async (strictProxy) => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const controller = new AbortController();
    const abortReason = new DOMException("adapter aborted", "AbortError");
    const directFetch = vi.fn((_url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
    }));
    directFetch.proxyCapable = true;

    const pending = proxyAwareFetch(
      "https://api.example.com/v1/chat",
      { signal: controller.signal, directFetch },
      { enabled: true, url: "http://127.0.0.1:8888", strictProxy }
    );
    const outcome = pending.catch((err) => err);
    await vi.waitFor(() => expect(directFetch).toHaveBeenCalledOnce());
    controller.abort(abortReason);

    expect(await outcome).toBe(abortReason);
    expect(directFetch).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([true, false])("propagates abort reason during MITM-bypass proxy fetch without fallback (strictProxy=%s)", async (strictProxy) => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const controller = new AbortController();
    const abortReason = new DOMException("mitm proxy aborted", "AbortError");
    mocks.fetch.mockImplementation((_url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
    }));

    const pending = proxyAwareFetch(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
      { signal: controller.signal },
      { enabled: true, url: "http://127.0.0.1:8888", strictProxy }
    );
    const outcome = pending.catch((err) => err);
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
    controller.abort(abortReason);

    expect(await outcome).toBe(abortReason);
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.resolve4).not.toHaveBeenCalled();
    expect(mocks.socket.connect).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([true, false])("propagates abort reason during proxy fetch without direct fallback or retry (strictProxy=%s)", async (strictProxy) => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const controller = new AbortController();
    const abortReason = new DOMException("proxy aborted", "AbortError");
    mocks.fetch.mockImplementation((_url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
    }));

    const pending = proxyAwareFetch(
      "https://api.example.com/v1/chat",
      { signal: controller.signal },
      { enabled: true, url: "http://127.0.0.1:8888", strictProxy }
    );
    const outcome = pending.catch((err) => err);
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
    controller.abort(abortReason);

    expect(await outcome).toBe(abortReason);
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["proxyCapable adapter", "https://api.example.com/v1/chat", true],
    ["MITM-bypass proxy", "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", false],
    ["normal proxy", "https://api.example.com/v1/chat", false],
  ])("rethrows AbortError without options.signal in %s catch", async (_label, url, useAdapter) => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const abortErr = new DOMException("upstream aborted", "AbortError");
    const directFetch = useAdapter ? Object.assign(vi.fn().mockRejectedValue(abortErr), { proxyCapable: true }) : undefined;
    if (!useAdapter) mocks.fetch.mockRejectedValue(abortErr);

    await expect(
      proxyAwareFetch(url, { directFetch }, { enabled: true, url: "http://127.0.0.1:8888", strictProxy: true })
    ).rejects.toBe(abortErr);
    expect(useAdapter ? directFetch : mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.resolve4).not.toHaveBeenCalled();
    expect(mocks.socket.connect).not.toHaveBeenCalled();
  });

  it.each([
    ["proxyCapable adapter", "https://api.example.com/v1/chat", true, "custom-string-reason"],
    ["MITM-bypass proxy", "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent", false, { code: "E_CUSTOM" }],
    ["normal proxy", "https://api.example.com/v1/chat", false, new Error("custom-non-abort")],
  ])("rethrows custom non-AbortError abort reason in %s catch", async (_label, url, useAdapter, reason) => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const controller = new AbortController();
    const impl = (_u, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
    });
    const directFetch = useAdapter ? Object.assign(vi.fn(impl), { proxyCapable: true }) : undefined;
    if (!useAdapter) mocks.fetch.mockImplementation(impl);

    const pending = proxyAwareFetch(
      url,
      { signal: controller.signal, directFetch },
      { enabled: true, url: "http://127.0.0.1:8888", strictProxy: true }
    );
    const outcome = pending.catch((err) => err);
    await vi.waitFor(() => expect(useAdapter ? directFetch : mocks.fetch).toHaveBeenCalledOnce());
    controller.abort(reason);

    expect(await outcome).toBe(reason);
    expect(useAdapter ? directFetch : mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.resolve4).not.toHaveBeenCalled();
    expect(mocks.socket.connect).not.toHaveBeenCalled();
  });
});
