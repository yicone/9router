// Regression supplied by Hermes, comment 01a21ade-d903-74c4-84d9-a0ea9ca8abe4.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());
const mocks = vi.hoisted(() => ({ proxy: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxy }));
it("Kiro catalog 401 refresh must not use global fetch to resolve profile ARN", async () => {
  const direct = vi.fn(async () => Response.json({ profiles: [{ arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/reviewer" }] }));
  vi.stubGlobal("fetch", direct);
  mocks.proxy.mockImplementation(async (url) => Response.json(String(url).includes("ListAvailableProfiles")
    ? { profiles: [{ arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/reviewer" }] }
    : { accessToken: "synthetic-refreshed", expiresIn: 3600 }));
  const { resolveKiroModels } = await import("../../open-sse/services/kiroModels.js");
  const fetchFn = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 401 })).mockResolvedValueOnce(Response.json({ models: [] }));
  await resolveKiroModels({ accessToken: "synthetic-original", refreshToken: "review-unique-synthetic-refresh", providerSpecificData: {} }, { forceRefresh: true, fetchFn, proxyOptions: { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890", strictProxy: true } });
  expect(direct).not.toHaveBeenCalled();
  expect(mocks.proxy).toHaveBeenCalledWith(expect.stringContaining("ListAvailableProfiles"), expect.any(Object), expect.objectContaining({ connectionProxyUrl: "http://127.0.0.1:7890", strictProxy: true }));
  expect(fetchFn).toHaveBeenCalledTimes(2);
  vi.unstubAllGlobals();
});

const proxyOptions = { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890", strictProxy: true };
const profileArn = "arn:aws:codewhisperer:us-east-1:000000000000:profile/test";
let sequence = 0;
describe("Kiro catalog refresh and profile lookup share one proxy", () => {
  it.each(["social", "idc"])("keeps all four %s refresh steps on the proxy with no fetchFn override", async (authMethod) => {
    const direct = vi.fn(() => { throw new Error("Unexpected direct transport"); });
    vi.stubGlobal("fetch", direct);
    let catalogs = 0;
    mocks.proxy.mockImplementation(async (url) => {
      if (String(url).includes("ListAvailableModels")) {
        return ++catalogs === 1 ? Response.json({}, { status: 401 }) : Response.json({ models: [{ modelId: "claude-proxied", modelName: "Proxied" }] });
      }
      return Response.json(String(url).includes("ListAvailableProfiles")
        ? { profiles: [{ arn: profileArn }] }
        : { accessToken: "synthetic-refreshed", expiresIn: 3600 });
    });
    const { resolveKiroModels } = await import("../../open-sse/services/kiroModels.js");
    const onCredentialsRefreshed = vi.fn();
    const result = await resolveKiroModels({ accessToken: "synthetic-original", refreshToken: `profile-${++sequence}`, providerSpecificData: authMethod === "idc"
      ? { authMethod, clientId: "synthetic-client", clientSecret: "synthetic-secret", region: "us-east-1" } : {} },
    { forceRefresh: true, proxyOptions, onCredentialsRefreshed });
    expect(result.models.length).toBeGreaterThan(0);
    expect(mocks.proxy.mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringContaining("ListAvailableModels"), expect.stringContaining(authMethod === "idc" ? "oidc." : "refreshToken"),
      expect.stringContaining("ListAvailableProfiles"), expect.stringContaining("ListAvailableModels"),
    ]);
    for (const [, , proxy] of mocks.proxy.mock.calls) expect(proxy).toBe(proxyOptions);
    expect(new URL(mocks.proxy.mock.calls[3][0]).searchParams.get("profileArn")).toBe(profileArn);
    expect(onCredentialsRefreshed).toHaveBeenCalledWith(expect.objectContaining({ providerSpecificData: { profileArn } }));
    expect(direct).not.toHaveBeenCalled();
  });

  it.each(["stored", "refresh-response"])("skips profile traffic when the ARN is already %s", async (source) => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected direct transport"); }));
    mocks.proxy.mockImplementation(async () => Response.json({ accessToken: "synthetic-refreshed", expiresIn: 3600,
      ...(source === "refresh-response" ? { profileArn } : {}) }));
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh.js");
    await refreshKiroToken(`known-profile-${++sequence}`, source === "stored" ? { profileArn } : {}, null, proxyOptions);
    expect(mocks.proxy).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("does not fall back to global fetch if the proxied profile lookup fails", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected direct transport"); }));
    mocks.proxy.mockImplementation(async (url) => {
      if (String(url).includes("ListAvailableProfiles")) throw new Error("proxy unavailable");
      return Response.json({ accessToken: "synthetic-refreshed", expiresIn: 3600 });
    });
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh.js");
    expect(await refreshKiroToken(`failed-profile-${++sequence}`, {}, null, proxyOptions)).toMatchObject({ accessToken: "synthetic-refreshed" });
    expect(mocks.proxy).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
