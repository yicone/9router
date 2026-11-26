import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSecureServer } from "node:http2";
import { createServer as createHttpServer } from "node:http";
import { connect } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import forge from "node-forge";

const exec = promisify(execFile);
const fetchModule = new URL("../../open-sse/utils/proxyFetch.js", import.meta.url).href;

// Read supported_groups from a complete TLS ClientHello record. The proxy
// fixture reproduces a middlebox that resets Node's default group list before
// TLS completes, while allowing the single X25519 group used by 9router.
function supportedGroups(record) {
  let offset = 5 + 4 + 2 + 32;
  offset += 1 + record[offset]; // session ID
  offset += 2 + record.readUInt16BE(offset); // cipher suites
  offset += 1 + record[offset]; // compression methods
  const end = offset + 2 + record.readUInt16BE(offset);
  offset += 2;
  while (offset < end) {
    const type = record.readUInt16BE(offset);
    const length = record.readUInt16BE(offset + 2);
    offset += 4;
    if (type === 10) {
      const groups = [];
      for (let i = offset + 2; i < offset + length; i += 2) {
        groups.push(record.readUInt16BE(i));
      }
      return groups;
    }
    offset += length;
  }
  return [];
}

describe("Gemini-style TLS reset through a CONNECT proxy", () => {
  let directory, certPath, upstream, proxy, targetUrl, proxyUrl;
  const sockets = new Set();
  const hellos = [];
  let httpRequests = 0;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "9router-proxy-tls-"));
    certPath = join(directory, "ca.pem");
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = "01";
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 86_400_000);
    const subject = [{ name: "commonName", value: "localhost" }];
    cert.setSubject(subject);
    cert.setIssuer(subject);
    cert.setExtensions([
      { name: "basicConstraints", cA: true },
      { name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }] },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    const pem = forge.pki.certificateToPem(cert);
    await writeFile(certPath, pem);

    upstream = createSecureServer({
      allowHTTP1: true,
      key: forge.pki.privateKeyToPem(keys.privateKey), cert: pem,
    }, (req, res) => {
      httpRequests++;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("x-test-http-version", req.httpVersion);
      res.end(JSON.stringify({ models: [] }));
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    targetUrl = `https://localhost:${upstream.address().port}/v1/models`;

    proxy = createHttpServer();
    proxy.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    proxy.on("connect", (_req, client, head) => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      let pending = head;
      function inspect(chunk) {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length < 5 || pending.length < 5 + pending.readUInt16BE(3)) return;
        client.removeListener("data", inspect);
        const groups = supportedGroups(pending);
        hellos.push(groups);
        if (groups.length !== 1 || groups[0] !== 29) {
          client.destroy();
          return;
        }
        const remote = connect(upstream.address().port, "127.0.0.1", () => {
          remote.write(pending);
          client.pipe(remote).pipe(client);
        });
        sockets.add(remote);
        remote.on("close", () => sockets.delete(remote));
        remote.on("error", () => client.destroy());
        client.on("close", () => remote.destroy());
      }
      client.on("data", inspect);
      if (head.length) inspect(Buffer.alloc(0));
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  }, 15_000);

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([upstream, proxy].filter(Boolean).map((server) =>
      new Promise((resolve) => server.close(resolve))));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  // A child process gives TLS a private trust store and isolates proxyFetch's
  // global fetch patch, import-time curve setting, and dispatcher caches.
  async function probe(mode, { curve, url = targetUrl } = {}) {
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: certPath };
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
      "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NINEROUTER_TLS_ECDH_CURVE"]) delete env[key];
    if (curve) env.NINEROUTER_TLS_ECDH_CURVE = curve;
    if (mode === "environment") env.HTTPS_PROXY = proxyUrl;
    const code = `
      try {
        const options = { strictTls: true, signal: AbortSignal.timeout(3000), allowH2: ${JSON.stringify(mode === "h2")} };
        let response;
        if (${JSON.stringify(mode)} === "default") {
          const { ProxyAgent, fetch } = await import("undici");
          response = await fetch(${JSON.stringify(url)}, { ...options,
            dispatcher: new ProxyAgent(${JSON.stringify(proxyUrl)}) });
        } else {
          const { proxyAwareFetch } = await import(${JSON.stringify(fetchModule)});
          response = await proxyAwareFetch(${JSON.stringify(url)}, options,
            ${JSON.stringify(mode === "environment" ? { strictProxy: true } : { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl, strictProxy: true })});
        }
        console.log(JSON.stringify({ status: response.status, body: await response.json(), ...(${JSON.stringify(mode === "h2")} ? { httpVersion: response.headers.get("x-test-http-version") } : {}) }));
      } catch (error) {
        console.log(JSON.stringify({ error: error.message, code: error.cause?.code }));
      }
      process.exit(0);
    `;
    const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", code], {
      cwd: new URL("../../", import.meta.url), env, timeout: 6000,
    });
    return JSON.parse(stdout.trim());
  }

  it("reproduces the pre-fix reset before any HTTP request is sent", async () => {
    const before = httpRequests;
    expect(await probe("default")).toMatchObject({ code: "ECONNRESET" });
    expect(httpRequests).toBe(before);
    expect(hellos.at(-1)).not.toEqual([29]);
  });

  it.each(["connection", "environment"])("completes verified TLS using the %s proxy path", async (mode) => {
    expect(await probe(mode)).toEqual({ status: 200, body: { models: [] } });
    expect(hellos.at(-1)).toEqual([29]);
  });

  it("negotiates HTTP/2 inside the proxy tunnel for native h2-only catalogs", async () => {
    expect(await probe("h2")).toEqual({ status: 200, body: { models: [] }, httpVersion: "2.0" });
    expect(hellos.at(-1)).toEqual([29]);
  });

  it("honors the explicit curve override and fails through the strict proxy without a direct replay", async () => {
    const before = httpRequests;
    expect(await probe("connection", { curve: "P-256" })).toHaveProperty("error");
    expect(hellos.at(-1)).toEqual([23]);
    expect(httpRequests).toBe(before);
  });

  it("still rejects a trusted certificate for the wrong hostname", async () => {
    const before = httpRequests;
    const result = await probe("connection", { url: targetUrl.replace("localhost", "127.0.0.1") });
    expect(result.error).toMatch(/Proxy required but failed.*fetch failed/);
    expect(hellos.at(-1)).toEqual([29]);
    expect(httpRequests).toBe(before);
  });
});
