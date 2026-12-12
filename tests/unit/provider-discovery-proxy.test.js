import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http2 from "node:http2";
import fs from "node:fs";
import { encodeField } from "../../open-sse/utils/cursorProtobuf.js";

const mocks = vi.hoisted(() => ({
  connection: vi.fn(), update: vi.fn(), pool: vi.fn(), node: vi.fn(), proxyFetch: vi.fn(),
  connections: vi.fn(),
}));
// Use a private cache directory even while importing the real route/cache.
// Mocked DB records alone do not isolate the shared on-disk live catalog.
const cacheFixture = vi.hoisted(() => ({ dir: null }));
vi.mock("@/lib/dataDir.js", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  cacheFixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-discovery-proxy-"));
  return { getDataDir: () => cacheFixture.dir, DATA_DIR: cacheFixture.dir };
});
vi.mock("next/server", () => ({ NextResponse: { json: (data, init) => Response.json(data, init) } }));
vi.mock("@/models", () => ({
  getProviderConnectionById: mocks.connection, getProxyPoolById: mocks.pool, getProviderNodeById: mocks.node,
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.connection, updateProviderConnection: mocks.update,
  getProviderConnections: mocks.connections, getCombos: async () => [],
  getCustomModels: async () => [], getModelAliases: async () => ({}),
  createCombo: vi.fn(),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: async () => ({ ok: true }) }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyFetch }));
vi.mock("@/dashboardGuard", () => ({ isLocalRequest: () => true }));

const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
const { POST: validate } = await import("../../src/app/api/providers/validate/route.js");
const { POST: validateNode } = await import("../../src/app/api/provider-nodes/validate/route.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { clearLiveModelsMemoryCache, liveModelsCacheFile, V1_MODELS_LIVE_CACHE_TTL_MS } = await import("../../src/lib/v1ModelsLiveCache.js");
const { GET: previewPresets } = await import("../../src/app/api/combos/presets/route.js");

const proxyUrl = "http://127.0.0.1:7890";
let connection;
let sequence = 0;
function setConnection(provider, extra = {}) {
  connection = {
    id: `proxy-${provider}`, provider, authType: "apikey", isActive: true,
    apiKey: "test-key", accessToken: `test-token-${provider}-${++sequence}`,
    providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl,
      machineId: "test-machine", userId: "test-user", organizationId: "org-test", ...extra },
  };
  mocks.connection.mockResolvedValue(connection);
  mocks.connections.mockResolvedValue([connection]);
}
function json(data, status = 200) { return Response.json(data, { status }); }
function modelsResponse(url) {
  if (String(url).includes("GetUsableModels")) {
    const row = encodeField(1, 2, Buffer.from("proxy-model"));
    return new Response(Buffer.from(encodeField(1, 2, row)));
  }
  if (String(url).includes("llm_tokens")) return json({ token: "test-llm-token" });
  if (String(url).includes("users/me")) return json({ default_organization_id: "org-test" });
  return json({
    models: [{ id: "proxy-model", modelId: "proxy-model", name: "models/proxy-model" }],
    data: [{ id: "cline-pass/proxy-model", capabilities: { type: "chat" }, policy: { state: "enabled" } }],
    free: [{ id: "cline-free/proxy-model" }],
  });
}
function isNoAuthOpenCodeCatalogRequest(url, options = {}) {
  return String(url) === "https://opencode.ai/zen/v1/models"
    && options?.cache === "no-store"
    && options?.headers?.["x-opencode-client"] === "desktop";
}

function expectOnlyProxy({ allowNoAuthOpenCodeCatalog = false } = {}) {
  expect(mocks.proxyFetch).toHaveBeenCalled();
  for (const [, options, proxy] of mocks.proxyFetch.mock.calls) {
    expect(proxy).toMatchObject({ connectionProxyEnabled: true, connectionProxyUrl: proxyUrl, strictProxy: true });
    // Underlying services may supply their own cancellation signal.
    expect(options).toBeDefined();
  }
  if (allowNoAuthOpenCodeCatalog) {
    // buildModelsList always injects a synthetic no-auth OpenCode connection
    // with no proxy, so its live catalog goes through createProviderFetch({})
    // and lands on globalThis.fetch. That is baseline behavior, not a
    // connection-proxy bypass: every other direct fetch must still fail.
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = globalThis.fetch.mock.calls[0];
    expect(isNoAuthOpenCodeCatalogRequest(url, options)).toBe(true);
  } else {
    expect(globalThis.fetch).not.toHaveBeenCalled();
  }
}
beforeEach(() => {
  clearLiveModelsMemoryCache();
  fs.rmSync(liveModelsCacheFile(), { force: true });
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn((url, options) => {
    if (isNoAuthOpenCodeCatalogRequest(url, options)) return modelsResponse(url);
    throw new Error(`Unexpected direct fetch: ${url}`);
  }));
  vi.spyOn(http2, "connect").mockImplementation(() => { throw new Error("Unexpected direct h2"); });
  mocks.proxyFetch.mockImplementation(async (url) => modelsResponse(url));
  mocks.pool.mockResolvedValue(null);
  mocks.update.mockResolvedValue(undefined);
  setConnection("gemini");
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(() => { fs.rmSync(cacheFixture.dir, { recursive: true, force: true }); });

describe("saved connection models route", () => {
  it.each(["dashboard", "public"])("keeps Kiro catalog, refresh, profile and retry proxied through the %s entry", async (entry) => {
    setConnection("kiro");
    connection.refreshToken = `kiro-entry-refresh-${sequence}`;
    let catalogs = 0;
    mocks.proxyFetch.mockImplementation(async (url) => {
      if (String(url).includes("ListAvailableModels")) {
        return ++catalogs === 1 ? json({}, 401) : modelsResponse(url);
      }
      if (String(url).includes("ListAvailableProfiles")) return json({ profiles: [{ arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/test" }] });
      return json({ accessToken: "refreshed-kiro", expiresIn: 3600 });
    });
    if (entry === "dashboard") {
      const res = await GET(null, { params: { id: connection.id } });
      expect((await res.json()).models.length).toBeGreaterThan(0);
    } else {
      expect((await buildModelsList(["llm"])).length).toBeGreaterThan(0);
    }
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(4);
    expect(mocks.proxyFetch.mock.calls[2][0]).toContain("ListAvailableProfiles");
    expectOnlyProxy({ allowNoAuthOpenCodeCatalog: entry === "public" });
  });
  it.each(["gemini", "claude", "openai", "github", "antigravity", "ollama-local",
    "commandcode", "cline", "clinepass", "kiro", "kimchi", "qoder", "qoder-cn", "zed", "cursor",
    "codex", "gemini-cli", "grok-cli"])("routes %s discovery through the connection proxy", async (provider) => {
    setConnection(provider);
    const res = await GET(new Request("http://localhost/models"), { params: Promise.resolve({ id: connection.id }) });
    expect(res.status).toBe(200);
    expectOnlyProxy();
    expect(http2.connect).not.toHaveBeenCalled();
    if (provider === "gemini") {
      expect((await res.json()).models).toHaveLength(1);
      expect(mocks.proxyFetch.mock.calls[0][0]).toContain("generativelanguage.googleapis.com/v1beta/models");
    }
  });

  it.each(["openai-compatible-chat-test", "anthropic-compatible-test"])("routes custom %s models", async (provider) => {
    setConnection(provider, { baseUrl: "https://custom.example/v1" });
    expect((await GET(null, { params: { id: connection.id } })).status).toBe(200);
    expectOnlyProxy();
  });

  it("returns a failure when the proxy fails, without trying global fetch", async () => {
    mocks.proxyFetch.mockRejectedValue(new Error("proxy unavailable"));
    expect((await GET(null, { params: { id: connection.id } })).status).toBe(500);
    expectOnlyProxy();
  });

  it("keeps the same connection proxy through OAuth refresh and model retry", async () => {
    setConnection("gemini-cli");
    connection.refreshToken = "models-refresh-token";
    mocks.proxyFetch
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({ access_token: "refreshed", expires_in: 3600 }))
      .mockResolvedValueOnce(json({ models: [{ id: "proxy-model" }] }));
    const res = await GET(null, { params: { id: connection.id } });
    expect((await res.json()).models).toHaveLength(1);
    expect(mocks.proxyFetch.mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringContaining("fetchAvailableModels"), "https://oauth2.googleapis.com/token",
      expect.stringContaining("fetchAvailableModels"),
    ]);
    expectOnlyProxy();
  });
});

describe("saved connection tests and new connection validation", () => {
  it.each(["gemini", "ollama", "ollama-local", "openai", "huggingface"])("tests %s through the proxy", async (provider) => {
    setConnection(provider);
    await testSingleConnection(connection.id);
    expectOnlyProxy();
  });

  it("keeps Cline identity, refresh, and retry on the configured route", async () => {
    setConnection("cline"); connection.authType = "oauth"; connection.refreshToken = "cline-refresh";
    mocks.proxyFetch
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({ data: { accessToken: "new-token" } }))
      .mockResolvedValueOnce(json({}));
    expect((await testSingleConnection(connection.id)).valid).toBe(true);
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(3);
    expectOnlyProxy();
  });

  it.each(["gemini-cli", "antigravity", "codex", "grok-cli", "nous", "claude", "kiro"])("refreshes expired %s credentials through the configured proxy", async (provider) => {
    setConnection(provider); connection.authType = "oauth";
    connection.refreshToken = `expired-${provider}`;
    connection.expiresAt = "2020-01-01T00:00:00Z";
    mocks.proxyFetch.mockImplementation(async (url) => {
      if (/token|refresh/i.test(String(url))) return json({
        access_token: "refreshed-test-token", accessToken: "refreshed-test-token", expires_in: 3600, expiresIn: 3600,
      });
      return modelsResponse(url);
    });
    await testSingleConnection(connection.id);
    expect(mocks.proxyFetch.mock.calls.some(([url]) => /token|refresh/i.test(String(url)))).toBe(true);
    expectOnlyProxy();
  });

  it.each(["gemini-web", "grok-web", "chatgpt-web"])("never uses a native direct identity transport for %s", async (provider) => {
    setConnection(provider); connection.authType = "cookie";
    connection.apiKey = provider === "gemini-web" ? "__Secure-1PSID=test-cookie" : provider === "grok-web" ? "sso=test-cookie" : "test-cookie";
    await testSingleConnection(connection.id);
    expectOnlyProxy();
  });

  it.each(["gemini", "openai", "ollama-local", "huggingface"])("validates unsaved %s using its supplied proxy", async (provider) => {
    const res = await validate(new Request("http://localhost/validate", { method: "POST",
      body: JSON.stringify({ provider, apiKey: "test-key", providerSpecificData: connection.providerSpecificData }) }));
    expect(res.status).toBe(200);
    expectOnlyProxy();
  });

  it("uses the supplied proxy for custom node validation", async () => {
    const res = await validateNode(new Request("http://localhost/validate", { method: "POST", body: JSON.stringify({
      baseUrl: "https://custom.example/v1", apiKey: "test-key", type: "openai-compatible",
      providerSpecificData: connection.providerSpecificData,
    }) }));
    expect((await res.json()).valid).toBe(true);
    expectOnlyProxy();
  });
});

describe("public models dynamic discovery", () => {
  it("also applies the Cursor connection proxy in combo preset model discovery", async () => {
    setConnection("cursor");
    const res = await previewPresets(new Request("http://localhost/api/combos/presets?source=cursor"));
    expect(res.status).toBe(200);
    expectOnlyProxy();
    expect(http2.connect).not.toHaveBeenCalled();
  });

  it.each(["cline", "clinepass"])("honors proxyOptions without a custom fetchFn in the %s resolver", async (provider) => {
    setConnection(provider);
    const { resolveClineModels, resolveClinepassModels } = await import("../../open-sse/services/clinepassModels.js");
    const resolve = provider === "cline" ? resolveClineModels : resolveClinepassModels;
    const models = await resolve(connection, { proxyOptions: { ...connection.providerSpecificData, strictProxy: true } });
    expect(models.models.length).toBeGreaterThan(0);
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(provider === "cline" ? 2 : 1);
    expectOnlyProxy();
  });
  it.each(["commandcode", "cline", "kiro", "github", "zed", "cursor"])("passes the %s connection proxy to its live resolver", async (provider) => {
    setConnection(provider);
    await buildModelsList(["llm"]);
    expectOnlyProxy({ allowNoAuthOpenCodeCatalog: true });
    expect(http2.connect).not.toHaveBeenCalled();
  });
});


describe("public discovery with the real shared live catalog cache", () => {
  it.each(["memory", "disk", "expired"])("keeps the proxy and public catalog contracts on a %s cache", async (mode) => {
    setConnection("cursor");
    // Cacheable public fixture: unlike proxy-model, big-pickle passes the
    // OpenCode free-catalog filter, so this exercises actual cache writes.
    globalThis.fetch.mockImplementation((url, options) => {
      if (isNoAuthOpenCodeCatalogRequest(url, options)) return json({ models: [{ id: "big-pickle" }] });
      throw new Error(`Unexpected direct fetch: ${url}`);
    });
    const started = Date.now();
    const cold = await buildModelsList(["llm"]);
    expect(cold.some((model) => model.id === "oc/big-pickle")).toBe(true);
    expectOnlyProxy({ allowNoAuthOpenCodeCatalog: true });
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8"));
    expect(persisted.entries.opencode.models).toEqual([expect.objectContaining({ id: "big-pickle" })]);
    expect(Object.keys(persisted.entries).some((key) => key.startsWith("cursor:"))).toBe(true);

    if (mode !== "memory") clearLiveModelsMemoryCache();
    if (mode === "expired") vi.spyOn(Date, "now").mockReturnValue(started + V1_MODELS_LIVE_CACHE_TTL_MS + 10000);
    vi.clearAllMocks();
    const next = await buildModelsList(["llm"]);
    expect(next.map((model) => model.id)).toEqual(cold.map((model) => model.id));
    if (mode === "expired") {
      // TTL expiry must re-enter both real resolvers with the original route.
      expectOnlyProxy({ allowNoAuthOpenCodeCatalog: true });
      expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);
    } else {
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(mocks.proxyFetch).not.toHaveBeenCalled();
    }
    expect(http2.connect).not.toHaveBeenCalled();
  });
});
