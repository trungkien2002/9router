import { describe, expect, it, vi, beforeEach } from "vitest";
const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: (...args) => fetchMock(...args) }));
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.js");
const { continueGeminiJson, continueGeminiStream } = await import("../../open-sse/utils/geminiLongDecode.js");
const { createRequestDiagnostics, logRequestDiagnostic } = await import("../../open-sse/utils/requestDiagnostics.js");
const { getModelUpstreamId } = await import("../../open-sse/config/providerModels.js");
const { applyThinking, stripThinkingSuffix } = await import("../../open-sse/translator/concerns/thinkingUnified.js");
const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const { extractModel } = require("../../src/mitm/config.js");
const { resolveMappedModel } = require("../../src/mitm/modelMapping.js");
const continuation = { candidates: [{ content: { role: "model", parts: [{ text: "a" }] }, finishReason: "CONTINUATION", continuationToken: "private-token" }] };
const response = (body = continuation) => new Response(JSON.stringify(body));
beforeEach(() => fetchMock.mockReset());

describe("fork model identity after upgrade123", () => {
  it.each([['gemini-4-carbon', 'medium'], ['gemini-4-carbon-low', 'low'], ['gemini-4-carbon-medium', 'medium'], ['gemini-4-carbon-high', 'high']])("keeps %s consistent through API wire and MITM", (model, tier) => {
    const upstream = getModelUpstreamId("ag", model);
    expect(upstream).toBe(`gemini-4-carbon-${tier}(${tier})`);
    const body = { model: stripThinkingSuffix(upstream), request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: {} } };
    applyThinking("antigravity", upstream, body, "antigravity");
    const wire = new AntigravityExecutor().transformRequest(model, body, true, { projectId: "test" });
    expect(wire.model).toBe(`gemini-4-carbon-${tier}`);
    expect(wire.request.generationConfig.thinkingConfig.thinkingLevel).toBe(tier);
    const extracted = extractModel("", Buffer.from(JSON.stringify({ model })));
    expect(extracted).toBe(`gemini-4-carbon-${tier}`);
    expect(resolveMappedModel("antigravity", extracted, { [extracted]: "ag/expected-model" })).toBe("ag/expected-model");
  });
});

describe("continuation cancellation", () => {
  it("does not dispatch a JSON hop when cancellation arrives while reading hop1", async () => {
    const ctrl = new AbortController(), nextHop = vi.fn();
    const first = response(); const read = first.text.bind(first);
    first.text = async () => { const text = await read(); ctrl.abort(); return text; };
    await expect(continueGeminiJson(first, nextHop, { signal: ctrl.signal })).rejects.toThrow();
    expect(nextHop).not.toHaveBeenCalled();
  });
  it("stops after a cancelled JSON continuation instead of returning partial success", async () => {
    const ctrl = new AbortController();
    const nextHop = vi.fn(async () => { ctrl.abort(); return response(); });
    await expect(continueGeminiJson(response(), nextHop, { signal: ctrl.signal })).rejects.toThrow();
    expect(nextHop).toHaveBeenCalledTimes(1);
  });
  it("does not dispatch a stream continuation after reader cancellation", async () => {
    const nextHop = vi.fn();
    const first = new Response(`data: ${JSON.stringify(continuation)}\n\n`);
    const reader = continueGeminiStream(first, nextHop).getReader();
    await reader.read(); await reader.cancel();
    expect(nextHop).not.toHaveBeenCalled();
  });
  it("propagates stream cancellation into an already running next hop", async () => {
    let started; const ready = new Promise(r => { started = r; }); let hopSignal;
    const nextHop = vi.fn((_token, signal) => { hopSignal = signal; started(); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })); });
    const reader = continueGeminiStream(new Response(`data: ${JSON.stringify(continuation)}\n\n`), nextHop).getReader();
    await reader.read(); const pending = reader.read(); await ready; await reader.cancel(); await pending;
    expect(hopSignal.aborted).toBe(true); expect(nextHop).toHaveBeenCalledTimes(1);
  });
  it("does not retry a refused prompt after the caller aborts", async () => {
    const ctrl = new AbortController();
    fetchMock.mockImplementation(async () => { ctrl.abort(); return new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted (e.g. check quota)." } }), { status: 429 }); });
    await expect(new AntigravityExecutor().execute({ model: "gemini-3.8-flash-medium", body: { request: { systemInstruction: { parts: [{ text: "rules" }] }, contents: [{ role: "user", parts: [{ text: "hello" }] }] } }, stream: false, credentials: { accessToken: "secret", projectId: "fixture-project" }, signal: ctrl.signal })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("private request diagnostics", () => {
  it("keeps correlation while excluding headers, prompts, errors and credential fields", () => {
    const log = { info: vi.fn() }, ctx = createRequestDiagnostics("private-account");
    logRequestDiagnostic(log, ctx, "headers", { status: 200, headersMs: 123.5, prompt: "private-chat", authorization: "secret", error: "private-chat", model: "bad\nforged" });
    const text = log.info.mock.calls[0][1], data = JSON.parse(text);
    expect(data).toMatchObject({ event: "headers", status: 200, headersMs: 124, model: "unknown" });
    expect(text).not.toMatch(/private-chat|private-account|secret|forged/);
    expect(createRequestDiagnostics("private-account", ctx.requestId)).toEqual(ctx);
  });
  it("logs actual dispatch identity, headers latency and attempt without credential contents", async () => {
    const log = { info: vi.fn() }, requestDiagnostics = createRequestDiagnostics("account");
    fetchMock.mockResolvedValue(new Response("{}"));
    await new AntigravityExecutor().execute({ model: "gemini-3.8-flash-medium", body: { model: "gemini-3.8-flash-medium", request: { contents: [{ role: "user", parts: [{ text: "private-chat" }] }], generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } } } }, stream: true, credentials: { accessToken: "private-key", projectId: "fixture-project" }, log, requestDiagnostics });
    const events = log.info.mock.calls.map(c => JSON.parse(c[1]));
    expect(events.map(e => e.event)).toEqual(["dispatch", "headers"]);
    expect(events[0]).toMatchObject({ upstreamModel: "gemini-3.8-flash-medium", tier: "MEDIUM", attempt: 1 });
    expect(events[1].headersMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(events)).not.toMatch(/private-chat|private-key/);
  });
});
