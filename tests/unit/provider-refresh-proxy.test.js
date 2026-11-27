import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

const mocks = vi.hoisted(() => ({ proxy: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxy }));
vi.mock("../../open-sse/config/providers.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual,
    PROVIDERS: { ...actual.PROVIDERS,
      "synthetic-fallback": { refreshUrl: "https://auth.example/token", clientId: "synthetic-client" },
    },
    PROVIDER_OAUTH: { ...actual.PROVIDER_OAUTH,
      trae: { ...actual.PROVIDER_OAUTH.trae, exchangeTokenUrl: "https://auth.trae.example/token" },
    },
  };
});
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: vi.fn(), updateProviderConnection: vi.fn() }));

const { refreshTokenByProvider, getAccessToken } = await import("../../open-sse/services/tokenRefresh.js");
const proxyOptions = { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890", strictProxy: true };
let sequence = 0;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected direct refresh"); }));
  mocks.proxy.mockImplementation(async (url) => Response.json(String(url).includes("openid-configuration")
    ? { authorization_endpoint: "https://auth.x.ai/authorize", token_endpoint: "https://auth.x.ai/token" }
    : { access_token: "synthetic-access", refresh_token: "synthetic-rotation", expires_in: 3600,
      accessToken: "synthetic-access", refreshToken: "synthetic-rotation", expiresIn: 3600,
      token: "synthetic-copilot", expires_at: 4000000000, code: 0,
      data: { accessToken: "synthetic-access", refreshToken: "synthetic-rotation", expiresIn: 3600 },
      Result: { AccessToken: "synthetic-access", RefreshToken: "synthetic-rotation", ExpiresAt: 4000000000 },
    }));
});
afterEach(() => vi.unstubAllGlobals());
function expectProxyOnly() {
  expect(mocks.proxy).toHaveBeenCalled();
  for (const [, , options] of mocks.proxy.mock.calls) expect(options).toBe(proxyOptions);
  expect(globalThis.fetch).not.toHaveBeenCalled();
}

describe("all refresh dispatch branches retain an explicit proxy context", () => {
  it.each(["gemini-cli", "antigravity", "claude", "codex", "iflow", "github", "kiro", "xai", "grok-cli", "gcli",
    "codebuddy-cn", "codebuddy-intl", "trae", "cline", "clinepass", "kimi", "kimi-coding",
    "minimax-code", "minimax-code-global", "nous", "synthetic-fallback"])("refreshes %s without direct fetch", async (provider) => {
    const result = await refreshTokenByProvider(provider, { refreshToken: `synthetic-${provider}-${++sequence}`,
      providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/test" } }, null, proxyOptions);
    expect(result).toBeTruthy();
    expectProxyOnly();
  });

  it.each(["gemini", "claude", "kiro"])("also retains the proxy in getAccessToken for %s", async (provider) => {
    expect(await getAccessToken(provider, { refreshToken: `get-access-${++sequence}`, providerSpecificData: {
      profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/test",
    } }, null, proxyOptions)).toBeTruthy();
    expectProxyOnly();
  });

  it.each(["zed", "windsurf"])("keeps the no-network %s refresh branch", async (provider) => {
    expect(await refreshTokenByProvider(provider, { refreshToken: `no-op-${provider}` }, null, proxyOptions)).toBeNull();
    expect(mocks.proxy).not.toHaveBeenCalled(); expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("retains the proxy when minting a Vertex service-account token", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const { refreshVertexToken } = await import("../../open-sse/services/tokenRefresh.js");
    expect(await refreshVertexToken({ client_email: "synthetic@example.invalid",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }, null, proxyOptions)).toMatchObject({ accessToken: "synthetic-access" });
    expectProxyOnly();
  });
});

describe("application refresh wrappers retain their supplied proxy context", () => {
  it.each(["refreshKiroToken", "refreshClaudeOAuthToken", "refreshIflowToken", "refreshGitHubToken",
    "refreshCopilotToken", "refreshNousToken"])("forwards proxy options in %s", async (name) => {
    const app = await import("../../src/sse/services/tokenRefresh.js");
    const token = `app-wrapper-${name}-${++sequence}`;
    if (name === "refreshKiroToken") {
      await app[name](token, { profileArn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/test" }, proxyOptions);
    } else {
      await app[name](token, proxyOptions);
    }
    expectProxyOnly();
  });
});
