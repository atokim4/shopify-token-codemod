// End to end: the fixture app before and after `--write`, running for real. Real
// @shopify/shopify-app-react-router 4.0.6 + PrismaSessionStorage 11 + Prisma 6 on SQLite; only Shopify is
// stubbed (token endpoint with strict rotation, Admin API that accepts only the newest access token).
// The stored offline token expired a minute ago; 4 raw-read route calls and 4 SDK unauthenticated.admin()
// calls arrive together.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCodemod } from "../src/run.js";
import { writeApp } from "./fixture-app.js";

const ROOT = join(import.meta.dirname, "../../..");
const scratch = mkdtempSync(join(ROOT, ".tmp-e2e-"));
const SHOP = "e2e-shop.myshopify.com";
const SECRET = "stub-secret-not-real";
const RUNS = 10;

/** Shopify, as far as these calls can tell. */
class FakeShopify {
  seq = 0;
  live = { access: "shpat_0", refresh: "shprt_0" };
  /** access token -> expiry (ms). The seeded token expired a minute ago. */
  expiry = new Map<string, number>();
  refreshCalls = 0;
  invalidGrant = 0;
  apiOk = 0;
  api401 = 0;

  reset() {
    Object.assign(this, { seq: 0, live: { access: "shpat_0", refresh: "shprt_0" }, refreshCalls: 0, invalidGrant: 0, apiOk: 0, api401: 0 });
    this.expiry = new Map([["shpat_0", Date.now() - 60_000]]);
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== SHOP) throw new Error(`unexpected request ${url.href}`);
    if (url.pathname === "/admin/oauth/access_token") {
      const body = JSON.parse(await request.text());
      this.refreshCalls += 1;
      if (body.grant_type !== "refresh_token" || body.refresh_token !== this.live.refresh) {
        this.invalidGrant += 1;
        await new Promise((r) => setTimeout(r, 40));
        return Response.json({ error: "invalid_grant" }, { status: 401 });
      }
      this.seq += 1;
      this.live = { access: `shpat_${this.seq}`, refresh: `shprt_${this.seq}` };
      this.expiry.set(this.live.access, Date.now() + 3_600_000);
      const reply = { access_token: this.live.access, expires_in: 3600, refresh_token: this.live.refresh, refresh_token_expires_in: 7_776_000, scope: "read_products" };
      await new Promise((r) => setTimeout(r, 40));
      return Response.json(reply);
    }
    if (url.pathname.startsWith("/admin/api/")) {
      const token = request.headers.get("X-Shopify-Access-Token") ?? "";
      const ok = (this.expiry.get(token) ?? 0) > Date.now();
      if (ok) this.apiOk += 1;
      else this.api401 += 1;
      return ok ? Response.json({ data: { shop: { name: "E2E" } }, products: [] }) : Response.json({ errors: "[API] Invalid API key or access token" }, { status: 401 });
    }
    throw new Error(`unexpected request ${url.href}`);
  };
}

const shopify = new FakeShopify();
const realFetch = globalThis.fetch;
const dbFile = join(scratch, "e2e.sqlite");

beforeAll(() => {
  process.env.TEST_DATABASE_URL = `file:${dbFile}`;
  process.env.SHOPIFY_API_KEY = "stub-key";
  process.env.SHOPIFY_API_SECRET = SECRET;
  process.env.SHOPIFY_APP_URL = "https://app.example.test";
  process.env.SCOPES = "read_products";
  execFileSync(join(ROOT, "node_modules/.bin/prisma"), ["db", "push", "--skip-generate", "--schema", join(import.meta.dirname, "template.prisma")], {
    env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    stdio: "pipe",
  });
  // The SDK's fetch adapter binds the global fetch when it is first imported.
  globalThis.fetch = shopify.fetch as typeof fetch;
}, 120_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  const db = (globalThis as { prismaGlobal?: { $disconnect(): Promise<void> } }).prismaGlobal;
  await db?.$disconnect();
  rmSync(scratch, { recursive: true, force: true });
});

interface AppModules {
  shopify: { unauthenticated: { admin(shop: string): Promise<{ admin: { graphql(q: string): Promise<Response> } }> } };
  proxy: { loader(args: { request: Request }): Promise<Response> };
  sync: { action(args: { params: { shop: string } }): Promise<Response> };
  prisma: any;
}

async function load(dir: string): Promise<AppModules> {
  const imp = (p: string) => import(pathToFileURL(join(dir, p)).href);
  return {
    shopify: (await imp("app/shopify.server.ts")).default,
    proxy: await imp("app/routes/apps.proxy.products.ts"),
    sync: await imp("app/routes/api.sync.ts"),
    prisma: (await imp("app/db.server.ts")).default,
  };
}

async function oneRun(app: AppModules) {
  shopify.reset();
  await app.prisma.shopifyTokenLease.deleteMany();
  await app.prisma.session.deleteMany();
  await app.prisma.session.create({
    data: {
      id: `offline_${SHOP}`, shop: SHOP, state: "", isOnline: false, scope: "read_products", accessToken: "shpat_0",
      expires: new Date(Date.now() - 60_000), refreshToken: "shprt_0", refreshTokenExpires: new Date(Date.now() + 86_400_000),
    },
  });
  const status = (p: Promise<Response>) => p.then((r) => r.status, (e) => (e instanceof Response ? e.status : 500));
  const calls = [
    ...[0, 1].map(() => status(app.proxy.loader({ request: new Request(`https://app.example.test/apps/proxy?shop=${SHOP}`) }))),
    ...[0, 1].map(() => status(app.sync.action({ params: { shop: SHOP } }))),
    ...[0, 1, 2, 3].map(() => status(app.shopify.unauthenticated.admin(SHOP).then(({ admin }) => admin.graphql("{ shop { name } }")))),
  ];
  const results = await Promise.all(calls);
  const stored = await app.prisma.session.findUnique({ where: { id: `offline_${SHOP}` } });
  return {
    failedCalls: results.filter((s) => s !== 200).length,
    refreshCalls: shopify.refreshCalls,
    invalidGrant: shopify.invalidGrant,
    storedRefreshDead: stored?.refreshToken !== shopify.live.refresh,
  };
}

async function runMany(app: AppModules) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await oneRun(app));
  return {
    runsWithFailedCall: runs.filter((r) => r.failedCalls > 0).length,
    failedCalls: runs.reduce((n, r) => n + r.failedCalls, 0),
    runsWithDuplicateRefresh: runs.filter((r) => r.refreshCalls > 1).length,
    invalidGrant: runs.reduce((n, r) => n + r.invalidGrant, 0),
    runsLostRefreshToken: runs.filter((r) => r.storedRefreshDead).length,
  };
}

describe("fixture app under load with an expired offline token (8 concurrent calls, 10 runs)", () => {
  let before: Awaited<ReturnType<typeof runMany>>;

  it("before the codemod: raw reads send the expired token and SDK refreshes collide", async () => {
    // the usual starting point: the flag is already on (SDK paths refresh), raw reads are not fixed
    const dir = writeApp(join(scratch, "before"));
    const server = join(dir, "app/shopify.server.ts");
    writeFileSync(server, readFileSync(server, "utf8").replace("distribution: AppDistribution.AppStore,", "distribution: AppDistribution.AppStore,\n  future: { expiringOfflineAccessTokens: true },"));
    before = await runMany(await load(dir));
    console.log("before", JSON.stringify(before));
    // all 4 raw-read calls fail every run (expired token), whatever the SDK does
    expect(before.failedCalls).toBeGreaterThanOrEqual(4 * RUNS);
  }, 120_000);

  it("after --write: every call succeeds with one refresh per run and the stored refresh token stays live", async () => {
    const dir = writeApp(join(scratch, "after"));
    runCodemod(dir, { write: true, setFlag: true });
    expect(readFileSync(join(dir, "app/shopify.server.ts"), "utf8")).toContain("future: { expiringOfflineAccessTokens: true }");
    const after = await runMany(await load(dir));
    console.log("after", JSON.stringify(after));
    expect(after).toEqual({ runsWithFailedCall: 0, failedCalls: 0, runsWithDuplicateRefresh: 0, invalidGrant: 0, runsLostRefreshToken: 0 });
  }, 120_000);
});
