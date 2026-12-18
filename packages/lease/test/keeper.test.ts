import { describe, expect, it } from "vitest";
import { createTokenKeeper, hashRefreshToken } from "../src/keeper.js";
import { LeaseWaitTimeoutError, ShopNeedsReauthError, TransientRefreshError } from "../src/errors.js";
import { MemoryLease, MemoryReauthRegistry, MemoryTokenStore } from "../src/memory.js";
import { StrictTokenEndpoint } from "./stub.js";
import type { KeeperEvent } from "../src/types.js";

const SHOP = "quiet-store.myshopify.com";
const MIN = 60_000;

function setup(expiresInMs: number, opts: { delayMs?: number } = {}) {
  const endpoint = new StrictTokenEndpoint(opts.delayMs ?? 20);
  const store = new MemoryTokenStore();
  const lease = new MemoryLease();
  const reauth = new MemoryReauthRegistry();
  const events: KeeperEvent[] = [];
  const seeded = endpoint.issue(SHOP, expiresInMs);
  store.put(seeded);
  const keeper = createTokenKeeper({ store, lease, reauth, refresh: endpoint.refresh, onEvent: (e) => events.push(e), pollMs: 5 });
  return { endpoint, store, lease, reauth, events, seeded, keeper };
}

describe("createTokenKeeper", () => {
  it("returns a token with time left without calling the endpoint", async () => {
    const { keeper, endpoint, seeded } = setup(50 * MIN);
    expect((await keeper.ensureFresh(SHOP))?.accessToken).toBe(seeded.accessToken);
    expect(endpoint.calls).toBe(0);
  });

  it("returns null for a shop without an offline session", async () => {
    const { keeper } = setup(50 * MIN);
    expect(await keeper.ensureFresh("other.myshopify.com")).toBeNull();
  });

  it("leaves a legacy non-expiring token alone", async () => {
    const { keeper, store, seeded, endpoint } = setup(0);
    store.put({ ...seeded, expires: null });
    expect((await keeper.ensureFresh(SHOP))?.accessToken).toBe(seeded.accessToken);
    expect(endpoint.calls).toBe(0);
  });

  it("20 concurrent callers inside the SDK window make exactly one refresh and all get the new token", async () => {
    const { keeper, endpoint, store } = setup(2 * MIN);
    const results = await Promise.all(Array.from({ length: 20 }, () => keeper.ensureFresh(SHOP)));
    expect(endpoint.calls).toBe(1);
    expect(endpoint.rejected).toBe(0);
    const stored = await store.load(SHOP);
    expect(new Set(results.map((r) => r?.accessToken))).toEqual(new Set([stored?.accessToken]));
    expect(stored?.refreshToken).toBe("shprt_2");
  });

  it("an already expired token: everybody waits for the single refresh", async () => {
    const { keeper, endpoint } = setup(-1 * MIN);
    const results = await Promise.all(Array.from({ length: 5 }, () => keeper.ensureFresh(SHOP)));
    expect(endpoint.calls).toBe(1);
    expect(results.every((r) => r?.accessToken === "shpat_2")).toBe(true);
  });

  it("between 5.5 and 10 minutes left, followers keep the current token instead of waiting", async () => {
    const { keeper, endpoint, seeded } = setup(8 * MIN, { delayMs: 200 });
    const results = await Promise.all(Array.from({ length: 20 }, () => keeper.ensureFresh(SHOP)));
    expect(endpoint.calls).toBe(1);
    const old = results.filter((r) => r?.accessToken === seeded.accessToken).length;
    expect(old).toBe(19);
  });

  it("a rejected refresh token marks the shop and stops further endpoint calls", async () => {
    const { keeper, endpoint, seeded, reauth } = setup(1 * MIN);
    endpoint.revoke(seeded.refreshToken!);
    await expect(keeper.ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
    expect((await reauth.get(SHOP))?.refreshTokenHash).toBe(hashRefreshToken(seeded.refreshToken!));
    await expect(keeper.ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
    expect(endpoint.calls).toBe(1);
  });

  it("a re-auth (new refresh token stored) clears the mark", async () => {
    const { keeper, endpoint, seeded, store, reauth } = setup(1 * MIN);
    endpoint.revoke(seeded.refreshToken!);
    await expect(keeper.ensureFresh(SHOP)).rejects.toThrow(ShopNeedsReauthError);
    store.put(endpoint.issue(SHOP, 1 * MIN)); // merchant opened the app, token exchange stored a new pair
    const token = await keeper.ensureFresh(SHOP);
    expect(token?.expires!.getTime()).toBeGreaterThan(Date.now() + 50 * MIN);
    expect(await reauth.get(SHOP)).toBeNull();
  });

  it("invalid_grant because an unleased writer rotated the pair: uses theirs, no mark", async () => {
    const { endpoint, store, reauth, seeded } = setup(1 * MIN);
    const keeper = createTokenKeeper({
      store, reauth, lease: new MemoryLease(), pollMs: 5, rejectedRecheckMs: 500,
      refresh: async (shop, rt) => {
        // the other writer wins the race at the endpoint and stores 30 ms later
        const theirs = await endpoint.refresh(shop, rt);
        setTimeout(() => void store.swap(seeded, theirs), 30);
        return endpoint.refresh(shop, rt);
      },
    });
    const token = await keeper.ensureFresh(SHOP);
    expect(token?.refreshToken).toBe("shprt_2");
    expect(await reauth.get(SHOP)).toBeNull();
  });

  it("transient errors propagate and free the lease", async () => {
    const { store, lease, seeded } = setup(1 * MIN);
    let fail = true;
    const keeper = createTokenKeeper({
      store, lease, refresh: async () => {
        if (fail) throw new TransientRefreshError("503", 503);
        return { accessToken: "a2", expires: new Date(Date.now() + 3_600_000), refreshToken: "r2", refreshTokenExpires: null };
      },
    });
    await expect(keeper.ensureFresh(SHOP)).rejects.toBeInstanceOf(TransientRefreshError);
    fail = false;
    expect((await keeper.ensureFresh(SHOP))?.accessToken).toBe("a2");
    expect((await store.load(SHOP))?.refreshToken).toBe("r2");
    expect(seeded.refreshToken).not.toBe("r2");
  });

  it("a lost swap returns what is stored instead of overwriting it", async () => {
    const { store, seeded, events } = setup(1 * MIN);
    const keeper = createTokenKeeper({
      store, lease: new MemoryLease(), onEvent: (e) => events.push(e),
      refresh: async () => {
        store.put({ ...seeded, accessToken: "theirs", refreshToken: "rt-theirs", expires: new Date(Date.now() + 3_600_000) });
        return { accessToken: "ours", expires: new Date(Date.now() + 3_600_000), refreshToken: "rt-ours", refreshTokenExpires: null };
      },
    });
    expect((await keeper.ensureFresh(SHOP))?.accessToken).toBe("theirs");
    expect(events.some((e) => e.type === "swap_lost")).toBe(true);
  });

  it("gives up waiting on a stuck holder when the token is unusable", async () => {
    const { store, lease, endpoint } = setup(1 * MIN);
    await lease.tryAcquire(SHOP, "stuck-worker", 60_000);
    const keeper = createTokenKeeper({ store, lease, refresh: endpoint.refresh, waitTimeoutMs: 100, pollMs: 10 });
    await expect(keeper.ensureFresh(SHOP)).rejects.toBeInstanceOf(LeaseWaitTimeoutError);
    expect(endpoint.calls).toBe(0);
  });

  it("an expired lease (crashed holder) is taken over", async () => {
    let t = Date.now();
    const { store, endpoint } = setup(1 * MIN);
    const lease = new MemoryLease(() => t);
    await lease.tryAcquire(SHOP, "crashed-worker", 30_000);
    t += 31_000;
    const keeper = createTokenKeeper({ store, lease, refresh: endpoint.refresh });
    expect((await keeper.ensureFresh(SHOP))?.accessToken).toBe("shpat_2");
  });

  it("expired access token without a refresh token needs re-auth", async () => {
    const { store, seeded, keeper } = setup(-1 * MIN);
    store.put({ ...seeded, refreshToken: null });
    await expect(keeper.ensureFresh(SHOP)).rejects.toThrow(/no refresh token/);
  });

  it("an expired refresh token goes to re-auth without an endpoint call", async () => {
    const { store, seeded, keeper, endpoint } = setup(1 * MIN);
    store.put({ ...seeded, refreshTokenExpires: new Date(Date.now() - 1000) });
    await expect(keeper.ensureFresh(SHOP)).rejects.toThrow(/refresh token expired/);
    expect(endpoint.calls).toBe(0);
  });

  it("rejects inconsistent windows", () => {
    const { store, lease, endpoint } = setup(1 * MIN);
    expect(() => createTokenKeeper({ store, lease, refresh: endpoint.refresh, refreshAheadMs: MIN, useCurrentAboveMs: 2 * MIN })).toThrow();
  });
});
