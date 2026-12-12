// /v1/models hot path: opencode + grok-cli + cursor run together, then a shared
// 5-minute cache skips the upstream. DATA_DIR is a temp dir so this never
// touches ~/.9router or the process on :20128.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({
  grok: vi.fn(),
  cursor: vi.fn(),
}));

vi.mock("open-sse/services/grokCliModels.js", () => ({
  resolveGrokCliModels: (...args) => live.grok(...args),
}));

vi.mock("open-sse/services/cursorModels.js", () => ({
  resolveCursorModels: (...args) => live.cursor(...args),
}));

const OPENCODE_URL = "https://opencode.ai/zen/v1/models";
const GROK_TOKEN = "acm1102-grok-secret-token";
const CURSOR_TOKEN = "acm1102-cursor-secret-token";

const originalDataDir = process.env.DATA_DIR;
const state = {
  mode: "ok",
  opencode: 0,
  started: 0,
  hang: Promise.resolve(),
};

let dataDir;
let buildModelsList;
let clearLiveModelsMemoryCache;
let liveModelsCacheFile;

function opencodeBody() {
  return Response.json({
    models: [
      { id: "big-pickle", name: "Big Pickle", limit: { context: 128000, output: 8192 }, capabilities: { tools: { supported: true } } },
      { id: "paid-model", name: "Paid" },
    ],
  });
}

function installFetch() {
  vi.stubGlobal("fetch", async (url) => {
    const href = String(url);
    if (href !== OPENCODE_URL) throw new Error(`unexpected fetch ${href}`);
    state.opencode += 1;
    state.started += 1;
    if (state.mode === "hang") await state.hang;
    if (state.mode === "fail") return new Response("nope", { status: 500 });
    return opencodeBody();
  });
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-acm1102-parallel-"));
  process.env.DATA_DIR = dataDir;
  vi.resetModules();
  ({ buildModelsList } = await import("../../src/app/api/v1/models/route.js"));
  ({ clearLiveModelsMemoryCache, liveModelsCacheFile } = await import("../../src/lib/v1ModelsLiveCache.js"));
  const { createProviderConnection } = await import("../../src/models/index.js");
  await createProviderConnection({
    provider: "grok-cli",
    authType: "oauth",
    accessToken: GROK_TOKEN,
    email: "acm1102-grok@example.com",
    providerSpecificData: { email: "acm1102-grok@example.com" },
  });
  await createProviderConnection({
    provider: "cursor",
    authType: "oauth",
    accessToken: CURSOR_TOKEN,
    email: "acm1102-cursor@example.com",
    providerSpecificData: { machineId: "acm1102-machine" },
  });
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(() => {
  state.mode = "ok";
  state.opencode = 0;
  state.started = 0;
  state.hang = Promise.resolve();
  live.grok.mockReset();
  live.cursor.mockReset();
  live.grok.mockImplementation(async () => {
    state.started += 1;
    if (state.mode === "hang") await state.hang;
    return { models: [{ id: "grok-live", name: "Grok Live" }] };
  });
  live.cursor.mockImplementation(async () => {
    state.started += 1;
    if (state.mode === "hang") await state.hang;
    return { models: [{ id: "cursor-live", name: "Cursor Live" }] };
  });
  clearLiveModelsMemoryCache();
  fs.rmSync(liveModelsCacheFile(), { force: true });
  installFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /v1/models live catalogs", () => {
  it("fetches opencode, grok-cli, and cursor in parallel and replaces the static lists", async () => {
    let release;
    state.mode = "hang";
    state.hang = new Promise((resolve) => {
      release = resolve;
    });

    const pending = buildModelsList(["llm"]);
    await vi.waitFor(() => {
      expect(state.started).toBe(3);
    });
    release();

    const ids = (await pending).map((model) => model.id);
    expect(ids).toContain("oc/big-pickle");
    expect(ids).toContain("gcli/grok-live");
    expect(ids).toContain("cu/cursor-live");
    expect(ids).not.toContain("oc/paid-model");
    expect(ids).not.toContain("oc/muse-spark-1.2-contributor-free");
    expect(ids).not.toContain("gcli/grok-build");
    expect(ids).not.toContain("cu/default");
    expect(state.opencode).toBe(1);
    expect(live.grok).toHaveBeenCalledTimes(1);
    expect(live.cursor).toHaveBeenCalledTimes(1);
  });

  it("skips upstream on the second call while the cache is fresh", async () => {
    const first = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(first).toContain("oc/big-pickle");
    expect(state.opencode).toBe(1);

    state.started = 0;
    const second = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(second).toEqual(first);
    expect(state.opencode).toBe(1);
    expect(state.started).toBe(0);
    expect(live.grok).toHaveBeenCalledTimes(1);
    expect(live.cursor).toHaveBeenCalledTimes(1);

    const text = fs.readFileSync(liveModelsCacheFile(), "utf8");
    expect(text).not.toContain(GROK_TOKEN);
    expect(text).not.toContain(CURSOR_TOKEN);
  });

  it("fetches again once the shared cache entry is past its TTL", async () => {
    await buildModelsList(["llm"]);
    clearLiveModelsMemoryCache();
    const stored = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8"));
    for (const entry of Object.values(stored.entries)) entry.expiresAt = Date.now() - 1000;
    fs.writeFileSync(liveModelsCacheFile(), JSON.stringify(stored));

    await buildModelsList(["llm"]);
    expect(state.opencode).toBe(2);
    expect(live.grok).toHaveBeenCalledTimes(2);
    expect(live.cursor).toHaveBeenCalledTimes(2);
  });

  it("keeps the static catalog and skips upstream while a negative entry is fresh", async () => {
    state.mode = "fail";
    live.grok.mockImplementation(async () => {
      state.started += 1;
      throw new Error("grok down");
    });
    live.cursor.mockImplementation(async () => {
      state.started += 1;
      return null;
    });

    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).toContain("oc/muse-spark-1.2-contributor-free");
    expect(ids).toContain("gcli/grok-build");
    expect(ids).toContain("cu/default");
    expect(ids).not.toContain("oc/big-pickle");
    expect(ids).not.toContain("gcli/grok-live");
    expect(ids).not.toContain("cu/cursor-live");

    await buildModelsList(["llm"]);
    expect(state.opencode).toBe(1);
    expect(live.grok).toHaveBeenCalledTimes(1);
    expect(live.cursor).toHaveBeenCalledTimes(1);
    const text = fs.readFileSync(liveModelsCacheFile(), "utf8");
    expect(text).toContain('"negative":true');
    expect(text).not.toContain(GROK_TOKEN);
    expect(text).not.toContain(CURSOR_TOKEN);
    expect(text).not.toContain("grok down");

    clearLiveModelsMemoryCache();
    const stored = JSON.parse(text);
    for (const entry of Object.values(stored.entries)) entry.expiresAt = Date.now() - 1000;
    fs.writeFileSync(liveModelsCacheFile(), JSON.stringify(stored));
    await buildModelsList(["llm"]);
    expect(state.opencode).toBe(2);
    expect(live.grok).toHaveBeenCalledTimes(2);
    expect(live.cursor).toHaveBeenCalledTimes(2);
  });

  it("does not let a later failure replace a fresh success, and recovers onto the normal TTL", async () => {
    await buildModelsList(["llm"]);
    state.mode = "fail";
    live.grok.mockImplementation(async () => {
      throw new Error("grok down");
    });
    live.cursor.mockImplementation(async () => null);

    const cached = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(cached).toContain("oc/big-pickle");
    expect(cached).toContain("gcli/grok-live");
    expect(cached).toContain("cu/cursor-live");
    expect(state.opencode).toBe(1);
    expect(live.grok).toHaveBeenCalledTimes(1);
    expect(live.cursor).toHaveBeenCalledTimes(1);

    clearLiveModelsMemoryCache();
    const stored = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8"));
    for (const entry of Object.values(stored.entries)) entry.expiresAt = Date.now() - 1000;
    fs.writeFileSync(liveModelsCacheFile(), JSON.stringify(stored));
    state.mode = "ok";
    live.grok.mockImplementation(async () => ({ models: [{ id: "grok-live", name: "Grok Live" }] }));
    live.cursor.mockImplementation(async () => ({ models: [{ id: "cursor-live", name: "Cursor Live" }] }));
    const recovered = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(recovered).toContain("oc/big-pickle");
    expect(recovered).toContain("gcli/grok-live");
    expect(recovered).toContain("cu/cursor-live");
    expect(state.opencode).toBe(2);
    expect(live.grok).toHaveBeenCalledTimes(2);
    expect(live.cursor).toHaveBeenCalledTimes(2);

    const success = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8"));
    for (const entry of Object.values(success.entries)) {
      expect(entry.negative).toBeUndefined();
      expect(entry.models.length).toBeGreaterThan(0);
    }
  });
});
