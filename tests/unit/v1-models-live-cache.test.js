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
let V1_MODELS_LIVE_NEGATIVE_TTL_MS;
let V1_MODELS_CACHED_PROVIDERS;

beforeAll(async () => {
  vi.resetModules();
  ({
    getOrLoadLiveModels,
    clearLiveModelsMemoryCache,
    liveModelsCacheFile,
    liveModelsCacheKey,
    V1_MODELS_LIVE_CACHE_TTL_MS,
    V1_MODELS_LIVE_NEGATIVE_TTL_MS,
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
    expect(V1_MODELS_LIVE_NEGATIVE_TTL_MS).toBe(60 * 1000);
    expect(V1_MODELS_LIVE_NEGATIVE_TTL_MS).toBeGreaterThanOrEqual(30 * 1000);
    expect(V1_MODELS_LIVE_NEGATIVE_TTL_MS).toBeLessThanOrEqual(60 * 1000);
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

  it("refetches a success after the normal TTL", async () => {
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
  });

  it("negative-caches an empty or failed catalog for the short TTL, then retries and stores a success", async () => {
    const empty = vi.fn(async () => ({ models: [] }));
    await expect(getOrLoadLiveModels("opencode", empty, { now: T0 })).resolves.toBeNull();
    clearLiveModelsMemoryCache();
    await expect(getOrLoadLiveModels("opencode", empty, { now: T0 + 1000 })).resolves.toBeNull();
    expect(empty).toHaveBeenCalledTimes(1);

    const stored = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8"));
    expect(stored.entries.opencode).toEqual({
      expiresAt: T0 + V1_MODELS_LIVE_NEGATIVE_TTL_MS,
      models: [],
      negative: true,
    });
    expect((fs.statSync(liveModelsCacheFile()).mode & 0o777)).toBe(0o600);

    clearLiveModelsMemoryCache();
    const recovered = vi.fn(async () => ({ models: [{ id: "big-pickle", name: "Big Pickle" }] }));
    const fresh = await getOrLoadLiveModels("opencode", recovered, {
      now: T0 + V1_MODELS_LIVE_NEGATIVE_TTL_MS + 1,
    });
    expect(fresh.models[0].id).toBe("big-pickle");
    expect(recovered).toHaveBeenCalledTimes(1);

    clearLiveModelsMemoryCache();
    const again = await getOrLoadLiveModels("opencode", recovered, {
      now: T0 + V1_MODELS_LIVE_NEGATIVE_TTL_MS + 2000,
    });
    expect(again.models[0].id).toBe("big-pickle");
    expect(recovered).toHaveBeenCalledTimes(1);
    const success = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8")).entries.opencode;
    expect(success.negative).toBeUndefined();
    expect(success.expiresAt).toBe(T0 + V1_MODELS_LIVE_NEGATIVE_TTL_MS + 1 + V1_MODELS_LIVE_CACHE_TTL_MS);
    expect(JSON.stringify(success)).not.toContain("upstream");
  });

  it("negative-caches a thrown upstream error without persisting the message", async () => {
    const throwing = vi.fn(async () => {
      throw new Error("upstream down token=acm1102-super-secret-token");
    });
    await expect(getOrLoadLiveModels("opencode", throwing, { now: T0 })).resolves.toBeNull();
    clearLiveModelsMemoryCache();
    await expect(getOrLoadLiveModels("opencode", throwing, { now: T0 + 1 })).resolves.toBeNull();
    expect(throwing).toHaveBeenCalledTimes(1);
    const text = fs.readFileSync(liveModelsCacheFile(), "utf8");
    expect(text).toContain('"negative":true');
    expect(text).not.toContain("upstream down");
    expect(text).not.toContain("acm1102-super-secret-token");
  });

  it("does not replace an unexpired success with a negative entry", async () => {
    await getOrLoadLiveModels("opencode", async () => ({ models: [{ id: "big-pickle" }] }), { now: T0 });
    const empty = vi.fn(async () => null);
    const still = await getOrLoadLiveModels("opencode", empty, { now: T0 + 1000 });
    expect(still.models[0].id).toBe("big-pickle");
    expect(empty).not.toHaveBeenCalled();

    clearLiveModelsMemoryCache();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const slowEmpty = vi.fn(async () => {
      await gate;
      return { models: [] };
    });
    fs.rmSync(liveModelsCacheFile(), { force: true });
    const pending = getOrLoadLiveModels("opencode", slowEmpty, { now: T0 });
    await vi.waitFor(() => expect(slowEmpty).toHaveBeenCalledTimes(1));
    fs.mkdirSync(path.dirname(liveModelsCacheFile()), { recursive: true });
    fs.writeFileSync(liveModelsCacheFile(), `${JSON.stringify({
      version: 1,
      entries: { opencode: { expiresAt: T0 + V1_MODELS_LIVE_CACHE_TTL_MS, models: [{ id: "big-pickle" }] } },
    })}\n`);
    release();
    const raced = await pending;
    expect(raced.models[0].id).toBe("big-pickle");
    const stored = JSON.parse(fs.readFileSync(liveModelsCacheFile(), "utf8"));
    expect(stored.entries.opencode.models[0].id).toBe("big-pickle");
    expect(stored.entries.opencode.negative).toBeUndefined();
  });

  it("shares a negative entry across workers and keeps credential keys apart", async () => {
    const secretA = "cursor-token-a";
    const secretB = "cursor-token-b";
    const keyA = liveModelsCacheKey("cursor", {
      id: "cursor-1",
      accessToken: secretA,
      providerSpecificData: { machineId: "machine-a" },
    });
    const keyB = liveModelsCacheKey("cursor", {
      id: "cursor-1",
      accessToken: secretB,
      providerSpecificData: { machineId: "machine-a" },
    });
    const loaderA = vi.fn(async () => null);
    const loaderB = vi.fn(async () => {
      throw new Error(secretB);
    });
    await expect(getOrLoadLiveModels(keyA, loaderA, { now: T0 })).resolves.toBeNull();
    await expect(getOrLoadLiveModels(keyB, loaderB, { now: T0 })).resolves.toBeNull();
    clearLiveModelsMemoryCache();
    await expect(getOrLoadLiveModels(keyA, loaderA, { now: T0 + 1000 })).resolves.toBeNull();
    await expect(getOrLoadLiveModels(keyB, loaderB, { now: T0 + 1000 })).resolves.toBeNull();
    expect(loaderA).toHaveBeenCalledTimes(1);
    expect(loaderB).toHaveBeenCalledTimes(1);
    const text = fs.readFileSync(liveModelsCacheFile(), "utf8");
    expect(text).not.toContain(secretA);
    expect(text).not.toContain(secretB);
    const stored = JSON.parse(text);
    expect(stored.entries[keyA].negative).toBe(true);
    expect(stored.entries[keyB].negative).toBe(true);
    expect(keyA).not.toBe(keyB);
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
