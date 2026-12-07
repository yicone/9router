import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-acm1102-cache-"));
process.env.DATA_DIR = dataDir;

let getOrLoadLiveModels;
let clearLiveModelsMemoryCache;
let liveModelsCacheFile;
let liveModelsCacheKey;
let V1_MODELS_LIVE_CACHE_TTL_MS;
let V1_MODELS_CACHED_PROVIDERS;

beforeAll(async () => {
  vi.resetModules();
  ({
    getOrLoadLiveModels,
    clearLiveModelsMemoryCache,
    liveModelsCacheFile,
    liveModelsCacheKey,
    V1_MODELS_LIVE_CACHE_TTL_MS,
    V1_MODELS_CACHED_PROVIDERS,
  } = await import("../../src/lib/v1ModelsLiveCache.js"));
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(() => {
  clearLiveModelsMemoryCache();
  fs.rmSync(liveModelsCacheFile(), { force: true });
});

const T0 = 1_700_000_000_000;

describe("v1 models live cache", () => {
  it("covers the hot-path providers and keeps tokens out of the key and file", async () => {
    expect(V1_MODELS_LIVE_CACHE_TTL_MS).toBe(5 * 60 * 1000);
    expect([...V1_MODELS_CACHED_PROVIDERS].sort()).toEqual(["cursor", "grok-cli", "opencode"]);
    expect(liveModelsCacheKey("opencode", { id: "noauth", accessToken: "ignored" })).toBe("opencode");

    const secret = "acm1102-super-secret-token";
    const key = liveModelsCacheKey("grok-cli", { id: "conn-1", accessToken: secret, apiKey: secret });
    expect(key.startsWith("grok-cli:")).toBe(true);
    expect(key).not.toContain(secret);
    expect(key).not.toBe(liveModelsCacheKey("grok-cli", { id: "conn-1", accessToken: "other-token" }));

    await getOrLoadLiveModels(key, async () => ({ models: [{ id: "grok-build", name: "Grok Build" }] }), { now: T0 });
    const text = fs.readFileSync(liveModelsCacheFile(), "utf8");
    expect(text).toContain("grok-build");
    expect(text).not.toContain(secret);
  });

  it("serves a fresh file entry after the process memory cache is cleared", async () => {
    const loader = vi.fn(async () => ({ models: [{ id: "big-pickle", name: "Big Pickle" }] }));
    const first = await getOrLoadLiveModels("opencode", loader, { now: T0 });
    expect(first.models).toEqual([expect.objectContaining({ id: "big-pickle", name: "Big Pickle" })]);

    clearLiveModelsMemoryCache();
    const second = await getOrLoadLiveModels("opencode", loader, { now: T0 + 1000 });
    expect(second.models[0].id).toBe("big-pickle");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("refetches after the TTL and does not store a failed or empty catalog", async () => {
    const loader = vi.fn(async () => ({ models: [{ id: "big-pickle" }] }));
    await getOrLoadLiveModels("opencode", loader, { now: T0 });
    clearLiveModelsMemoryCache();

    const expired = await getOrLoadLiveModels(
      "opencode",
      async () => ({ models: [{ id: "jev-1.13-free" }] }),
      { now: T0 + V1_MODELS_LIVE_CACHE_TTL_MS + 1 },
    );
    expect(expired.models[0].id).toBe("jev-1.13-free");
    expect(loader).toHaveBeenCalledTimes(1);

    clearLiveModelsMemoryCache();
    fs.rmSync(liveModelsCacheFile(), { force: true });
    const failing = vi.fn(async () => null);
    await expect(getOrLoadLiveModels("opencode", failing, { now: T0 })).resolves.toBeNull();
    await expect(getOrLoadLiveModels("opencode", failing, { now: T0 + 1 })).resolves.toBeNull();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(liveModelsCacheFile())).toBe(false);

    const throwing = vi.fn(async () => {
      throw new Error("upstream down");
    });
    await expect(getOrLoadLiveModels("opencode", throwing, { now: T0 })).rejects.toThrow("upstream down");
    await expect(getOrLoadLiveModels("opencode", throwing, { now: T0 + 1 })).rejects.toThrow("upstream down");
    expect(throwing).toHaveBeenCalledTimes(2);
  });

  it("collapses concurrent misses for one key into a single load", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const loader = vi.fn(async () => {
      await gate;
      return { models: [{ id: "big-pickle", capabilities: { tools: true } }] };
    });

    const first = getOrLoadLiveModels("opencode", loader, { now: T0 });
    const second = getOrLoadLiveModels("opencode", loader, { now: T0 });
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(a.models).toEqual(b.models);
    a.models[0].capabilities.tools = false;
    expect(b.models[0].capabilities.tools).toBe(true);
  });

  it("keeps both provider entries when two keys are stored", async () => {
    const cursorKey = liveModelsCacheKey("cursor", {
      id: "cursor-1",
      accessToken: "cursor-token",
      providerSpecificData: { machineId: "machine-a" },
    });
    await getOrLoadLiveModels("opencode", async () => ({ models: [{ id: "big-pickle" }] }), { now: T0 });
    await getOrLoadLiveModels(cursorKey, async () => ({ models: [{ id: "cursor-live" }] }), { now: T0 });

    clearLiveModelsMemoryCache();
    const stored = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8"));
    expect(Object.keys(stored.entries).sort()).toEqual([cursorKey, "opencode"].sort());
    expect(stored.entries.opencode.models[0].id).toBe("big-pickle");
    expect(stored.entries[cursorKey].models[0].id).toBe("cursor-live");
    expect(JSON.stringify(stored)).not.toContain("cursor-token");
  });
});
