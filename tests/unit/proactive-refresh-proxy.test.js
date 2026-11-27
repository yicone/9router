// Reproduction from Hermes, comment 01a21b37-03ed-74ba-9be2-6cb677a48592.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const state = vi.hoisted(() => ({ proxy: vi.fn(), read: vi.fn(), write: vi.fn(), pool: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: state.proxy }));
vi.mock("../../src/lib/localDb.js", () => ({ getProviderConnectionById: state.read, updateProviderConnection: state.write }));
vi.mock("@/models", () => ({ getProxyPoolById: state.pool }));
beforeEach(() => {
  vi.clearAllMocks();
  state.read.mockResolvedValue(null); state.write.mockResolvedValue({}); state.pool.mockResolvedValue(null);
  state.proxy.mockReset().mockImplementation(async (url) => Response.json(String(url).includes("copilot_internal")
    ? { token: "synthetic-copilot", expires_at: 4000000000 }
    : { access_token: `synthetic-new-${sequence}`, expires_in: 3600 }));
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected direct fetch"); }));
  vi.stubEnv("EAGER_PROJECT_ID_REFRESH", "false");
});

const proxyUrl = "http://127.0.0.1:7890";
let sequence = 0;
function credentials(provider = "codex", data = {}) {
  const id = `proactive-${++sequence}`;
  return { id, provider, isActive: true, authType: "oauth", accessToken: `synthetic-access-${id}`,
    refreshToken: `synthetic-refresh-${id}`, expiresAt: "2020-01-01T00:00:00Z",
    providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl, ...data } };
}
function expectProxied(url = proxyUrl) {
  expect(state.proxy).toHaveBeenCalled();
  for (const [, , options] of state.proxy.mock.calls) expect(options).toMatchObject({ connectionProxyEnabled: true, connectionProxyUrl: url, strictProxy: true });
  expect(globalThis.fetch).not.toHaveBeenCalled();
}

describe("real proactive and background refresh entry points", () => {
  it("routes the default background scheduler refresh through the connection proxy", async () => {
    const { runBackgroundTokenRefreshTick } = await import("../../src/sse/services/backgroundTokenRefresh.js");
    const conn = credentials();
    await runBackgroundTokenRefreshTick({ loadConnections: async () => [conn], sleep: async () => {} });
    expectProxied();
    expect(state.write).toHaveBeenCalledWith(conn.id, expect.objectContaining({ accessToken: expect.stringMatching(/^synthetic-new-/) }));
  });

  it.each(["pool", "resolved-pool-alias", "empty-original-pool"])("resolves %s before proactive refresh", async (kind) => {
    state.pool.mockResolvedValue({ isActive: true, proxyUrl: "http://127.0.0.1:8899" });
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("codex", credentials("codex", kind === "pool" ? { proxyPoolId: "pool-1" } : { connectionProxyPoolId: "pool-1", ...(kind === "empty-original-pool" ? { proxyPoolId: "" } : {}) }), { force: true });
    expect(state.pool).toHaveBeenCalledWith("pool-1");
    expectProxied("http://127.0.0.1:8899");
  });

  it("resolves relay pools for refresh rather than dropping the relay configuration", async () => {
    state.pool.mockResolvedValue({ isActive: true, type: "vercel", proxyUrl: "https://relay.example" });
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("codex", credentials("codex", { proxyPoolId: "relay-1" }), { force: true });
    expect(state.proxy.mock.calls[0][2]).toMatchObject({ vercelRelayUrl: "https://relay.example", strictProxy: true });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("uses current DB proxy settings even when tokens did not rotate", async () => {
    const conn = credentials();
    state.read.mockResolvedValue({ ...conn, providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:8898" } });
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("codex", conn, { force: true });
    expectProxied("http://127.0.0.1:8898");
  });

  it("does not let an empty explicit proxy object disable the saved connection proxy", async () => {
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("codex", credentials(), { force: true, proxyOptions: {} });
    expectProxied();
  });

  it("does not contact a provider or persist credentials if proxy resolution fails", async () => {
    state.pool.mockRejectedValue(new Error("synthetic pool error"));
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await expect(checkAndRefreshToken("codex", credentials("codex", { proxyPoolId: "broken" }), { force: true })).rejects.toThrow(/resolve connection proxy/);
    expect(state.proxy).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled(); expect(state.write).not.toHaveBeenCalled();
  });

  it("does not refresh if the latest connection configuration cannot be read", async () => {
    state.read.mockRejectedValue(new Error("synthetic database error"));
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await expect(checkAndRefreshToken("codex", credentials(), { force: true })).rejects.toThrow(/database error/);
    expect(state.proxy).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled(); expect(state.write).not.toHaveBeenCalled();
  });

  it("never retries directly when the proxied refresh fails", async () => {
    state.proxy.mockRejectedValue(new Error("synthetic proxy error"));
    const conn = credentials();
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    expect((await checkAndRefreshToken("codex", conn, { force: true })).accessToken).toBe(conn.accessToken);
    expectProxied(); expect(state.write).not.toHaveBeenCalled();
  });

  it("does not resolve pools or make network calls when no refresh is due", async () => {
    const conn = credentials("codex", { proxyPoolId: "unused" }); conn.expiresAt = "2099-01-01T00:00:00Z"; conn.lastRefreshAt = new Date().toISOString();
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("codex", conn);
    expect(state.pool).not.toHaveBeenCalled(); expect(state.proxy).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("retains unconfigured direct refresh behavior", async () => {
    const conn = credentials(); conn.providerSpecificData = {};
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ access_token: "synthetic-direct-token", expires_in: 3600 })));
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("codex", conn, { force: true });
    expect(state.proxy).not.toHaveBeenCalled(); expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("other refresh entry chains", () => {
  it.each([false, true])("keeps GitHub OAuth expiry=%s and Copilot refresh on the same proxy", async (expired) => {
    const conn = credentials("github"); if (!expired) conn.expiresAt = "2099-01-01T00:00:00Z";
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    expect((await checkAndRefreshToken("github", conn)).copilotToken).toBe("synthetic-copilot");
    expect(state.proxy).toHaveBeenCalledTimes(expired ? 2 : 1);
    expectProxied();
  });

  it("routes the combined GitHub/Copilot helper through the configured connection", async () => {
    const { refreshGitHubAndCopilotTokens } = await import("../../src/sse/services/tokenRefresh.js");
    await refreshGitHubAndCopilotTokens(credentials("github"));
    expect(state.proxy).toHaveBeenCalledTimes(2); expectProxied();
  });

  it.each(["getAccessToken", "refreshTokenByProvider", "refreshAccessToken"])("resolves connection proxy in the full-credential %s wrapper", async (name) => {
    const app = await import("../../src/sse/services/tokenRefresh.js"); const conn = credentials("claude");
    if (name === "refreshAccessToken") await app[name]("claude", conn.refreshToken, conn);
    else await app[name]("claude", conn);
    expectProxied();
  });

  it("retains per-connection routes through bulk token refresh", async () => {
    const { getAllAccessTokens } = await import("../../src/sse/services/tokenRefresh.js");
    const a = credentials("codex"); const b = credentials("claude", { connectionProxyUrl: "http://127.0.0.1:8897" });
    expect(Object.keys(await getAllAccessTokens({ connections: [a, b] }))).toEqual(["codex", "claude"]);
    expect(state.proxy.mock.calls.map(([, , p]) => p.connectionProxyUrl)).toEqual([proxyUrl, "http://127.0.0.1:8897"]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("retains the proxy on eager project lookup after Google token refresh", async () => {
    vi.stubEnv("EAGER_PROJECT_ID_REFRESH", "true");
    state.proxy.mockImplementation(async (url) => Response.json(String(url).includes("loadCodeAssist")
      ? { cloudaicompanionProject: "synthetic-project" } : { access_token: "synthetic-google", expires_in: 3600 }));
    const conn = credentials("gemini-cli");
    const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
    await checkAndRefreshToken("gemini-cli", conn, { force: true });
    await vi.waitFor(() => expect(state.write).toHaveBeenCalledWith(conn.id, { projectId: "synthetic-project" }));
    expect(state.proxy).toHaveBeenCalledTimes(2); expectProxied();
  });

  it("retains the proxy through project lookup and onboarding fallback", async () => {
    state.proxy.mockResolvedValueOnce(Response.json({ allowedTiers: [{ id: "synthetic-tier", isDefault: true }] }))
      .mockResolvedValueOnce(Response.json({ done: true, response: { cloudaicompanionProject: "synthetic-onboard-project" } }));
    const { getProjectIdForConnection } = await import("../../open-sse/services/projectId.js");
    expect(await getProjectIdForConnection(`project-${++sequence}`, "synthetic-token", "gemini-cli",
      { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl, strictProxy: true })).toBe("synthetic-onboard-project");
    expect(state.proxy).toHaveBeenCalledTimes(2); expectProxied();
  });
});
it("proactive refresh must honor configured connection proxy", async () => {
  const direct = vi.fn(async () => Response.json({ access_token: `synthetic-new-${sequence}`, expires_in: 3600 }));
  vi.stubGlobal("fetch", direct);
  state.proxy.mockResolvedValue(Response.json({ access_token: "synthetic-new-token", expires_in: 3600 }));
  const { checkAndRefreshToken } = await import("../../src/sse/services/tokenRefresh.js");
  await checkAndRefreshToken("codex", { accessToken: "synthetic-old", refreshToken: "synthetic-proactive-review-unique", expiresAt: "2020-01-01T00:00:00Z", providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890" } }, { force: true });
  expect(direct).not.toHaveBeenCalled();
  expect(state.proxy).toHaveBeenCalled();
  vi.unstubAllGlobals();
});
