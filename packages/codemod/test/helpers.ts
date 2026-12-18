import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const SHOPIFY_SERVER = `import { shopifyApp, AppDistribution } from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  appUrl: process.env.SHOPIFY_APP_URL || "",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: { expiringOfflineAccessTokens: true },
});
export default shopify;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
`;

export const PACKAGE_JSON = JSON.stringify({
  dependencies: {
    "@shopify/shopify-app-react-router": "^1.1.0",
    "@shopify/shopify-app-session-storage-prisma": "^8.0.0",
  },
});

/** Writes a small synthetic app (template shopify.server + package.json + the given files) to a temp dir. */
export function makeApp(files: Record<string, string>, base: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "stc-app-"));
  const all = { "package.json": PACKAGE_JSON, "app/shopify.server.ts": SHOPIFY_SERVER, "app/db.server.ts": 'import { PrismaClient } from "@prisma/client";\nconst prisma = new PrismaClient();\nexport default prisma;\n', ...base, ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
