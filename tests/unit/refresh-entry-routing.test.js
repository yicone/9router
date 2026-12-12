import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

const state = vi.hoisted(() => ({ execute: vi.fn(), refresh: vi.fn(), proxy: vi.fn(), read: vi.fn(), write: vi.fn(), connection: null }));
const executor = { noAuth: false, needsRefresh: () => true, execute: state.execute, refreshCredentials: state.refresh };
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => executor }));
vi.mock("open-sse/index.js", () => ({ getExecutor: () => executor }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: state.proxy }));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: state.read, updateProviderConnection: state.write, getProviderConnections: async () => [state.connection] }));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({ createRequestLogger: async () => ({
  logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(), logProviderResponse: vi.fn(),
  logConvertedResponse: vi.fn(), logError: vi.fn(),
}) }));
vi.mock("@/lib/usageDb.js", () => ({ trackPendingRequest: vi.fn(), appendRequestLog: async () => {}, saveRequestDetail: async () => {} }));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { handleEmbeddingsCore } = await import("../../open-sse/handlers/embeddingsCore.js");
const { handleImageGenerationCore } = await import("../../open-sse/handlers/imageGenerationCore.js");
const { POST: sendTranslator } = await import("../../src/app/api/translator/send/route.js");
const { refreshAndUpdateCredentials } = await import("../../src/app/api/usage/[connectionId]/route.js");
const url = "http://127.0.0.1:7890";
const data = { connectionProxyEnabled: true, connectionProxyUrl: url };
function success() {
  return Response.json({ id: "synthetic-completion", object: "chat.completion",
    choices: [{ message: { role: "assistant", content: "synthetic-ok" }, finish_reason: "stop", index: 0 }],
  });
}
function result(response) { return { response, url: "https://api.example/v1/chat/completions", headers: {}, transformedBody: {} }; }
function expectProxy(options) { expect(options).toMatchObject({ ...data, strictProxy: true }); }
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected direct fetch"); }));
  state.refresh.mockResolvedValue({ accessToken: "synthetic-refreshed", expiresIn: 3600 });
  state.execute.mockReset().mockResolvedValueOnce(result(Response.json({}, { status: 401 }))).mockResolvedValueOnce(result(success()));
  state.connection = { id: "synthetic-connection", provider: "openai", authType: "oauth", isActive: true,
    accessToken: "synthetic-original", refreshToken: "synthetic-refresh", providerSpecificData: { ...data } };
  state.read.mockResolvedValue(state.connection); state.write.mockResolvedValue({});
  state.proxy.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("401 refresh callers pass the actual connection route", () => {
  it("passes the route from chatCore to refreshCredentials and the upstream retry", async () => {
    const response = await handleChatCore({
      body: { model: "gpt-4o", stream: false, messages: [{ role: "user", content: "synthetic" }] },
      modelInfo: { provider: "openai", model: "gpt-4o" }, credentials: state.connection,
      connectionId: state.connection.id, rtkEnabled: false, headroomEnabled: false, cavemanEnabled: false, ponytailEnabled: false,
    });
    expect(response.success).toBe(true);
    expectProxy(state.refresh.mock.calls[0][2]);
    expect(state.execute).toHaveBeenCalledTimes(2);
    for (const [args] of state.execute.mock.calls) expect(args.proxyOptions.connectionProxyUrl).toBe(url);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("passes the route through embedding requests, refresh and retry", async () => {
    state.proxy.mockResolvedValueOnce(Response.json({}, { status: 401 })).mockResolvedValueOnce(Response.json({
      data: [{ object: "embedding", index: 0, embedding: [0.1] }], model: "text-embedding-3-small", usage: { prompt_tokens: 1, total_tokens: 1 },
    }));
    const response = await handleEmbeddingsCore({ body: { input: "synthetic" }, modelInfo: { provider: "openai", model: "text-embedding-3-small" }, credentials: state.connection });
    expect(response.success).toBe(true); expectProxy(state.refresh.mock.calls[0][2]);
    expect(state.proxy).toHaveBeenCalledTimes(2);
    for (const [, , p] of state.proxy.mock.calls) expectProxy(p);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("keeps unresolved saved-pool intent on the chat executor and refresh calls", async () => {
    state.connection.providerSpecificData = { proxyPoolId: "synthetic-inactive-pool" };
    await handleChatCore({ body: { stream: false, messages: [{ role: "user", content: "synthetic" }] },
      modelInfo: { provider: "openai", model: "gpt-4o" }, credentials: state.connection,
      connectionId: state.connection.id, rtkEnabled: false, headroomEnabled: false,
    });
    expect(state.execute.mock.calls[0][0].proxyOptions).toMatchObject({ proxyPoolId: "synthetic-inactive-pool", strictProxy: true });
    expect(state.refresh.mock.calls[0][2]).toMatchObject({ proxyPoolId: "synthetic-inactive-pool", strictProxy: true });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("passes the route through image requests, refresh and retry", async () => {
    state.proxy.mockResolvedValueOnce(Response.json({}, { status: 401 })).mockResolvedValueOnce(Response.json({ created: 1, data: [{ b64_json: "c3ludGhldGlj" }] }));
    const response = await handleImageGenerationCore({ body: { prompt: "synthetic", response_format: "b64_json" }, modelInfo: { provider: "openai", model: "dall-e-3" }, credentials: state.connection });
    expect(response.success).toBe(true); expectProxy(state.refresh.mock.calls[0][2]);
    expect(state.proxy).toHaveBeenCalledTimes(2);
    for (const [, , p] of state.proxy.mock.calls) expectProxy(p);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("resolves and retains the route in translator send and its 401 retry", async () => {
    const res = await sendTranslator(new Request("http://localhost/api/translator/send", { method: "POST", body: JSON.stringify({ provider: "openai", model: "gpt-4o", body: { messages: [], stream: false } }) }));
    expect(res.status).toBe(200); await res.arrayBuffer();
    expectProxy(state.refresh.mock.calls[0][2]); expect(state.execute).toHaveBeenCalledTimes(2);
    for (const [args] of state.execute.mock.calls) expectProxy(args.proxyOptions);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("retains the image route when downloading a binary response URL", async () => {
    state.proxy.mockResolvedValueOnce(Response.json({ created: 1, data: [{ url: "https://images.example/synthetic.png" }] }))
      .mockResolvedValueOnce(new Response("synthetic-image"));
    const result = await handleImageGenerationCore({ body: { prompt: "synthetic" }, modelInfo: { provider: "openai", model: "dall-e-3" },
      credentials: state.connection, binaryOutput: true });
    expect(await result.response.text()).toBe("synthetic-image"); expect(state.proxy).toHaveBeenCalledTimes(2);
    expect(state.proxy.mock.calls[1][0]).toBe("https://images.example/synthetic.png");
    for (const [, , p] of state.proxy.mock.calls) expectProxy(p);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("retains the image route while polling an asynchronous provider", async () => {
    vi.useFakeTimers();
    state.proxy.mockResolvedValueOnce(Response.json({ code: 200, data: { taskId: "synthetic-task" } }))
      .mockResolvedValueOnce(Response.json({ data: { successFlag: 1, response: { resultImageUrl: "https://images.example/synthetic.png" } } }));
    const pending = handleImageGenerationCore({ body: { prompt: "synthetic" }, modelInfo: { provider: "nanobanana", model: "synthetic-model" }, credentials: state.connection });
    await vi.advanceTimersByTimeAsync(1500);
    const result = await pending;
    expect(result.success).toBe(true); expect(state.proxy).toHaveBeenCalledTimes(2);
    expect(state.proxy.mock.calls[1][0]).toContain("taskId=synthetic-task");
    for (const [, , p] of state.proxy.mock.calls) expectProxy(p);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("retains the route when an image adapter delegates to an executor", async () => {
    state.execute.mockReset().mockResolvedValue(result(Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: "c3ludGhldGlj" } }] } }] })));
    const response = await handleImageGenerationCore({ body: { prompt: "synthetic" }, modelInfo: { provider: "antigravity", model: "synthetic-image" }, credentials: state.connection });
    expect(response.success).toBe(true); expectProxy(state.execute.mock.calls[0][0].proxyOptions);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("resolves the connection route when usage-triggered refresh has no explicit proxy argument", async () => {
    const result = await refreshAndUpdateCredentials(state.connection, true);
    expect(result.refreshed).toBe(true); expectProxy(state.refresh.mock.calls[0][2]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
