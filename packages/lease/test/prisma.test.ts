// prismaSessionStore + prismaLease against real Prisma 6.19 clients: SQLite (the app template's default)
// and Postgres 18 (embedded). Schemas in test/prisma/*.prisma, pushed with `prisma db push`.
import EmbeddedPostgres from "embedded-postgres";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTokenKeeper } from "../src/keeper.js";
import { prismaLease, prismaSessionStore } from "../src/prisma.js";
import { ShopNeedsReauthError } from "../src/errors.js";
import type { StoredToken } from "../src/types.js";
import { StrictTokenEndpoint } from "./stub.js";
import { PrismaClient as SqliteClient } from "./prisma/generated-sqlite/index.js";
import { PrismaClient as PgClient } from "./prisma/generated-postgresql/index.js";

const root = resolve(import.meta.dirname, "../../..");
const prismaBin = join(root, "node_modules/.bin/prisma");
const SHOP = "prisma-shop.myshopify.com";

type AnyClient = SqliteClient | PgClient;

function push(schema: string, url: string) {
  execFileSync(prismaBin, ["db", "push", "--skip-generate", "--accept-data-loss", "--schema", schema], {
    env: { ...process.env, TEST_DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    stdio: "pipe",
  });
}

const tmp = mkdtempSync(join(tmpdir(), "token-lease-prisma-"));
const PG_PORT = 55000 + Math.floor(Math.random() * 900);
const pgServer = new EmbeddedPostgres({ databaseDir: join(tmp, "pg"), port: PG_PORT, user: "lease", password: "lease", persistent: false, onLog: () => {} });

const dialects: { name: string; url: string; make: () => AnyClient; schema: string }[] = [
  {
    name: "sqlite",
    url: `file:${join(tmp, "dev.sqlite")}`,
    schema: join(import.meta.dirname, "prisma/sqlite.prisma"),
    make: () => new SqliteClient({ datasourceUrl: `file:${join(tmp, "dev.sqlite")}?connection_limit=1&socket_timeout=10` }),
  },
  {
    name: "postgresql",
    url: `postgresql://lease:lease@127.0.0.1:${PG_PORT}/postgres?options=-c%20timezone%3DAsia%2FTashkent`,
    schema: join(import.meta.dirname, "prisma/postgresql.prisma"),
    make: () => new PgClient({ datasourceUrl: `postgresql://lease:lease@127.0.0.1:${PG_PORT}/postgres?connection_limit=5&options=-c%20timezone%3DAsia%2FTashkent` }),
  },
];

const clients: AnyClient[] = [];
const client = (d: (typeof dialects)[number]) => {
  const c = d.make();
  clients.push(c);
  return c;
};

beforeAll(async () => {
  await pgServer.initialise();
  await pgServer.start();
  for (const d of dialects) push(d.schema, d.url);
}, 120_000);

afterAll(async () => {
  await Promise.all(clients.map((c) => c.$disconnect()));
  await pgServer.stop();
  rmSync(tmp, { recursive: true, force: true });
});

async function seed(db: AnyClient, t: StoredToken) {
  await (db as SqliteClient).session.create({
    data: { id: t.id, shop: t.shop, state: "", accessToken: t.accessToken, expires: t.expires, refreshToken: t.refreshToken, refreshTokenExpires: t.refreshTokenExpires },
  });
}

for (const d of dialects) {
  describe(`prisma backends on ${d.name}`, () => {
    let db: AnyClient;
    beforeAll(() => {
      db = client(d);
    });
    beforeEach(async () => {
      await (db as SqliteClient).session.deleteMany();
      await (db as SqliteClient).shopifyTokenLease.deleteMany();
    });

    it("store: load maps the template row; swap is a CAS on the refresh token", async () => {
      const store = prismaSessionStore(db.session);
      expect(await store.load(SHOP)).toBeNull();
      const expires = new Date("2027-01-01T00:00:00.123Z");
      await seed(db, { id: `offline_${SHOP}`, shop: SHOP, accessToken: "a1", expires, refreshToken: "r1", refreshTokenExpires: null });
      const current = (await store.load(SHOP))!;
      expect(current).toMatchObject({ accessToken: "a1", refreshToken: "r1", refreshTokenExpires: null });
      expect(current.expires?.toISOString()).toBe(expires.toISOString());

      const next = { accessToken: "a2", expires: new Date("2027-04-01T10:00:00.000Z"), refreshToken: "r2", refreshTokenExpires: new Date("2027-06-30T00:00:00.000Z") };
      expect(await store.swap(current, next)).toBe(true);
      expect(await store.swap(current, { ...next, accessToken: "a3", refreshToken: "r3" })).toBe(false);
      const after = (await store.load(SHOP))!;
      expect(after).toMatchObject({ accessToken: "a2", refreshToken: "r2" });
      expect(after.expires?.toISOString()).toBe("2027-04-01T10:00:00.000Z");
    });

    it("store: a legacy row without a refresh token swaps only from null", async () => {
      await seed(db, { id: `offline_${SHOP}`, shop: SHOP, accessToken: "legacy", expires: null, refreshToken: null, refreshTokenExpires: null });
      const store = prismaSessionStore(db.session);
      const current = (await store.load(SHOP))!;
      const grant = { accessToken: "a2", expires: new Date(Date.now() + 3_600_000), refreshToken: "r2", refreshTokenExpires: null };
      expect(await store.swap(current, grant)).toBe(true);
      expect(await store.swap(current, grant)).toBe(false);
    });

    it("lease: one holder, release by holder only, takeover after expiry, re-auth mark round trip", async () => {
      const l = prismaLease(db.shopifyTokenLease);
      expect(await l.tryAcquire(SHOP, "a", 60_000)).toBe(true);
      expect(await l.tryAcquire(SHOP, "b", 60_000)).toBe(false);
      await l.release(SHOP, "b");
      expect(await l.tryAcquire(SHOP, "b", 60_000)).toBe(false);
      await l.release(SHOP, "a");
      expect(await l.tryAcquire(SHOP, "b", 1)).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(await l.tryAcquire(SHOP, "c", 60_000)).toBe(true);

      expect(await l.get(SHOP)).toBeNull();
      await l.mark(SHOP, { reason: "refresh rejected: 401 invalid_grant", refreshTokenHash: "abc", at: new Date() });
      expect(await l.get(SHOP)).toMatchObject({ refreshTokenHash: "abc" });
      // marking a shop that has no lease row yet creates it
      await l.mark("fresh.myshopify.com", { reason: "x", refreshTokenHash: "def", at: new Date() });
      expect(await l.get("fresh.myshopify.com")).toMatchObject({ refreshTokenHash: "def" });
      await l.clear(SHOP);
      expect(await l.get(SHOP)).toBeNull();
    });

    it("lease: 30 concurrent first claims from 3 clients, exactly one wins", async () => {
      const leases = [client(d), client(d), client(d)].map((c) => prismaLease(c.shopifyTokenLease));
      const wins = await Promise.all(Array.from({ length: 30 }, (_, i) => leases[i % 3]!.tryAcquire(SHOP, `h${i}`, 60_000)));
      expect(wins.filter(Boolean)).toHaveLength(1);
    });

    it("keeper: 2 instances x 10 callers inside the SDK window make one refresh, no lost refresh token", async () => {
      const endpoint = new StrictTokenEndpoint(50);
      await seed(db, endpoint.issue(SHOP, 2 * 60_000));
      const instances = [client(d), client(d)].map((c) =>
        createTokenKeeper({
          store: prismaSessionStore(c.session),
          lease: prismaLease(c.shopifyTokenLease),
          reauth: prismaLease(c.shopifyTokenLease),
          refresh: endpoint.refresh,
          pollMs: 10,
        }),
      );
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => instances[i % 2]!.ensureFresh(SHOP)));
      expect(endpoint.calls).toBe(1);
      expect(endpoint.rejected).toBe(0);
      expect(results.every((r) => r?.accessToken === "shpat_2")).toBe(true);
      const stored = await prismaSessionStore(db.session).load(SHOP);
      expect(stored?.refreshToken).toBe("shprt_2");
      await expect(endpoint.refresh(SHOP, stored!.refreshToken!)).resolves.toBeTruthy();
    });

    it("keeper: a rejected refresh token marks the shop for every instance", async () => {
      const endpoint = new StrictTokenEndpoint(10);
      const t = endpoint.issue(SHOP, 60_000);
      await seed(db, t);
      endpoint.revoke(t.refreshToken!);
      const make = () => {
        const c = client(d);
        return createTokenKeeper({ store: prismaSessionStore(c.session), lease: prismaLease(c.shopifyTokenLease), reauth: prismaLease(c.shopifyTokenLease), refresh: endpoint.refresh, rejectedRecheckMs: 50, pollMs: 10 });
      };
      await expect(make().ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
      await expect(make().ensureFresh(SHOP)).rejects.toBeInstanceOf(ShopNeedsReauthError);
      expect(endpoint.calls).toBe(1);
    });
  });
}
