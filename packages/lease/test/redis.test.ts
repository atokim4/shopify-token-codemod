// redisLease against a real redis-server (set REDIS_SERVER to its path, or have it on PATH), through
// both ioredis and node-redis. Skipped when no redis-server binary is found.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { Redis } from "ioredis";
import { createClient } from "redis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTokenKeeper } from "../src/keeper.js";
import { MemoryTokenStore } from "../src/memory.js";
import { fromIoredis, fromNodeRedis, redisLease, type RedisCommands } from "../src/redis.js";
import { ShopNeedsReauthError } from "../src/errors.js";
import { StrictTokenEndpoint } from "./stub.js";

const bin = process.env.REDIS_SERVER ?? "redis-server";
const available = spawnSync(bin, ["--version"]).status === 0;
const PORT = 56000 + Math.floor(Math.random() * 900);
const SHOP = "redis-shop.myshopify.com";

let server: ChildProcess;
const io: Redis[] = [];
const nodes: ReturnType<typeof createClient>[] = [];

describe.skipIf(!available)("redisLease on a real Redis", () => {
  beforeAll(async () => {
    server = spawn(bin, ["--port", String(PORT), "--save", "", "--appendonly", "no", "--bind", "127.0.0.1"], { stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      const probe = new Redis({ port: PORT, lazyConnect: true, retryStrategy: () => null });
      probe.on("error", () => {});
      try {
        await probe.connect();
        await probe.quit();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    throw new Error("redis-server did not start");
  });

  afterAll(async () => {
    await Promise.all(io.map((c) => c.quit()));
    await Promise.all(nodes.map((c) => c.quit()));
    server?.kill();
  });

  const makeIo = (): RedisCommands => {
    const c = new Redis({ port: PORT });
    io.push(c);
    return fromIoredis(c);
  };
  const makeNode = async (): Promise<RedisCommands> => {
    const c = createClient({ socket: { port: PORT, host: "127.0.0.1" } });
    await c.connect();
    nodes.push(c);
    return fromNodeRedis(c);
  };

  beforeEach(async () => {
    const c = new Redis({ port: PORT });
    await c.flushall();
    await c.quit();
  });

  for (const [name, make] of [["ioredis", async () => makeIo()], ["node-redis", makeNode]] as const) {
    it(`${name}: one holder, release only by holder, TTL frees a dead holder, re-auth marks`, async () => {
      const l = redisLease(await make());
      expect(await l.tryAcquire(SHOP, "a", 60_000)).toBe(true);
      expect(await l.tryAcquire(SHOP, "b", 60_000)).toBe(false);
      await l.release(SHOP, "b");
      expect(await l.tryAcquire(SHOP, "b", 60_000)).toBe(false);
      await l.release(SHOP, "a");
      expect(await l.tryAcquire(SHOP, "b", 30)).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(await l.tryAcquire(SHOP, "c", 60_000)).toBe(true);
      // b's lease expired and c holds it now: b's late release must not free c's claim
      await l.release(SHOP, "b");
      expect(await l.tryAcquire(SHOP, "d", 60_000)).toBe(false);

      expect(await l.get(SHOP)).toBeNull();
      const at = new Date("2027-01-02T03:04:05.000Z");
      await l.mark(SHOP, { reason: "refresh rejected: 401 invalid_grant", refreshTokenHash: "abc", at });
      expect(await l.get(SHOP)).toEqual({ reason: "refresh rejected: 401 invalid_grant", refreshTokenHash: "abc", at });
      await l.clear(SHOP);
      expect(await l.get(SHOP)).toBeNull();
    });
  }

  it("40 concurrent claims over 4 connections (both clients): exactly one wins", async () => {
    const leases = [makeIo(), makeIo(), await makeNode(), await makeNode()].map((r) => redisLease(r));
    const wins = await Promise.all(Array.from({ length: 40 }, (_, i) => leases[i % 4]!.tryAcquire(SHOP, `h${i}`, 60_000)));
    expect(wins.filter(Boolean)).toHaveLength(1);
  });

  it("keeper: 2 instances x 10 callers share one refresh through Redis", async () => {
    const endpoint = new StrictTokenEndpoint(50);
    const store = new MemoryTokenStore();
    store.put(endpoint.issue(SHOP, 2 * 60_000));
    const instances = [makeIo(), await makeNode()].map((r) =>
      createTokenKeeper({ store, lease: redisLease(r), reauth: redisLease(r), refresh: endpoint.refresh, pollMs: 10 }),
    );
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => instances[i % 2]!.ensureFresh(SHOP)));
    expect(endpoint.calls).toBe(1);
    expect(results.every((r) => r?.accessToken === "shpat_2")).toBe(true);
  });

  it("keeper: a rejected token is remembered in Redis across instances", async () => {
    const endpoint = new StrictTokenEndpoint(10);
    const store = new MemoryTokenStore();
    const t = endpoint.issue(SHOP, 60_000);
    store.put(t);
    endpoint.revoke(t.refreshToken!);
    const make = () => {
      const r = makeIo();
      return createTokenKeeper({ store, lease: redisLease(r), reauth: redisLease(r), refresh: endpoint.refresh, rejectedRecheckMs: 50, pollMs: 10 });
    };
    await expect(make().ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
    await expect(make().ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
    expect(endpoint.calls).toBe(1);
  });
});
