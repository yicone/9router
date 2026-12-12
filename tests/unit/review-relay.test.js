// Hermes reproduction, ACM-1060 comment 01a234af-f533-7356-90e6-768661dd1c21.
const state = vi.hoisted(() => ({ proxy: vi.fn(), direct: vi.fn() }));
vi.mock('open-sse/utils/proxyFetch.js', () => ({ proxyAwareFetch: state.proxy }));
afterEach(() => vi.unstubAllGlobals());
it('explicit relay must survive provider proxy resolution and reach transport', async () => {
  vi.stubGlobal('fetch', state.direct.mockResolvedValue(Response.json({ models: [] })));
  state.proxy.mockResolvedValue(Response.json({ models: [] }));
  const { createProviderFetch } = await import('@/lib/network/providerFetch.js');
  const scoped = await createProviderFetch({ vercelRelayUrl: 'https://relay.fixture.invalid/' });
  await scoped('https://provider.fixture.invalid/models');
  expect(state.direct).not.toHaveBeenCalled();
  expect(state.proxy).toHaveBeenCalledWith('https://provider.fixture.invalid/models', expect.anything(), expect.objectContaining({ vercelRelayUrl: 'https://relay.fixture.invalid/', strictProxy: true }));
});

const pool = vi.hoisted(() => vi.fn());
vi.mock("@/models", () => ({ getProxyPoolById: pool }));
it.each([
  { vercelRelayUrl: "  https://relay.fixture.invalid/  " },
  { vercelRelayUrl: "https://relay.fixture.invalid/", connectionProxyEnabled: true, connectionProxyUrl: "http://unused.invalid:7890" },
  { vercelRelayUrl: "https://relay.fixture.invalid/", proxyPoolId: "__none__" },
])("normalizes relay context and keeps it through repeated resolution: %j", async (config) => {
  const { resolveProviderProxyOptions } = await import("@/lib/network/providerFetch.js");
  const resolved = await resolveProviderProxyOptions(config);
  expect(resolved).toMatchObject({ source: "relay", vercelRelayUrl: "https://relay.fixture.invalid/", strictProxy: true, connectionProxyEnabled: false });
  expect(await resolveProviderProxyOptions(resolved)).toMatchObject(resolved);
});
it("valid selected pool takes priority over an explicit relay", async () => {
  pool.mockResolvedValue({ isActive: true, proxyUrl: "http://pool.fixture.invalid:7890" });
  const { resolveProviderProxyOptions } = await import("@/lib/network/providerFetch.js");
  const resolved = await resolveProviderProxyOptions({ proxyPoolId: "pool", vercelRelayUrl: "https://relay.fixture.invalid/" });
  expect(resolved.connectionProxyUrl).toBe("http://pool.fixture.invalid:7890");
  expect(resolved.vercelRelayUrl).toBeUndefined();
});
it("relay context does not swallow a pool lookup error", async () => {
  pool.mockRejectedValue(new Error("synthetic lookup failure"));
  const { resolveProviderProxyOptions } = await import("@/lib/network/providerFetch.js");
  await expect(resolveProviderProxyOptions({ proxyPoolId: "broken", vercelRelayUrl: "https://relay.fixture.invalid/" })).rejects.toThrow(/resolve connection proxy/);
});
it("relay transport failure does not retry with global fetch", async () => {
  vi.stubGlobal("fetch", state.direct.mockReset());
  state.proxy.mockReset().mockRejectedValue(new Error("synthetic relay failure"));
  const { createProviderFetch } = await import("@/lib/network/providerFetch.js");
  const scoped = await createProviderFetch({ vercelRelayUrl: "https://relay.fixture.invalid/" });
  await expect(scoped("https://provider.fixture.invalid/models")).rejects.toThrow(/relay failure/);
  expect(state.proxy).toHaveBeenCalledTimes(1);
  expect(state.direct).not.toHaveBeenCalled();
});
