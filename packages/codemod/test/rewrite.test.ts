import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCodemod } from "../src/run.js";
import { applyEdits } from "../src/rewrite/edits.js";
import { planSchema } from "../src/rewrite/schema.js";
import { makeApp, SHOPIFY_SERVER } from "./helpers.js";

const PROXY_ROUTE = `import prisma from "../db.server";

export const loader = async ({ request }: { request: Request }) => {
  const shop = new URL(request.url).searchParams.get("shop");
  if (!shop) return new Response("missing shop", { status: 400 });
  // offline session for the shop
  const session = await prisma.session.findFirst({ where: { shop, isOnline: false } });
  if (!session) return new Response("no session", { status: 401 });
  return fetch(\`https://\${shop}/admin/api/2026-10/graphql.json\`, {
    method: "POST",
    headers: { "X-Shopify-Access-Token": session.accessToken },
    body: JSON.stringify({ query: "{ shop { name } }" }),
  });
};
`;

const SCHEMA = `datasource db {
  provider = "sqlite"
  url      = "file:dev.sqlite"
}

model Session {
  id          String    @id
  shop        String
  state       String
  isOnline    Boolean   @default(false)
  expires     DateTime?
  accessToken String
}
`;

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const change = (r: ReturnType<typeof runCodemod>, file: string) => r.changes.find((c) => c.file === file);

describe("rewrite: inline read in a route", () => {
  it("inserts the call on its own line with the statement's indent, after the comment, and adds the import", () => {
    const dir = makeApp({ "app/routes/apps.proxy.ts": PROXY_ROUTE, "prisma/schema.prisma": SCHEMA });
    runCodemod(dir, { write: true });
    expect(read(dir, "app/routes/apps.proxy.ts")).toBe(
      PROXY_ROUTE.replace('import prisma from "../db.server";', 'import prisma from "../db.server";\nimport { ensureFreshOfflineToken } from "../shopify-token.server";').replace(
        "  // offline session for the shop\n",
        "  // offline session for the shop\n  await ensureFreshOfflineToken(shop);\n",
      ),
    );
  });

  it("dry run computes the same changes and writes nothing", () => {
    const dir = makeApp({ "app/routes/apps.proxy.ts": PROXY_ROUTE, "prisma/schema.prisma": SCHEMA });
    const dry = runCodemod(dir);
    expect(read(dir, "app/routes/apps.proxy.ts")).toBe(PROXY_ROUTE);
    expect(existsSync(join(dir, "app/shopify-token.server.ts"))).toBe(false);
    const wet = runCodemod(makeApp({ "app/routes/apps.proxy.ts": PROXY_ROUTE, "prisma/schema.prisma": SCHEMA }), { write: true });
    expect(dry.changes.map((c) => [c.file, c.after])).toEqual(wet.changes.map((c) => [c.file, c.after]));
  });

  it("is idempotent: a second run changes nothing and reports the read as already fixed", () => {
    const dir = makeApp({ "app/routes/apps.proxy.ts": PROXY_ROUTE, "prisma/schema.prisma": SCHEMA });
    runCodemod(dir, { write: true });
    const second = runCodemod(dir, { write: true });
    expect(second.changes).toEqual([]);
    expect(second.sites[0]).toMatchObject({ action: "skip" });
    expect(second.sites[0]!.note).toMatch(/already calls ensureFreshOfflineToken\(shop\)/);
  });
});

describe("rewrite: wiring", () => {
  it("generates a typed helper, wraps sessionStorage, vendors the runtime, adds the lease model and refresh columns", () => {
    const dir = makeApp({ "app/routes/apps.proxy.ts": PROXY_ROUTE, "prisma/schema.prisma": SCHEMA });
    const r = runCodemod(dir, { write: true });
    const server = read(dir, "app/shopify.server.ts");
    expect(server).toContain("sessionStorage: withRefreshLease(new PrismaSessionStorage(prisma), tokenKeeper),");
    expect(server).toContain('import { tokenKeeper, withRefreshLease } from "./shopify-token.server";');
    const helper = read(dir, "app/shopify-token.server.ts");
    expect(helper).toContain('from "./shopify-token-lease/index.js";');
    expect(helper).toContain('import prisma from "./db.server";');
    expect(helper).toContain("prismaSessionStore(prisma.session)");
    expect(helper).toContain('apiKey: process.env.SHOPIFY_API_KEY || "",');
    expect(helper).toContain('apiSecretKey: process.env.SHOPIFY_API_SECRET || "",');
    for (const f of ["index.js", "index.d.ts", "keeper.js", "prisma.js", "LICENSE"]) expect(existsSync(join(dir, "app/shopify-token-lease", f))).toBe(true);
    const schema = read(dir, "prisma/schema.prisma");
    expect(schema).toContain("model ShopifyTokenLease {");
    expect(schema).toMatch(/accessToken String\n  refreshToken        String\?\n  refreshTokenExpires DateTime\?\n}/);
    expect(r.manualSteps.join("\n")).toMatch(/prisma migrate dev --name shopify_token_lease/);
  });

  it("JS app gets a JS helper without type annotations", () => {
    const dir = makeApp(
      { "app/routes/a.js": PROXY_ROUTE.replace(": { request: Request }", "") },
      { "app/shopify.server.js": SHOPIFY_SERVER, "app/shopify.server.ts": "" },
    );
    runCodemod(dir, { write: true });
    const helper = read(dir, "app/shopify-token.server.js");
    expect(helper).not.toMatch(/: (string|TokenKeeper|Promise)/);
    expect(helper).not.toContain("type StoredToken");
  });

  it("--runtime npm imports the package and lists the install step", () => {
    const dir = makeApp({ "app/routes/apps.proxy.ts": PROXY_ROUTE });
    const r = runCodemod(dir, { write: true, runtime: "npm" });
    expect(read(dir, "app/shopify-token.server.ts")).toContain('} from "shopify-token-lease";');
    expect(existsSync(join(dir, "app/shopify-token-lease"))).toBe(false);
    expect(r.manualSteps.join("\n")).toMatch(/npm install shopify-token-lease/);
  });

  it("custom tableName and a named prisma import are carried into the helper", () => {
    const server = SHOPIFY_SERVER.replace('import prisma from "./db.server";', 'import { db as client } from "./db.server";').replace(
      "new PrismaSessionStorage(prisma)",
      'new PrismaSessionStorage(client, { tableName: "shopSession" })',
    );
    const dir = makeApp({ "app/shopify.server.ts": server, "app/routes/x.ts": PROXY_ROUTE.replace(/prisma\.session/g, "prisma.shopSession") });
    const r = runCodemod(dir, { write: true });
    const helper = read(dir, "app/shopify-token.server.ts");
    expect(helper).toContain('import { db as client } from "./db.server";');
    expect(helper).toContain("prismaSessionStore(client.shopSession)");
    expect(r.sites.find((s) => s.file === "app/routes/x.ts")).toMatchObject({ action: "rewrite" });
  });

  it("apiKey from a local constant falls back to process.env with a note", () => {
    const server = SHOPIFY_SERVER.replace("apiKey: process.env.SHOPIFY_API_KEY,", "apiKey: config.key,");
    const dir = makeApp({ "app/shopify.server.ts": server, "app/routes/x.ts": PROXY_ROUTE });
    const r = runCodemod(dir, { write: true });
    expect(read(dir, "app/shopify-token.server.ts")).toContain('apiKey: process.env.SHOPIFY_API_KEY || "",');
    expect(r.manualSteps.join("\n")).toMatch(/apiKey in shopifyApp\(\) is `config.key`/);
  });

  it("refuses to wire when PrismaClient is created inside shopify.server (would be an import cycle), and demotes the fixes", () => {
    const server = SHOPIFY_SERVER.replace('import prisma from "./db.server";', 'import { PrismaClient } from "@prisma/client";\nconst prisma = new PrismaClient();');
    const dir = makeApp({ "app/shopify.server.ts": server, "app/routes/x.ts": PROXY_ROUTE });
    const r = runCodemod(dir, { write: true });
    expect(r.changes).toEqual([]);
    expect(r.sites[0]).toMatchObject({ action: "flag" });
    expect(r.sites[0]!.note).toMatch(/move it to its own module/);
    expect(read(dir, "app/routes/x.ts")).toBe(PROXY_ROUTE);
  });

  it("refuses to wire a non-Prisma session storage", () => {
    const server = SHOPIFY_SERVER.replace("new PrismaSessionStorage(prisma)", "new MongoDBSessionStorage(url, db)");
    const dir = makeApp({ "app/shopify.server.ts": server, "app/routes/x.ts": PROXY_ROUTE });
    const r = runCodemod(dir, { write: true });
    expect(r.changes).toEqual([]);
    expect(r.manualSteps[0]).toMatch(/not new PrismaSessionStorage/);
  });
});

describe("rewrite: --set-flag", () => {
  const withFuture = (future: string) => SHOPIFY_SERVER.replace("  future: { expiringOfflineAccessTokens: true },\n", future);
  const server = (dir: string) => read(dir, "app/shopify.server.ts");

  it("adds a future block when there is none", () => {
    const dir = makeApp({ "app/shopify.server.ts": withFuture("") });
    runCodemod(dir, { write: true, setFlag: true });
    expect(server(dir)).toContain("  distribution: AppDistribution.AppStore,\n  future: { expiringOfflineAccessTokens: true },\n});");
  });

  it("flips false to true", () => {
    const dir = makeApp({ "app/shopify.server.ts": withFuture("  future: { expiringOfflineAccessTokens: false },\n") });
    runCodemod(dir, { write: true, setFlag: true });
    expect(server(dir)).toContain("future: { expiringOfflineAccessTokens: true },");
  });

  it("appends to a multi-line future block, keeping its indent and trailing comma", () => {
    const dir = makeApp({ "app/shopify.server.ts": withFuture("  future: {\n    unstable_newEmbeddedAuthStrategy: true,\n  },\n") });
    runCodemod(dir, { write: true, setFlag: true });
    expect(server(dir)).toContain("  future: {\n    unstable_newEmbeddedAuthStrategy: true,\n    expiringOfflineAccessTokens: true,\n  },");
  });

  it("without --set-flag the flag is only a manual step", () => {
    const dir = makeApp({ "app/shopify.server.ts": withFuture("") });
    const r = runCodemod(dir, { write: true });
    expect(server(dir)).not.toContain("expiringOfflineAccessTokens");
    expect(r.manualSteps.join("\n")).toMatch(/--set-flag/);
  });
});

describe("rewrite: insertion rules", () => {
  it("one call covers several reads of the same shop in one function (nested block included)", () => {
    const dir = makeApp({
      "app/utils/s.server.js": `import prisma from "../db.server";
export async function getValidSession(shop) {
  const a = await prisma.session.findFirst({ where: { shop, id: { startsWith: "offline_" } } });
  if (a?.accessToken) return a;
  if (shop) {
    const b = await prisma.session.findFirst({ where: { shop } });
    return b;
  }
  return null;
}`,
      "app/routes/r.js": `import { getValidSession } from "../utils/s.server";
export async function loader({ params }) {
  const s = await getValidSession(params.shop);
  return fetch(\`https://\${params.shop}/admin/api/2026-10/shop.json\`, { headers: { "X-Shopify-Access-Token": s.accessToken } });
}`,
    });
    runCodemod(dir, { write: true });
    expect(read(dir, "app/utils/s.server.js").match(/ensureFreshOfflineToken\(shop\)/g)).toHaveLength(1);
  });

  it("reads in sibling branches each get their own call", () => {
    const dir = makeApp({
      "app/routes/r.ts": `import prisma from "../db.server";
export async function loader({ request }: { request: Request }) {
  const shop = new URL(request.url).searchParams.get("shop") ?? "";
  let token: string | undefined;
  if (request.method === "GET") {
    token = (await prisma.session.findFirst({ where: { shop } }))?.accessToken;
  } else {
    token = (await prisma.session.findFirst({ where: { shop, isOnline: false } }))?.accessToken;
  }
  return fetch(\`https://\${shop}/admin/api/2026-10/shop.json\`, { headers: { "X-Shopify-Access-Token": token ?? "" } });
}`,
    });
    runCodemod(dir, { write: true });
    expect(read(dir, "app/routes/r.ts").match(/await ensureFreshOfflineToken\(shop\);/g)).toHaveLength(2);
  });

  it("a read inside Promise.all gets the call before the whole statement", () => {
    const dir = makeApp({
      "app/routes/r.js": `import prisma from "../db.server";
export async function loader({ params }) {
  const shop = params.shop;
  const [settings, session] = await Promise.all([
    prisma.setting.findUnique({ where: { shop } }),
    prisma.session.findFirst({ where: { shop, isOnline: false }, select: { accessToken: true } }),
  ]);
  return fetch(\`https://\${shop}/admin/api/2026-10/shop.json\`, { headers: { "X-Shopify-Access-Token": session.accessToken } });
}`,
    });
    runCodemod(dir, { write: true });
    expect(read(dir, "app/routes/r.js")).toContain("  await ensureFreshOfflineToken(shop);\n  const [settings, session] = await Promise.all([");
  });

  it("keeps the `~/` alias and explicit .js extensions the file already uses", () => {
    const route = PROXY_ROUTE.replace('import prisma from "../db.server";', 'import prisma from "~/db.server";\nimport { x } from "~/utils/x";');
    const jsExt = PROXY_ROUTE.replace('"../db.server"', '"../db.server.js"');
    const dir = makeApp({ "app/routes/a.ts": route, "app/routes/b.ts": jsExt });
    runCodemod(dir, { write: true });
    expect(read(dir, "app/routes/a.ts")).toContain('import { ensureFreshOfflineToken } from "~/shopify-token.server";');
    expect(read(dir, "app/routes/b.ts")).toContain('import { ensureFreshOfflineToken } from "../shopify-token.server.js";');
  });

  it("extends an existing import from the helper instead of adding a second one", () => {
    const route = PROXY_ROUTE.replace('import prisma from "../db.server";', 'import prisma from "../db.server";\nimport { getFreshOfflineToken } from "../shopify-token.server";');
    const dir = makeApp({ "app/routes/a.ts": route });
    runCodemod(dir, { write: true });
    expect(read(dir, "app/routes/a.ts")).toContain('import { getFreshOfflineToken, ensureFreshOfflineToken } from "../shopify-token.server";');
  });

  it("negative: SDK-authenticated code is never touched", () => {
    const route = `import { authenticate } from "../shopify.server";
export const loader = async ({ request }: { request: Request }) => {
  const { admin, session } = await authenticate.admin(request);
  const res = await admin.graphql("{ shop { name } }");
  return Response.json({ shop: session.shop, data: await res.json() });
};
`;
    const dir = makeApp({ "app/routes/app._index.tsx": route });
    const r = runCodemod(dir, { write: true });
    expect(read(dir, "app/routes/app._index.tsx")).toBe(route);
    expect(r.sites).toEqual([]);
    // the SDK path still gets the lease through the wrapped storage
    expect(r.changes.map((c) => c.file)).toContain("app/shopify.server.ts");
  });
});

describe("edits and schema helpers", () => {
  it("applyEdits keeps insertion order at one position and rejects overlaps", () => {
    expect(applyEdits("abc", [{ file: "f", start: 1, end: 1, text: "X" }, { file: "f", start: 1, end: 1, text: "Y" }])).toBe("aXYbc");
    expect(() => applyEdits("abcdef", [{ file: "f", start: 1, end: 4, text: "" }, { file: "f", start: 2, end: 3, text: "" }])).toThrow(/overlapping/);
  });

  it("planSchema is additive and idempotent", () => {
    const once = planSchema(SCHEMA);
    expect(once.added).toEqual(["Session.refreshToken / refreshTokenExpires columns", "model ShopifyTokenLease"]);
    expect(planSchema(once.after)).toEqual({ after: once.after, added: [] });
    expect(once.after.startsWith(SCHEMA.trimEnd().replace(/\n}$/, ""))).toBe(true);
  });
});

describe("rewrite: import specifiers across JS and TS", () => {
  it("a .js route that writes .js extensions imports a TS helper without an extension", () => {
    const route = PROXY_ROUTE.replace(": { request: Request }", "").replace('"../db.server"', '"../db.server.js"');
    const dir = makeApp({ "app/routes/a.js": route });
    runCodemod(dir, { write: true });
    expect(read(dir, "app/routes/a.js")).toContain('import { ensureFreshOfflineToken } from "../shopify-token.server";');
  });
});

describe("rewrite: storage shapes", () => {
  it("follows a shared config spread into shopifyApp() and unwraps `as any`", () => {
    const server = `import { shopifyApp } from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

const sharedConfig = {
  appUrl: process.env.SHOPIFY_APP_URL || "",
  sessionStorage: new PrismaSessionStorage(prisma) as any,
  future: { expiringOfflineAccessTokens: true },
};
const shopify = shopifyApp({ ...sharedConfig, apiKey: process.env.SHOPIFY_API_KEY, apiSecretKey: process.env.SHOPIFY_API_SECRET || "" });
export default shopify;
`;
    const dir = makeApp({ "app/shopify.server.ts": server, "app/routes/x.ts": PROXY_ROUTE });
    const r = runCodemod(dir, { write: true });
    expect(read(dir, "app/shopify.server.ts")).toContain("sessionStorage: withRefreshLease(new PrismaSessionStorage(prisma), tokenKeeper) as any,");
    expect(r.sites[0]).toMatchObject({ action: "rewrite" });
  });

  it("refuses when two shopifyApp() instances share the storage (each shop needs its own app's client id)", () => {
    const server = `import { shopifyApp } from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
const shared = { sessionStorage: new PrismaSessionStorage(prisma) };
export const a = shopifyApp({ ...shared, apiKey: process.env.KEY_1, apiSecretKey: process.env.SECRET_1 || "" });
export const b = shopifyApp({ ...shared, apiKey: process.env.KEY_2, apiSecretKey: process.env.SECRET_2 || "" });
`;
    const dir = makeApp({ "app/shopify.server.ts": server, "app/routes/x.ts": PROXY_ROUTE });
    const r = runCodemod(dir, { write: true });
    expect(r.changes).toEqual([]);
    expect(r.sites[0]!.note).toMatch(/several shopifyApp\(\) instances/);
  });

  const subclassApp = (body: string) =>
    makeApp({
      "app/shopify.server.ts": SHOPIFY_SERVER.replace(
        'import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";',
        'import { MyStorage } from "./lib/storage.server";',
      ).replace("new PrismaSessionStorage(prisma)", "new MyStorage(prisma)"),
      "app/lib/storage.server.ts": `import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
export class MyStorage extends PrismaSessionStorage<any> {
${body}
}
`,
      "app/routes/x.ts": PROXY_ROUTE,
    });

  it("wires a PrismaSessionStorage subclass that does not override storeSession", () => {
    const dir = subclassApp("  async loadSession(id: string) { return super.loadSession(id); }");
    const r = runCodemod(dir, { write: true });
    expect(read(dir, "app/shopify.server.ts")).toContain("withRefreshLease(new MyStorage(prisma), tokenKeeper)");
    expect(r.manualSteps.join("\n")).toMatch(/MyStorage extends PrismaSessionStorage/);
  });

  it("refuses a subclass that overrides storeSession (its side effects would be skipped)", () => {
    const dir = subclassApp("  async storeSession(session: any) { await audit(session); return super.storeSession(session); }");
    const r = runCodemod(dir, { write: true });
    expect(r.changes).toEqual([]);
    expect(r.manualSteps[0]).toMatch(/MyStorage overrides storeSession\(\)/);
  });
});
