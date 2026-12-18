import { describe, expect, it } from "vitest";
import { analyzeApp } from "../src/analyze.js";
import { makeApp, PACKAGE_JSON, SHOPIFY_SERVER } from "./helpers.js";

const sites = (files: Record<string, string>, base?: Record<string, string>) => analyzeApp(makeApp(files, base)).sites;

describe("positives: raw stored-token Admin API calls", () => {
  it("inline read + X-Shopify-Access-Token header in an app-proxy loader", () => {
    const [site, ...rest] = sites({
      "app/routes/apps.proxy.products.ts": `import prisma from "../db.server";
export const loader = async ({ request }: { request: Request }) => {
  const shop = new URL(request.url).searchParams.get("shop") ?? "";
  const session = await prisma.session.findFirst({ where: { shop, isOnline: false } });
  if (!session) return new Response("no session", { status: 401 });
  const res = await fetch(\`https://\${shop}/admin/api/2026-10/graphql.json\`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": session.accessToken },
    body: JSON.stringify({ query: "{ shop { name } }" }),
  });
  return res;
};`,
    });
    expect(rest).toHaveLength(0);
    expect(site).toMatchObject({ action: "rewrite", confidence: "high", shop: "shop", kind: "session-read" });
    expect(site!.evidence).toContain("X-Shopify-Access-Token header");
  });

  it("helper that returns the session: one fix, callers listed", () => {
    const [site] = sites({
      "app/utils/session.server.js": `import prisma from "../db.server";
export async function getValidSession(shop) {
  const offline = await prisma.session.findFirst({ where: { shop, id: { startsWith: "offline_" } } });
  return offline;
}`,
      "app/routes/api.a.js": `import { getValidSession } from "../utils/session.server";
export async function loader({ request }) {
  const shop = new URL(request.url).searchParams.get("shop");
  const session = await getValidSession(shop);
  return fetch(\`https://\${shop}/admin/api/2026-10/products.json\`, { headers: { "X-Shopify-Access-Token": session.accessToken } });
}`,
      "app/routes/api.b.js": `import { getValidSession } from "../utils/session.server";
export async function loader({ params }) {
  const s = await getValidSession(params.shop);
  return s?.accessToken ? fetch("https://x.myshopify.com/admin/api/2026-10/shop.json", { headers: { "X-Shopify-Access-Token": s.accessToken } }) : null;
}`,
    });
    expect(site).toMatchObject({ action: "rewrite", confidence: "high", file: "app/utils/session.server.js" });
    expect(site!.callers).toHaveLength(2);
  });

  it("token getter passed to a local adminGraphql() wrapper", () => {
    const [site] = sites({
      "app/routes/api.search.ts": `import prisma from "../db.server";
async function getOfflineAccessToken(shop: string) {
  const sess = await prisma.session.findFirst({ where: { shop, isOnline: false }, select: { accessToken: true } });
  return sess?.accessToken || null;
}
async function adminGraphql(shop: string, accessToken: string, query: string) {
  return fetch(\`https://\${shop}/admin/api/2026-10/graphql.json\`, { method: "POST", headers: { "X-Shopify-Access-Token": accessToken }, body: query });
}
export async function action({ request }: { request: Request }) {
  const shop = "a.myshopify.com";
  const token = await getOfflineAccessToken(shop);
  if (!token) return null;
  return adminGraphql(shop, token, "{ shop { id } }");
}`,
    });
    expect(site).toMatchObject({ action: "rewrite", confidence: "high" });
    expect(site!.evidence.join(" ")).toMatch(/adminGraphql/);
  });

  it("Promise.all destructuring, .catch(() => null) tail, and findMany(...).find(...) chains", () => {
    const found = sites({
      "app/routes/a.ts": `import prisma from "../db.server";
export async function loader({ shop }: { shop: string }) {
  const [settings, session] = await Promise.all([
    prisma.setting.findUnique({ where: { shop } }),
    prisma.session.findFirst({ where: { shop, isOnline: false }, select: { accessToken: true } }),
  ]);
  return fetch(\`https://\${shop}/admin/api/2026-10/shop.json\`, { headers: { "X-Shopify-Access-Token": session?.accessToken ?? "" } });
}`,
      "app/routes/b.ts": `import db from "../db.server";
export async function loader({ shop }: { shop: string }) {
  const session = await db.session.findFirst({ where: { shop } }).catch(() => null);
  const token = session?.accessToken || process.env.ADMIN_TOKEN;
  return fetch(\`https://\${shop}/admin/api/2026-10/shop.json\`, { headers: { "X-Shopify-Access-Token": token ?? "" } });
}`,
      "app/tags.js": `import prisma from "./db.server";
export async function tag(shop) {
  const sessions = await prisma.session.findMany({ where: { shop }, take: 10 });
  const offline = sessions.find((s) => s.isOnline === false && s.accessToken);
  const accessToken = (offline || sessions[0])?.accessToken || null;
  return fetch(\`https://\${shop}/admin/api/2026-10/graphql.json\`, { headers: { "X-Shopify-Access-Token": accessToken } });
}`,
    });
    expect(found.map((s) => [s.file, s.action, s.confidence])).toEqual([
      ["app/routes/a.ts", "rewrite", "high"],
      ["app/routes/b.ts", "rewrite", "high"],
      ["app/tags.js", "rewrite", "high"],
    ]);
  });

  it("offline id template literal gives the shop", () => {
    const [site] = sites({
      "app/jobs/sync.ts": `import prisma from "../db.server";
export async function sync(shopDomain: string) {
  const s = await prisma.session.findUnique({ where: { id: \`offline_\${shopDomain}\` } });
  return new Request("https://x/admin/api/2026-10/graphql.json", { headers: { "X-Shopify-Access-Token": s!.accessToken } });
}`,
    });
    expect(site).toMatchObject({ action: "rewrite", shop: "shopDomain" });
  });
});

describe("flags: needs a human", () => {
  it("afterAuth copy into another table, and reads of that copy", () => {
    const found = sites({
      "app/services/store.server.ts": `import prisma from "../db.server";
export async function saveStore(session: { shop: string; accessToken?: string }) {
  await prisma.store.upsert({ where: { shop: session.shop }, create: { shop: session.shop, accessToken: session.accessToken ?? null }, update: { accessToken: session.accessToken ?? null } });
}
export async function uninstall(shop: string) {
  await prisma.store.update({ where: { shop }, data: { accessToken: null } });
}
export async function client(shop: string) {
  const store = await prisma.store.findUnique({ where: { shop } });
  return { token: store?.accessToken };
}`,
    });
    expect(found.map((s) => [s.kind, s.action])).toEqual([
      ["token-copy-write", "flag"],
      ["token-copy-read", "flag"],
    ]);
  });

  it("hand-rolled refresh next to the SDK is flagged, not rewritten", () => {
    const [site] = sites({
      "app/utils/token.server.ts": `import prisma from "../db.server";
async function refreshOfflineToken(shop: string, rt: string) { return fetch(\`https://\${shop}/admin/oauth/access_token\`, { method: "POST", body: JSON.stringify({ grant_type: "refresh_token", refresh_token: rt }) }); }
export async function getAdminToken(shop: string) {
  const s = await prisma.session.findFirst({ where: { shop, isOnline: false } });
  if (!s) return null;
  if (s.expires && s.expires.getTime() < Date.now() + 60_000 && s.refreshToken) await refreshOfflineToken(shop, s.refreshToken);
  return fetch(\`https://\${shop}/admin/api/2026-10/shop.json\`, { headers: { "X-Shopify-Access-Token": s.accessToken } });
}`,
    });
    expect(site).toMatchObject({ action: "flag" });
    expect(site!.note).toMatch(/refreshes by hand/);
  });

  it("raw SQL on the session table, a read without a shop, and ops scripts", () => {
    const found = sites({
      "app/routes/debug.ts": `import prisma from "../db.server";
export async function loader() {
  const rows = await prisma.$queryRaw\`SELECT "shop", "accessToken" FROM "Session" LIMIT 1\`;
  return rows;
}`,
      "app/routes/any.ts": `import prisma from "../db.server";
export async function loader() {
  const s = await prisma.session.findFirst({ where: { isOnline: false } });
  return fetch("https://x.myshopify.com/admin/api/2026-10/shop.json", { headers: { "X-Shopify-Access-Token": s?.accessToken ?? "" } });
}`,
      "scripts/backfill.mjs": `import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const s = await prisma.session.findFirst({ where: { shop: process.env.SHOP } });
await fetch("https://x.myshopify.com/admin/api/2026-10/shop.json", { headers: { "X-Shopify-Access-Token": s.accessToken } });`,
    });
    expect(found.map((s) => [s.file, s.kind, s.action])).toEqual([
      ["app/routes/any.ts", "session-read", "flag"],
      ["app/routes/debug.ts", "raw-sql", "flag"],
      ["scripts/backfill.mjs", "session-read", "flag"],
    ]);
  });
});

describe("negatives: must stay untouched", () => {
  it("sessions from authenticate.admin / unauthenticated.admin are never touched", () => {
    expect(
      sites({
        "app/routes/app._index.tsx": `import { authenticate, unauthenticated } from "../shopify.server";
export const loader = async ({ request }: { request: Request }) => {
  const { admin, session } = await authenticate.admin(request);
  const { session: offline } = await unauthenticated.admin(session.shop);
  await fetch(\`https://\${session.shop}/admin/api/2026-10/shop.json\`, { headers: { "X-Shopify-Access-Token": offline.accessToken! } });
  return admin.graphql("{ shop { name } }");
};`,
      }),
    ).toEqual([]);
  });

  it("existence checks, online reads and token-free selects are ok", () => {
    const found = sites({
      "app/routes/api.check.ts": `import db from "../db.server";
export async function loader({ shop }: { shop: string }) {
  const installed = await db.session.findFirst({ where: { shop } });
  if (!installed) return new Response("not installed", { status: 404 });
  const online = await db.session.findFirst({ where: { shop, isOnline: true } });
  const scopes = await db.session.findFirst({ where: { shop }, select: { scope: true } });
  return Response.json({ ok: true, user: online?.userId, scopes: scopes?.scope });
}`,
    });
    expect(found.every((s) => s.action === "skip")).toBe(true);
    expect(found).toHaveLength(3);
  });

  it("remix cookie sessions (session.get) are not Prisma reads", () => {
    expect(sites({ "app/routes/x.ts": `export async function loader({ context }: any) { return context.session.get("user"); }` })).toEqual([]);
  });
});

describe("config checks", () => {
  it("reports flag, SDK and storage problems", () => {
    const dir = makeApp(
      {},
      {
        "package.json": JSON.stringify({ dependencies: { "@shopify/shopify-app-remix": "^3.4.0", "@shopify/shopify-app-session-storage-prisma": "^6.0.9" } }),
        "app/shopify.server.ts": SHOPIFY_SERVER.replace("future: { expiringOfflineAccessTokens: true },", "future: { unstable_newEmbeddedAuthStrategy: true },"),
        "prisma/schema.prisma": 'datasource db {\n  provider = "sqlite"\n  url = "file:dev.sqlite"\n}\nmodel Session {\n  id String @id\n  shop String\n  accessToken String\n  expires DateTime?\n}\n',
      },
    );
    const { config } = analyzeApp(dir);
    expect(config).toMatchObject({ framework: "remix", sdkSupportsExpiring: false, futureFlag: "absent", storageKeepsRefreshToken: false, sessionHasRefreshColumns: false, prismaProvider: "sqlite" });
    expect(config.problems).toHaveLength(4);
    expect(config.problems.join("\n")).toMatch(/delisted Jan 1 2027.*403 from Apr 1 2027/);
  });

  it("a ready template app has no problems", () => {
    const { config } = analyzeApp(makeApp({}, { "package.json": PACKAGE_JSON }));
    expect(config).toMatchObject({ futureFlag: "on", sdkSupportsExpiring: true, storageKeepsRefreshToken: true, problems: [] });
  });
});
