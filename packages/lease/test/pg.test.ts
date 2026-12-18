// Runs against a real Postgres 18 (embedded-postgres binaries), with the session TimeZone set away from
// UTC on purpose: Prisma's DateTime columns are timestamp(3) without time zone holding UTC.
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTokenKeeper } from "../src/keeper.js";
import { pgAdvisoryLease, pgLease, pgSessionStore } from "../src/pg.js";
import { ShopNeedsReauthError } from "../src/errors.js";
import { StrictTokenEndpoint } from "./stub.js";

const PORT = 54000 + Math.floor(Math.random() * 900);
const dataDir = mkdtempSync(join(tmpdir(), "token-lease-pg-"));
const server = new EmbeddedPostgres({ databaseDir: dataDir, port: PORT, user: "lease", password: "lease", persistent: false, onLog: () => {} });
const pools: pg.Pool[] = [];
const newPool = (max = 10) => {
  const p = new pg.Pool({ host: "127.0.0.1", port: PORT, user: "lease", password: "lease", database: "postgres", max, options: "-c timezone=Asia/Tashkent" });
  p.on("error", () => {});
  pools.push(p);
  return p;
};
let db: pg.Pool;

// The Session table as the Shopify app templates' Prisma migrations create it (plus the two refresh columns).
const SESSION_DDL = `
create table "Session" (
  "id" text not null primary key, "shop" text not null, "state" text not null,
  "isOnline" boolean not null default false, "scope" text, "expires" timestamp(3),
  "accessToken" text not null, "userId" bigint, "firstName" text, "lastName" text, "email" text,
  "accountOwner" boolean not null default false, "locale" text, "collaborator" boolean default false,
  "emailVerified" boolean default false, "refreshToken" text, "refreshTokenExpires" timestamp(3)
)`;

const SHOP = "pg-shop.myshopify.com";
const lease = () => pgLease(db);

async function seed(token: { id: string; shop: string; accessToken: string; expires: Date | null; refreshToken: string | null; refreshTokenExpires: Date | null }) {
  // write the way Prisma does: the UTC wall clock into a naive timestamp
  const naive = (d: Date | null) => (d ? d.toISOString().replace("Z", "") : null);
  await db.query(
    `insert into "Session" (id, shop, state, "isOnline", "accessToken", expires, "refreshToken", "refreshTokenExpires")
     values ($1, $2, '', false, $3, $4::timestamp, $5, $6::timestamp)`,
    [token.id, token.shop, token.accessToken, naive(token.expires), token.refreshToken, naive(token.refreshTokenExpires)],
  );
}

beforeAll(async () => {
  await server.initialise();
  await server.start();
  db = newPool();
  await db.query(SESSION_DDL);
  await lease().ensureSchema();
});

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await server.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.query(`truncate "Session", shopify_token_lease`);
});

describe("pgSessionStore", () => {
  it("reads Prisma's naive UTC timestamps correctly under a non-UTC session TimeZone", async () => {
    const expires = new Date("2027-01-01T00:00:00.123Z");
    await seed({ id: `offline_${SHOP}`, shop: SHOP, accessToken: "a1", expires, refreshToken: "r1", refreshTokenExpires: null });
    const t = await pgSessionStore(db).load(SHOP);
    expect(t?.expires?.toISOString()).toBe(expires.toISOString());
    expect(t?.refreshTokenExpires).toBeNull();
  });

  it("swap writes all four fields in one guarded UPDATE and refuses a stale refresh token", async () => {
    await seed({ id: `offline_${SHOP}`, shop: SHOP, accessToken: "a1", expires: new Date(), refreshToken: "r1", refreshTokenExpires: null });
    const store = pgSessionStore(db);
    const current = (await store.load(SHOP))!;
    const next = { accessToken: "a2", expires: new Date("2027-04-01T10:00:00.000Z"), refreshToken: "r2", refreshTokenExpires: new Date("2027-06-30T10:00:00.000Z") };
    expect(await store.swap(current, next)).toBe(true);
    expect(await store.swap(current, { ...next, accessToken: "a3", refreshToken: "r3" })).toBe(false);
    const after = (await store.load(SHOP))!;
    expect(after).toMatchObject({ accessToken: "a2", refreshToken: "r2" });
    expect(after.expires?.toISOString()).toBe("2027-04-01T10:00:00.000Z");
    // what Prisma will read back: the UTC wall clock
    const { rows } = await db.query(`select to_char(expires, 'YYYY-MM-DD HH24:MI') as v from "Session"`);
    expect(rows[0].v).toBe("2027-04-01 10:00");
  });

  it("returns null for a shop without an offline row", async () => {
    expect(await pgSessionStore(db).load("nobody.myshopify.com")).toBeNull();
  });

  it("rejects unsafe identifiers", () => {
    expect(() => pgSessionStore(db, { table: 'Session"; drop table x; --' })).toThrow(/Unsafe/);
  });
});

describe("pgLease", () => {
  it("one holder at a time, released only by its holder, taken over after expiry", async () => {
    const l = lease();
    expect(await l.tryAcquire(SHOP, "a", 60_000)).toBe(true);
    expect(await l.tryAcquire(SHOP, "b", 60_000)).toBe(false);
    await l.release(SHOP, "b");
    expect(await l.tryAcquire(SHOP, "b", 60_000)).toBe(false);
    await l.release(SHOP, "a");
    expect(await l.tryAcquire(SHOP, "b", 1)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(await l.tryAcquire(SHOP, "c", 60_000)).toBe(true);
  });

  it("50 concurrent claims from 5 pools: exactly one wins", async () => {
    const leases = Array.from({ length: 5 }, () => pgLease(newPool(10)));
    const wins = await Promise.all(Array.from({ length: 50 }, (_, i) => leases[i % 5]!.tryAcquire(SHOP, `h${i}`, 60_000)));
    expect(wins.filter(Boolean)).toHaveLength(1);
  });

  it("stores, reads and clears a re-auth mark next to the lease", async () => {
    const l = lease();
    await l.tryAcquire(SHOP, "a", 60_000);
    await l.mark(SHOP, { reason: "refresh rejected: 401 invalid_grant", refreshTokenHash: "abc", at: new Date() });
    expect(await l.get(SHOP)).toMatchObject({ reason: "refresh rejected: 401 invalid_grant", refreshTokenHash: "abc" });
    await l.clear(SHOP);
    expect(await l.get(SHOP)).toBeNull();
  });
});

describe("pgAdvisoryLease", () => {
  it("is exclusive across connections and frees the connection on release", async () => {
    const pool = newPool(3);
    const l = pgAdvisoryLease(pool);
    expect(await l.tryAcquire(SHOP, "a", 0)).toBe(true);
    expect(await l.tryAcquire(SHOP, "b", 0)).toBe(false);
    expect(await l.tryAcquire("other.myshopify.com", "c", 0)).toBe(true);
    expect(pool.idleCount + pool.waitingCount).toBeLessThanOrEqual(3);
    await l.release(SHOP, "a");
    expect(await l.tryAcquire(SHOP, "b", 0)).toBe(true);
    await l.release(SHOP, "b");
    await l.release("other.myshopify.com", "c");
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });
});

describe("keeper on Postgres, two app instances", () => {
  for (const kind of ["row lease", "advisory lease"] as const) {
    it(`${kind}: 2 instances x 10 concurrent callers in the SDK window make one refresh, no lost refresh token`, async () => {
      const endpoint = new StrictTokenEndpoint(50);
      await seed(endpoint.issue(SHOP, 2 * 60_000));
      const instances = [newPool(5), newPool(5)].map((p) =>
        createTokenKeeper({
          store: pgSessionStore(p),
          lease: kind === "row lease" ? pgLease(p) : pgAdvisoryLease(p),
          reauth: pgLease(p),
          refresh: endpoint.refresh,
          pollMs: 10,
        }),
      );
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => instances[i % 2]!.ensureFresh(SHOP)));
      expect(endpoint.calls).toBe(1);
      expect(endpoint.rejected).toBe(0);
      const stored = await pgSessionStore(db).load(SHOP);
      expect(stored?.refreshToken).toBe("shprt_2");
      expect(results.every((r) => r?.accessToken === "shpat_2")).toBe(true);
      // the stored refresh token is the live one: the next refresh works
      await expect(endpoint.refresh(SHOP, stored!.refreshToken!)).resolves.toBeTruthy();
    });
  }

  it("a rejected token marks the shop in Postgres for every instance", async () => {
    const endpoint = new StrictTokenEndpoint(10);
    const t = endpoint.issue(SHOP, 60_000);
    await seed(t);
    endpoint.revoke(t.refreshToken!);
    const make = () => createTokenKeeper({ store: pgSessionStore(newPool(2)), lease: lease(), reauth: lease(), refresh: endpoint.refresh, rejectedRecheckMs: 50, pollMs: 10 });
    await expect(make().ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
    await expect(make().ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
    expect(endpoint.calls).toBe(1);
  });
});
