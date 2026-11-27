import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

const proxy = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxy }));
const { getExecutor } = await import("../../open-sse/executors/index.js");
const options = { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890", strictProxy: true };
let sequence = 0;
beforeEach(() => {
  proxy.mockReset().mockImplementation(async () => Response.json({ access_token: "synthetic-new", accessToken: "synthetic-new", expires_in: 3600, expiresIn: 3600 }));
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected direct transport"); }));
});
afterEach(() => vi.unstubAllGlobals());
function expectProxy() {
  expect(proxy).toHaveBeenCalled();
  for (const [, , p] of proxy.mock.calls) expect(p).toBe(options);
  expect(globalThis.fetch).not.toHaveBeenCalled();
}
describe("executor refresh implementations", () => {
  it.each(["codex", "gemini-cli", "antigravity", "kiro", "minimax-code", "minimax-code-global"])("preserves the context passed to %s refreshCredentials", async (provider) => {
    const result = await getExecutor(provider).refreshCredentials({ authType: "oauth", refreshToken: `synthetic-${++sequence}`,
      providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/test" } }, null, options);
    expect(result.accessToken).toBe("synthetic-new");
    expectProxy();
  });

  it("keeps Vertex SA minting and refreshCredentials proxied", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sa = { type: "service_account", client_email: `synthetic-${++sequence}@example.invalid`, project_id: "synthetic-project",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };
    const credentials = { apiKey: JSON.stringify(sa) };
    const result = await getExecutor("vertex").execute({ model: "gemini-2.5-flash", body: { contents: [] }, stream: false, credentials, proxyOptions: options });
    await result.response.arrayBuffer();
    expect(proxy).toHaveBeenCalledTimes(2);
    expect(await getExecutor("vertex").refreshCredentials(credentials, null, options)).toMatchObject({ accessToken: "synthetic-new" });
    expectProxy();
  });

  it("keeps Vertex ADC refresh on the same route as the upstream request", async () => {
    const credentials = { apiKey: JSON.stringify({ type: "authorized_user", client_id: "synthetic-client", client_secret: "synthetic-secret",
      refresh_token: `synthetic-adc-${++sequence}`, quota_project_id: "synthetic-project" }) };
    const result = await getExecutor("vertex").execute({ model: "gemini-2.5-flash", body: { contents: [] }, stream: false, credentials, proxyOptions: options });
    await result.response.arrayBuffer();
    expect(proxy).toHaveBeenCalledTimes(2);
    expect(proxy.mock.calls[0][0]).toBe("https://oauth2.googleapis.com/token");
    expectProxy();
  });

  it("keeps the Vertex partner project probe on the connection proxy", async () => {
    proxy.mockResolvedValueOnce(Response.json({ error: { message: "Missing permission for projects/synthetic-project/locations/global" } }))
      .mockResolvedValueOnce(Response.json({ choices: [] }));
    const result = await getExecutor("vertex-partner").execute({ model: "synthetic-model", body: {}, stream: false,
      credentials: { apiKey: `synthetic-api-key-${++sequence}` }, proxyOptions: options });
    await result.response.arrayBuffer();
    expect(proxy).toHaveBeenCalledTimes(2); expectProxy();
  });
});
