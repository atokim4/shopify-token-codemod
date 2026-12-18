// A small template-shaped app (React Router template + two raw stored-token reads) used by the
// compile and end-to-end tests. Our own synthetic code, not taken from any census repo.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const APP: Record<string, string> = {
  "package.json": JSON.stringify({ type: "module", dependencies: { "@shopify/shopify-app-react-router": "4.0.6", "@shopify/shopify-app-session-storage-prisma": "11.0.7" } }),
  "app/db.server.ts": `import { PrismaClient } from "@prisma/client";
declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: PrismaClient | undefined;
}
const prisma = globalThis.prismaGlobal ?? new PrismaClient();
if (process.env.NODE_ENV !== "production") globalThis.prismaGlobal = prisma;
export default prisma;
`,
  "app/shopify.server.ts": `import "@shopify/shopify-app-react-router/adapters/node";
import { ApiVersion, AppDistribution, shopifyApp } from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October25,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
});

export default shopify;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const sessionStorage = shopify.sessionStorage;
`,
  "app/routes/apps.proxy.products.ts": `import prisma from "../db.server";

export const loader = async ({ request }: { request: Request }) => {
  const shop = new URL(request.url).searchParams.get("shop");
  if (!shop) return new Response("missing shop", { status: 400 });
  const session = await prisma.session.findFirst({ where: { shop, isOnline: false } });
  if (!session) return new Response("no session", { status: 401 });
  return fetch(\`https://\${shop}/admin/api/2026-10/graphql.json\`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": session.accessToken },
    body: JSON.stringify({ query: "{ shop { name } }" }),
  });
};
`,
  "app/utils/token.server.ts": `import prisma from "../db.server";

export async function getOfflineToken(shopDomain: string): Promise<string | null> {
  const row = await prisma.session.findUnique({ where: { id: \`offline_\${shopDomain}\` }, select: { accessToken: true } });
  return row?.accessToken ?? null;
}
`,
  "app/routes/api.sync.ts": `import { getOfflineToken } from "../utils/token.server";

export async function action({ params }: { params: { shop: string } }) {
  const token = await getOfflineToken(params.shop);
  if (!token) return new Response(null, { status: 401 });
  return fetch(\`https://\${params.shop}/admin/api/2026-10/products.json\`, { headers: { "X-Shopify-Access-Token": token } });
}
`,
  "prisma/schema.prisma": `datasource db {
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
`,
};

export function writeApp(dir: string): string {
  for (const [path, text] of Object.entries(APP)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
