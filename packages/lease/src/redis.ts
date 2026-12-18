import type { LeaseBackend, ReauthMark, ReauthRegistry } from "./types.js";

/** The four Redis commands the lease needs. Use fromIoredis / fromNodeRedis, or adapt your own client. */
export interface RedisCommands {
  /** SET key value PX ttl NX. Resolves true when the key was set. */
  setNxPx(key: string, value: string, ttlMs: number): Promise<boolean>;
  /** Deletes key only if it still holds value (atomic, Lua). */
  deleteIfEquals(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
}

const COMPARE_AND_DELETE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/** Minimal ioredis surface (structural; no dependency). */
export interface IoredisLike {
  set(key: string, value: string, px: "PX", ttl: number, nx: "NX"): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

export function fromIoredis(client: IoredisLike): RedisCommands {
  return {
    setNxPx: async (key, value, ttlMs) => (await client.set(key, value, "PX", Math.max(1, Math.ceil(ttlMs)), "NX")) === "OK",
    deleteIfEquals: async (key, value) => {
      await client.eval(COMPARE_AND_DELETE, 1, key, value);
    },
    get: (key) => client.get(key),
    set: async (key, value) => {
      await client.set(key, value);
    },
    del: async (key) => {
      await client.del(key);
    },
  };
}

/** Minimal node-redis v4/v5 surface (structural; no dependency). */
export interface NodeRedisLike {
  set(key: string, value: string, options?: { PX?: number; NX?: boolean }): Promise<string | null | {}>;
  get(key: string): Promise<string | null | {}>;
  del(key: string): Promise<number | {}>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export function fromNodeRedis(client: NodeRedisLike): RedisCommands {
  return {
    setNxPx: async (key, value, ttlMs) => (await client.set(key, value, { PX: Math.max(1, Math.ceil(ttlMs)), NX: true })) === "OK",
    deleteIfEquals: async (key, value) => {
      await client.eval(COMPARE_AND_DELETE, { keys: [key], arguments: [value] });
    },
    get: async (key) => {
      const value = await client.get(key);
      return typeof value === "string" ? value : null;
    },
    set: async (key, value) => {
      await client.set(key, value);
    },
    del: async (key) => {
      await client.del(key);
    },
  };
}

export interface RedisLeaseOptions {
  /** Key prefix. Default "shopify-token:". */
  prefix?: string;
}

/**
 * Lease = SET NX PX (the TTL lives in Redis, so a crashed holder frees the shop by itself); release =
 * compare-and-delete, so a holder whose lease ran out never frees a newer holder's claim.
 * Re-auth marks are plain keys without a TTL, cleared by the keeper once a new refresh token shows up.
 * Use one Redis primary for the lease (not a Redlock quorum): a lost lease only costs one duplicate
 * refresh attempt, and the CAS in the token store still keeps the stored pair consistent.
 */
export function redisLease(redis: RedisCommands, options: RedisLeaseOptions = {}): LeaseBackend & ReauthRegistry {
  const prefix = options.prefix ?? "shopify-token:";
  const leaseKey = (shop: string) => `${prefix}lease:${shop}`;
  const reauthKey = (shop: string) => `${prefix}reauth:${shop}`;
  return {
    tryAcquire: (shop, holder, ttlMs) => redis.setNxPx(leaseKey(shop), holder, ttlMs),
    release: (shop, holder) => redis.deleteIfEquals(leaseKey(shop), holder),
    async mark(shop, mark: ReauthMark) {
      await redis.set(reauthKey(shop), JSON.stringify({ ...mark, at: mark.at.toISOString() }));
    },
    async get(shop) {
      const raw = await redis.get(reauthKey(shop));
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as { reason: string; refreshTokenHash: string; at: string };
        if (typeof parsed.refreshTokenHash !== "string") return null;
        return { reason: String(parsed.reason ?? ""), refreshTokenHash: parsed.refreshTokenHash, at: new Date(parsed.at) };
      } catch {
        return null;
      }
    },
    clear: (shop) => redis.del(reauthKey(shop)),
  };
}
