import { describe, expect, it } from "vitest";
import { createTokenKeeper } from "../src/keeper.js";
import { MemoryLease, MemoryReauthRegistry } from "../src/memory.js";
import { sdkStorageTokenStore, withRefreshLease, type SdkSessionLike, type SdkSessionStorage } from "../src/sdk.js";
import { StrictTokenEndpoint } from "./stub.js";

class MapStorage implements SdkSessionStorage {
  readonly sessions = new Map<string, SdkSessionLike>();
  async storeSession(s: SdkSessionLike) { this.sessions.set(s.id, { ...s }); return true; }
  async loadSession(id: string) { const s = this.sessions.get(id); return s ? { ...s } : undefined; }
  async deleteSession(id: string) { return this.sessions.delete(id); }
  async deleteSessions(ids: string[]) { ids.forEach((id) => this.sessions.delete(id)); return true; }
  async findSessionsByShop(shop: string) { return [...this.sessions.values()].filter((s) => s.shop === shop); }
  extra() { return "kept"; }
}

const SHOP = "wrapped.myshopify.com";

function setup(expiresInMs: number) {
  const endpoint = new StrictTokenEndpoint(10);
  const base = new MapStorage();
  const t = endpoint.issue(SHOP, expiresInMs);
  base.sessions.set(t.id, { id: t.id, shop: SHOP, isOnline: false, accessToken: t.accessToken, expires: t.expires!, refreshToken: t.refreshToken!, refreshTokenExpires: t.refreshTokenExpires! });
  base.sessions.set("online_1", { id: "online_1", shop: SHOP, isOnline: true, accessToken: "online-token", expires: new Date(Date.now() - 1000) });
  const keeper = createTokenKeeper({ store: sdkStorageTokenStore(base), lease: new MemoryLease(), reauth: new MemoryReauthRegistry(), refresh: endpoint.refresh, pollMs: 5 });
  return { endpoint, base, wrapped: withRefreshLease(base, keeper), t };
}

describe("withRefreshLease", () => {
  it("refreshes an offline session in the window before the SDK sees it, once for 10 parallel loads", async () => {
    const { endpoint, wrapped } = setup(3 * 60_000);
    const loaded = await Promise.all(Array.from({ length: 10 }, () => wrapped.loadSession(`offline_${SHOP}`)));
    expect(endpoint.calls).toBe(1);
    for (const s of loaded) {
      // the SDK refreshes when isExpired(5 min) is true; it must not be
      expect(s!.expires!.getTime() - Date.now()).toBeGreaterThan(5 * 60_000);
      expect(s!.refreshToken).toBe("shprt_2");
    }
  });

  it("does not touch online sessions", async () => {
    const { endpoint, wrapped } = setup(3 * 60_000);
    expect((await wrapped.loadSession("online_1"))?.accessToken).toBe("online-token");
    expect(endpoint.calls).toBe(0);
  });

  it("a shop whose refresh token was rejected loads as no session", async () => {
    const { endpoint, wrapped, t } = setup(60_000);
    endpoint.revoke(t.refreshToken!);
    expect(await wrapped.loadSession(`offline_${SHOP}`)).toBeUndefined();
  });

  it("keeps every other method and property of the storage", async () => {
    const { wrapped, base } = setup(50 * 60_000);
    expect((wrapped as MapStorage).extra()).toBe("kept");
    expect(await wrapped.findSessionsByShop(SHOP)).toHaveLength(2);
    await wrapped.deleteSession("online_1");
    expect(base.sessions.has("online_1")).toBe(false);
  });

  it("falls back to the plain load and reports when the keeper fails for another reason", async () => {
    const base = new MapStorage();
    base.sessions.set(`offline_${SHOP}`, { id: `offline_${SHOP}`, shop: SHOP, isOnline: false, accessToken: "a" });
    const errors: unknown[] = [];
    const wrapped = withRefreshLease(base, { ensureFresh: async () => { throw new Error("db down"); } }, { onError: (e) => errors.push(e) });
    expect((await wrapped.loadSession(`offline_${SHOP}`))?.accessToken).toBe("a");
    expect(errors).toHaveLength(1);
  });
});
