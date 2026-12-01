// Hermes reproduction: 01a21bc8-98df-7d14-8ecf-278956cbe83e,
// review-image.test.js / review-image.config.mjs. Relative imports and the shared
// tests config replace machine-specific paths. Transport fixtures now answer
// follow-up requests too, and success assertions prevent false passes on errors.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ proxy: vi.fn(), refresh: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: state.proxy }));
vi.mock("../../open-sse/handlers/imageProviders/_base.js", async (original) => ({ ...await original(), sleep: async () => {} }));
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => ({ noAuth: false, refreshCredentials: state.refresh }) }));
const { handleImageGenerationCore } = await import("../../open-sse/handlers/imageGenerationCore.js");
const source = "https://fixture.invalid/source.png";
const mask = "https://fixture.invalid/mask.png";
const statusUrl = "https://fixture.invalid/status";
const responseUrl = "https://fixture.invalid/response";
const pollingUrl = "https://fixture.invalid/poll";
const imageUrl = "https://fixture.invalid/output.png";
const proxyData = { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:7890" };
function request(provider, body = {}, model = "test") {
  return { body: { prompt: "synthetic", ...body }, modelInfo: { provider, model }, credentials: {
    apiKey: "synthetic", providerSpecificData: { accountId: "synthetic", ...proxyData },
  } };
}
function expectProxy() {
  expect(state.proxy).toHaveBeenCalled();
  for (const [, , options] of state.proxy.mock.calls) expect(options).toMatchObject({ ...proxyData, strictProxy: true });
  expect(globalThis.fetch).not.toHaveBeenCalled();
}
beforeEach(() => {
  state.proxy.mockReset(); state.refresh.mockReset();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected direct fetch"); }));
});
afterEach(() => vi.unstubAllGlobals());

// The three async cases and Cloudflare input case originate in Hermes' probe.
it.each(["fal-ai", "black-forest-labs", "runwayml"])("%s polling and final result retain the connection proxy", async (provider) => {
  let polls = 0;
  state.proxy.mockImplementation(async (url) => {
    if (url === responseUrl) return Response.json({ images: [{ url: imageUrl }] });
    if (url === statusUrl || url === pollingUrl || String(url).includes("/tasks/")) {
      if (++polls === 1) return Response.json({ status: "IN_PROGRESS" });
      return Response.json({ status: provider === "fal-ai" ? "COMPLETED" : provider === "black-forest-labs" ? "Ready" : "SUCCEEDED",
        output: [imageUrl], result: { sample: imageUrl } });
    }
    return Response.json({ status_url: statusUrl, response_url: responseUrl, polling_url: pollingUrl, id: "synthetic-task" });
  });
  const result = await handleImageGenerationCore(request(provider));
  expect(result.success).toBe(true);
  expect((await result.response.json()).data).toEqual([{ url: imageUrl }]);
  expect(polls).toBe(2);
  expect(state.proxy).toHaveBeenCalledTimes(provider === "fal-ai" ? 4 : 3);
  expectProxy();
});

const inputCases = [
  ["cloudflare-ai", "@cf/stabilityai/stable-diffusion-xl-base-1.0", { image: source }],
  ["cloudflare-ai", "@cf/stabilityai/stable-diffusion-xl-base-1.0", { mask_image: mask }],
  ["cloudflare-ai", "@cf/stabilityai/stable-diffusion-xl-base-1.0", { image: source, maskImage: mask }],
  ["huggingface", "black-forest-labs/FLUX.1-Kontext-dev", { image: source }],
  ["huggingface", "black-forest-labs/FLUX.1-Kontext-dev", { images: [source] }],
];
it.each(inputCases)("%s %s input downloads retain proxy: %j", async (provider, model, body) => {
  state.proxy.mockImplementation(async (url) => url === source || url === mask || provider === "huggingface"
    ? new Response(new Uint8Array([1, 2, 3])) : Response.json({ result: { image: "AQID" } }));
  const result = await handleImageGenerationCore(request(provider, body, model));
  expect(result.success).toBe(true);
  expect((await result.response.json()).data).toEqual([{ b64_json: "AQID" }]);
  const submissions = state.proxy.mock.calls.filter(([, opts]) => opts?.method === "POST");
  expect(submissions).toHaveLength(1);
  const payload = JSON.parse(submissions[0][1].body);
  if (provider === "huggingface") expect(payload.inputs).toBe("AQID");
  else {
    if (body.image) expect(payload.image_b64).toBe("AQID");
    if (body.maskImage || body.mask_image) expect(payload.mask_b64).toBe("AQID");
  }
  const expectedDownloads = [body.image || body.images?.[0], body.maskImage || body.mask_image].filter(Boolean);
  expect(state.proxy.mock.calls.filter(([, opts]) => !opts).map(([url]) => url)).toEqual(expectedDownloads);
  expectProxy();
});

it.each(["cloudflare-ai", "huggingface"])("%s input body rebuild after 401 keeps the same proxy", async (provider) => {
  let submissions = 0;
  state.refresh.mockResolvedValue({ accessToken: "synthetic-refreshed" });
  state.proxy.mockImplementation(async (url) => {
    if (url === source) return new Response(new Uint8Array([1, 2, 3]));
    if (++submissions === 1) return Response.json({}, { status: 401 });
    return provider === "huggingface" ? new Response(new Uint8Array([1, 2, 3])) : Response.json({ result: { image: "AQID" } });
  });
  const model = provider === "huggingface" ? "black-forest-labs/FLUX.1-Kontext-dev" : "@cf/stabilityai/stable-diffusion-xl-base-1.0";
  const result = await handleImageGenerationCore(request(provider, { image: source }, model));
  expect(result.success).toBe(true);
  expect(submissions).toBe(2);
  expect(state.proxy.mock.calls.filter(([url]) => url === source)).toHaveLength(2);
  expect(state.refresh.mock.calls[0][2]).toMatchObject({ ...proxyData, strictProxy: true });
  expectProxy();
});

it.each(["fal-ai", "black-forest-labs", "runwayml"])("%s polling failure never retries directly", async (provider) => {
  state.proxy.mockResolvedValueOnce(Response.json({ status_url: statusUrl, response_url: responseUrl, polling_url: pollingUrl, id: "synthetic-task" }))
    .mockRejectedValue(new Error("synthetic proxy failure"));
  expect((await handleImageGenerationCore(request(provider))).success).toBe(false);
  expect(state.proxy).toHaveBeenCalledTimes(2);
  expectProxy();
});
it.each(["cloudflare-ai", "huggingface"])("%s input download failure never submits or goes direct", async (provider) => {
  state.proxy.mockRejectedValue(new Error("synthetic proxy failure"));
  const model = provider === "huggingface" ? "black-forest-labs/FLUX.1-Kontext-dev" : "@cf/stabilityai/stable-diffusion-xl-base-1.0";
  expect((await handleImageGenerationCore(request(provider, { image: source }, model))).success).toBe(false);
  expect(state.proxy).toHaveBeenCalledTimes(1);
  expect(state.proxy.mock.calls[0][0]).toBe(source);
  expectProxy();
});
it("Fal result fetch failure never falls back to a direct request", async () => {
  state.proxy.mockResolvedValueOnce(Response.json({ status_url: statusUrl, response_url: responseUrl }))
    .mockResolvedValueOnce(Response.json({ status: "COMPLETED" }))
    .mockRejectedValueOnce(new Error("synthetic proxy failure"));
  expect((await handleImageGenerationCore(request("fal-ai"))).success).toBe(false);
  expect(state.proxy.mock.calls.map(([url]) => url).slice(1)).toEqual([statusUrl, responseUrl]);
  expectProxy();
});

it.each(["fal-ai", "black-forest-labs", "runwayml"])("%s binary output keeps proxy from submission through output download", async (provider) => {
  state.proxy.mockImplementation(async (url) => {
    if (url === imageUrl) return new Response(new Uint8Array([1, 2, 3]));
    if (url === responseUrl) return Response.json({ images: [{ url: imageUrl }] });
    if (url === statusUrl || url === pollingUrl || String(url).includes("/tasks/")) return Response.json({
      status: provider === "fal-ai" ? "COMPLETED" : provider === "black-forest-labs" ? "Ready" : "SUCCEEDED",
      output: [imageUrl], result: { sample: imageUrl },
    });
    return Response.json({ status_url: statusUrl, response_url: responseUrl, polling_url: pollingUrl, id: "synthetic-task" });
  });
  const result = await handleImageGenerationCore({ ...request(provider), binaryOutput: true });
  expect(result.success).toBe(true);
  expect(Array.from(new Uint8Array(await result.response.arrayBuffer()))).toEqual([1, 2, 3]);
  expect(state.proxy.mock.calls.at(-1)[0]).toBe(imageUrl);
  expectProxy();
});
it.each(["cloudflare-ai", "huggingface"])("%s inline input does not download an image", async (provider) => {
  state.proxy.mockImplementation(async () => provider === "huggingface" ? new Response(new Uint8Array([1, 2, 3])) : Response.json({ result: { image: "AQID" } }));
  const model = provider === "huggingface" ? "black-forest-labs/FLUX.1-Kontext-dev" : "@cf/stabilityai/stable-diffusion-xl-base-1.0";
  const result = await handleImageGenerationCore(request(provider, { image: "data:image/png;base64,AQID" }, model));
  expect(result.success).toBe(true);
  expect(state.proxy).toHaveBeenCalledTimes(1);
  expect(state.proxy.mock.calls[0][1].method).toBe("POST");
  expectProxy();
});
