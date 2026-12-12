import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { connect } from "node:net";

const pool = vi.hoisted(() => vi.fn());
vi.mock("@/models", () => ({ getProxyPoolById: pool }));
const { createProviderFetch } = await import("../../src/lib/network/providerFetch.js");
const { testProxyUrl } = await import("../../src/lib/network/proxyTest.js");

describe("provider probe transport with real sockets", () => {
  let target, proxy, targetUrl, proxyUrl;
  let requests = 0, tunnels = 0, refuse = false;
  const sockets = new Set();
  function track(socket) {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  }
  beforeAll(async () => {
    target = createServer((_req, res) => { requests++; res.setHeader("Connection", "close"); res.end("models-ok"); });
    proxy = createServer();
    target.on("connection", track);
    proxy.on("connection", track);
    proxy.on("connect", (_req, client, head) => {
      tunnels++;
      if (refuse) { client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"); return; }
      const remote = connect(target.address().port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) remote.write(head);
        client.pipe(remote).pipe(client);
      });
      track(remote);
      client.on("close", () => remote.destroy());
      remote.on("error", () => client.destroy());
    });
    await Promise.all([target, proxy].map((s) => new Promise((resolve) => s.listen(0, "127.0.0.1", resolve))));
    targetUrl = `http://127.0.0.1:${target.address().port}/models`;
    proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  });
  beforeEach(() => {
    requests = tunnels = 0; refuse = false; pool.mockReset();
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) vi.stubEnv(name, "");
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([target, proxy].map((s) => new Promise((resolve) => s.close(resolve))));
  });
  it("sends the request through CONNECT for a legacy connection proxy", async () => {
    const fetchFn = await createProviderFetch({ connectionProxyEnabled: true, connectionProxyUrl: proxyUrl });
    expect(await (await fetchFn(targetUrl)).text()).toBe("models-ok");
    expect(tunnels).toBe(1); expect(requests).toBe(1);
  });
  it("never retries directly after a proxy rejects CONNECT", async () => {
    refuse = true;
    const fetchFn = await createProviderFetch({ connectionProxyEnabled: true, connectionProxyUrl: proxyUrl });
    await expect(fetchFn(targetUrl)).rejects.toThrow(/Proxy required/);
    expect(tunnels).toBe(1); expect(requests).toBe(0);
  });
  it("routes the connection-test preflight through its own proxy agent", async () => {
    expect(await testProxyUrl({ proxyUrl, testUrl: targetUrl })).toMatchObject({ ok: true, status: 200 });
    expect(tunnels).toBe(1); expect(requests).toBe(1);
  });
  it("uses a selected pool instead of the legacy address", async () => {
    pool.mockResolvedValue({ isActive: true, proxyUrl });
    const fetchFn = await createProviderFetch({ proxyPoolId: "pool", connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:1" });
    expect(await (await fetchFn(targetUrl)).text()).toBe("models-ok");
    expect(tunnels).toBe(1);
  });
  it("refuses a missing pool and an empty enabled proxy without opening a socket", async () => {
    pool.mockResolvedValue(null);
    for (const config of [{ proxyPoolId: "missing" }, { connectionProxyEnabled: true }]) {
      const fetchFn = await createProviderFetch(config);
      await expect(fetchFn(targetUrl)).rejects.toThrow(/Proxy required/);
    }
    expect(tunnels).toBe(0); expect(requests).toBe(0);
  });
  it("propagates a caller's abort without contacting the target", async () => {
    const fetchFn = await createProviderFetch({ connectionProxyEnabled: true, connectionProxyUrl: proxyUrl });
    const controller = new AbortController(); controller.abort();
    await expect(fetchFn(targetUrl, { signal: controller.signal })).rejects.toThrow();
    expect(requests).toBe(0);
  });
  it("fails closed when pool resolution throws", async () => {
    pool.mockRejectedValue(new Error("pool read failed"));
    await expect(createProviderFetch({ proxyPoolId: "broken" })).rejects.toThrow(/resolve connection proxy/);
    expect(tunnels).toBe(0); expect(requests).toBe(0);
  });
  it("retains direct access when no connection proxy is configured", async () => {
    const fetchFn = await createProviderFetch({});
    expect(await (await fetchFn(targetUrl)).text()).toBe("models-ok");
    expect(tunnels).toBe(0); expect(requests).toBe(1);
  });
  it("sends relay-only context to the relay URL with target headers and no target socket", async () => {
    let received;
    const relay = createServer((req, res) => {
      received = { url: req.url, target: req.headers["x-relay-target"], path: req.headers["x-relay-path"] };
      res.setHeader("Connection", "close"); res.end("relay-ok");
    });
    await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
    try {
      const scoped = await createProviderFetch({ vercelRelayUrl: `http://127.0.0.1:${relay.address().port}/relay` });
      expect(await (await scoped(targetUrl + "?list=1")).text()).toBe("relay-ok");
      expect(received).toEqual({ url: "/relay", target: new URL(targetUrl).origin, path: "/models?list=1" });
      expect(requests).toBe(0); expect(tunnels).toBe(0);
    } finally {
      await new Promise((resolve) => relay.close(resolve));
    }
  });

});
