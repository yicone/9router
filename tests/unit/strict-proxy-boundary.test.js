import { afterEach, beforeEach, expect, it, vi } from "vitest";
const s = vi.hoisted(() => ({ dns: vi.fn(), connect: vi.fn(), request: vi.fn(), fetch: vi.fn(), version: vi.fn() }));
vi.mock("dns", () => ({ Resolver: class { setServers() {} resolve4(host, cb) { s.dns(host); cb(null, ["127.0.0.1"]); } } }));
vi.mock("net", () => ({ default: { Socket: class { connect(...args) { s.connect(...args.slice(0, 2)); throw new Error("direct socket blocked"); } on() {} } } }));
vi.mock("https", () => ({ default: { request: s.request } }));
vi.mock("undici", () => ({ fetch: s.fetch, Agent: class {}, ProxyAgent: class { constructor(config) { this.config = config; } } }));
vi.mock("../../open-sse/utils/claudeCliVersion.js", () => ({ ensureClaudeCliVersion: s.version, applyClaudeCliVersion: (h) => h }));
const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
const hosts = ["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "api.individual.githubcopilot.com", "q.us-east-1.amazonaws.com", "codewhisperer.us-east-1.amazonaws.com", "api2.cursor.sh", "fixture.invalid"];
beforeEach(() => {
  vi.clearAllMocks(); resetDirectDispatchersForTests();
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) vi.stubEnv(key, "");
  s.fetch.mockReset().mockResolvedValue(Response.json({ ok: true }));
});
afterEach(() => vi.unstubAllEnvs());
function noDirect() { expect(s.dns).not.toHaveBeenCalled(); expect(s.connect).not.toHaveBeenCalled(); expect(s.request).not.toHaveBeenCalled(); }
it.each(hosts)("strict missing pool refuses %s before any transport or version refresh", async (host) => {
  const adapter = vi.fn(); adapter.proxyCapable = true;
  await expect(proxyAwareFetch(`https://${host}/models`, { directFetch: adapter, headers: { "User-Agent": "claude-cli/1.0.0" } }, { proxyPoolId: "missing", strictProxy: true })).rejects.toThrow(/Proxy required but none resolved/);
  noDirect(); expect(s.fetch).not.toHaveBeenCalled(); expect(adapter).not.toHaveBeenCalled(); expect(s.version).not.toHaveBeenCalled();
});
it.each([
  { enabled: true, url: "" },
  { connectionProxyEnabled: true, connectionProxyUrl: "" },
  { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890", connectionNoProxy: "*" },
  { proxyPoolId: "missing" },
])("strict unresolved configuration %j refuses before DNS bypass", async (config) => {
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:7890"); vi.stubEnv("NO_PROXY", "*");
  await expect(proxyAwareFetch("https://cloudcode-pa.googleapis.com/models", {}, { ...config, strictProxy: true })).rejects.toThrow(/none resolved/);
  noDirect(); expect(s.fetch).not.toHaveBeenCalled();
});
it("strict proxy transport failure never attempts DNS bypass or a direct dispatcher", async () => {
  s.fetch.mockRejectedValue(new Error("synthetic CONNECT failure"));
  await expect(proxyAwareFetch("https://cloudcode-pa.googleapis.com/models", {}, { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890", strictProxy: true })).rejects.toThrow(/Proxy required but failed/);
  expect(s.fetch).toHaveBeenCalledTimes(1);
  expect(s.fetch.mock.calls[0][1].dispatcher.config.uri).toBe("http://127.0.0.1:7890");
  noDirect();
});
it("strict adapter failure never falls back to another transport", async () => {
  const adapter = vi.fn().mockRejectedValue(new Error("synthetic adapter failure")); adapter.proxyCapable = true;
  await expect(proxyAwareFetch("https://cloudcode-pa.googleapis.com/models", { directFetch: adapter }, { enabled: true, url: "http://127.0.0.1:7890", strictProxy: true })).rejects.toThrow(/Proxy required but failed/);
  noDirect(); expect(s.fetch).not.toHaveBeenCalled(); expect(adapter).toHaveBeenCalledTimes(1);
});
it("an environment proxy can satisfy strict routing when it resolves", async () => {
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:7890");
  await proxyAwareFetch("https://cloudcode-pa.googleapis.com/models", {}, { proxyPoolId: "missing", strictProxy: true });
  noDirect(); expect(s.fetch).toHaveBeenCalledTimes(1); expect(s.fetch.mock.calls[0][1].dispatcher.config.uri).toContain("127.0.0.1:7890");
});
it("strict with no proxy intent preserves the direct adapter contract", async () => {
  const adapter = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  await proxyAwareFetch("https://fixture.invalid/models", { directFetch: adapter }, { strictProxy: true });
  expect(adapter).toHaveBeenCalledTimes(1); noDirect(); expect(s.fetch).not.toHaveBeenCalled();
});
