import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getDataDir } from "@/lib/dataDir.js";

// Shared TTL cache for the /v1/models hot path.
//
// Next.js can serve requests from more than one Node worker. A module-level
// Map is only a per-process fast path. The JSON file under DATA_DIR/cache is
// the store every worker reads, so a catalog fetched by one worker is a hit
// for the others.
//
// Within the TTL the published list can be a few minutes behind the upstream
// catalog. A cold miss fetches every cached provider at once, so the wait is
// about the slowest upstream rather than the sum, and the process opens more
// connections together. A failed or empty catalog is not stored: the caller
// keeps its static list and the next request tries the upstream again.
// Multiple workers that miss at the same moment can each open one connection
// before the file exists. The same worker collapses those misses into one
// fetch.

export const V1_MODELS_LIVE_CACHE_TTL_MS = 5 * 60 * 1000;

export const V1_MODELS_CACHED_PROVIDERS = new Set(["opencode", "grok-cli", "cursor"]);

const memory = new Map();
const inflight = new Map();
let writeChain = Promise.resolve();

export function liveModelsCacheFile() {
  return path.join(getDataDir(), "cache", "v1-models-live.json");
}

export function liveModelsCacheKey(providerId, conn) {
  if (providerId === "opencode") return "opencode";
  const material = [
    providerId,
    conn?.id || "",
    conn?.providerSpecificData?.machineId || "",
    conn?.accessToken || "",
    conn?.apiKey || "",
  ].join("\n");
  const digest = crypto.createHash("sha256").update(material).digest("hex");
  return `${providerId}:${digest}`;
}

export function clearLiveModelsMemoryCache() {
  memory.clear();
}

function cloneModels(models) {
  return models.map((model) => ({
    ...model,
    capabilities: model.capabilities ? { ...model.capabilities } : undefined,
  }));
}

function sanitizeModels(models) {
  if (!Array.isArray(models)) return [];
  const sanitized = [];
  for (const model of models) {
    if (!model || typeof model.id !== "string" || model.id.trim() === "") continue;
    const entry = { id: model.id.trim() };
    if (typeof model.name === "string") entry.name = model.name;
    if (typeof model.kind === "string") entry.kind = model.kind;
    if (typeof model.type === "string") entry.type = model.type;
    if (model.capabilities && typeof model.capabilities === "object") {
      try {
        const caps = JSON.parse(JSON.stringify(model.capabilities));
        if (caps && typeof caps === "object" && !Array.isArray(caps)) entry.capabilities = caps;
      } catch {
        // Drop non-JSON capability blobs rather than failing the catalog.
      }
    }
    sanitized.push(entry);
  }
  return sanitized;
}

async function readEntries() {
  try {
    const raw = await fs.readFile(liveModelsCacheFile(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") return {};
    return parsed.entries;
  } catch {
    return {};
  }
}

async function readFresh(key, now) {
  const cached = memory.get(key);
  if (cached && cached.expiresAt > now && Array.isArray(cached.models) && cached.models.length > 0) {
    return cached.models;
  }
  if (cached) memory.delete(key);

  const entry = (await readEntries())[key];
  if (!entry || typeof entry.expiresAt !== "number" || entry.expiresAt <= now) return null;
  if (!Array.isArray(entry.models) || entry.models.length === 0) return null;
  memory.set(key, entry);
  return entry.models;
}

function enqueueWrite(task) {
  const run = writeChain.then(task, task);
  writeChain = run.then(() => {}, () => {});
  return run;
}

async function withFileLock(task) {
  const lockFile = `${liveModelsCacheFile()}.lock`;
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      const handle = await fs.open(lockFile, "wx");
      await handle.close();
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() - started > 2000) {
        try {
          const stat = await fs.stat(lockFile);
          if (Date.now() - stat.mtimeMs > 5000) {
            await fs.rm(lockFile, { force: true });
            continue;
          }
        } catch {
          // The lock disappeared while we looked. Try to take it again.
        }
        throw new Error("v1 models live cache lock timeout");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  try {
    return await task();
  } finally {
    await fs.rm(lockFile, { force: true });
  }
}

async function persistEntry(key, entry, now) {
  await enqueueWrite(() => withFileLock(async () => {
    const file = liveModelsCacheFile();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const entries = await readEntries();
    for (const [existingKey, existing] of Object.entries(entries)) {
      if (!existing || typeof existing.expiresAt !== "number" || existing.expiresAt <= now) {
        delete entries[existingKey];
      }
    }
    entries[key] = entry;
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({ version: 1, entries })}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, file);
  }));
}

async function loadAndStore(key, loader, now, ttlMs) {
  try {
    const raced = await readFresh(key, now);
    if (raced) return raced;

    const loaded = await loader();
    const models = sanitizeModels(loaded?.models);
    if (models.length === 0) return null;

    const entry = { expiresAt: now + ttlMs, models };
    memory.set(key, entry);
    try {
      await persistEntry(key, entry, now);
    } catch (error) {
      console.log(`v1 models live cache write failed: ${error?.message || error}`);
    }
    return models;
  } finally {
    inflight.delete(key);
  }
}

// Returns `{ models }` on a fresh catalog, or null when the loader missed.
// `options.now` / `options.ttlMs` exist so tests can expire an entry without waiting.
export async function getOrLoadLiveModels(key, loader, options = {}) {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? V1_MODELS_LIVE_CACHE_TTL_MS;
  const fresh = await readFresh(key, now);
  if (fresh) return { models: cloneModels(fresh) };

  let pending = inflight.get(key);
  if (!pending) {
    pending = loadAndStore(key, loader, now, ttlMs);
    inflight.set(key, pending);
  }

  const models = await pending;
  return models ? { models: cloneModels(models) } : null;
}
