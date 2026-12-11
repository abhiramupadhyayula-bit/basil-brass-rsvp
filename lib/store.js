// Where each event's state lives between emails.
// Live: Upstash Redis (the same store Vercel KV uses). Tests: an in-memory map.
import { Redis } from "@upstash/redis";

const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

function memoryStore() {
  const kv = new Map();
  return {
    kind: "memory",
    async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; },
    async set(k, v) { kv.set(k, structuredClone(v)); },
    async del(k) { kv.delete(k); },
    // Take a lock for `seconds`; returns false if someone else holds it.
    async lock(k, seconds) {
      const now = Date.now();
      const held = kv.get(k);
      if (held && held > now) return false;
      kv.set(k, now + seconds * 1000);
      return true;
    },
  };
}

function redisStore() {
  const redis = new Redis({ url, token });
  return {
    kind: "redis",
    async get(k) { return (await redis.get(k)) ?? null; },
    async set(k, v) { await redis.set(k, v); },
    async del(k) { await redis.del(k); },
    async lock(k, seconds) { return (await redis.set(k, Date.now(), { nx: true, ex: seconds })) === "OK"; },
  };
}

let store = url && token ? redisStore() : null;
export const hasStore = () => Boolean(store);
export const getStore = () => store;
export const useMemoryStore = () => (store = memoryStore()); // tests only

// ---- Runs ----
export const runKey = (id) => `run:${id}`;

export async function saveRun(run) { await store.set(runKey(run.runId), run); }
export async function loadRun(id) { return store.get(runKey(id)); }

export async function activeRunIds() { return (await store.get("runs:active")) || []; }
export async function addActive(id) {
  const ids = await activeRunIds();
  if (!ids.includes(id)) ids.push(id);
  await store.set("runs:active", ids);
}
export async function removeActive(id) {
  await store.set("runs:active", (await activeRunIds()).filter((x) => x !== id));
}
