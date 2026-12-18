import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Node, SyntaxKind, type ObjectLiteralExpression, type Project, type SourceFile } from "ts-morph";
import { relativeFile } from "./ast.js";
import type { ConfigFinding } from "../types.js";

/** First version of each SDK package with future.expiringOfflineAccessTokens. */
export const MIN_SDK: Record<string, [number, number, number]> = {
  "@shopify/shopify-app-react-router": [1, 1, 0],
  "@shopify/shopify-app-remix": [4, 1, 0],
  "@shopify/shopify-app-express": [8, 0, 0],
};
/** session-storage-prisma started persisting refreshToken + refreshTokenExpires in 8.0.0. */
export const MIN_PRISMA_STORAGE: [number, number, number] = [8, 0, 0];

export function minVersion(range: string | null | undefined): [number, number, number] | null {
  if (!range) return null;
  const m = range.match(/(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/);
  if (!m) return null;
  const n = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : 0);
  return [n(m[1]), n(m[2]), n(m[3])];
}

export function gte(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Installed version from package-lock.json, if there is one (more exact than the range). */
function lockedVersion(appDir: string, pkg: string): string | null {
  const lock = readJson(join(appDir, "package-lock.json"));
  return lock?.packages?.[`node_modules/${pkg}`]?.version ?? null;
}

export function findShopifyAppCall(project: Project) {
  for (const sf of project.getSourceFiles()) {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (call.getExpression().getText() !== "shopifyApp") continue;
      const arg = call.getArguments()[0];
      if (arg && Node.isObjectLiteralExpression(arg)) return { sf, call, config: arg };
    }
  }
  return null;
}

function propInit(obj: ObjectLiteralExpression, name: string) {
  const p = obj.getProperty(name);
  if (p && Node.isPropertyAssignment(p)) return p.getInitializer();
  if (p && Node.isShorthandPropertyAssignment(p)) return p.getNameNode();
  return undefined;
}

export function sessionStorageExpr(config: ObjectLiteralExpression) {
  return propInit(config, "sessionStorage");
}

export function inspectConfig(project: Project, appDir: string): ConfigFinding {
  const problems: string[] = [];
  const pkg = readJson(join(appDir, "package.json")) ?? {};
  const deps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) } as Record<string, string>;
  const sdkPackage = Object.keys(MIN_SDK).find((p) => deps[p]) ?? null;
  const framework = sdkPackage?.endsWith("react-router")
    ? "react-router"
    : sdkPackage?.endsWith("remix")
      ? "remix"
      : sdkPackage?.endsWith("express")
        ? "express"
        : "unknown";
  const sdkRange = sdkPackage ? (lockedVersion(appDir, sdkPackage) ?? deps[sdkPackage] ?? null) : null;
  const sdkMin = minVersion(sdkRange);
  const sdkSupportsExpiring = sdkPackage && sdkMin ? gte(sdkMin, MIN_SDK[sdkPackage]!) : null;
  if (sdkSupportsExpiring === false) {
    const need = MIN_SDK[sdkPackage!]!.join(".");
    problems.push(`${sdkPackage} ${sdkRange} has no expiring offline tokens; upgrade to >= ${need}`);
  }

  const storagePkg = "@shopify/shopify-app-session-storage-prisma";
  const storageRange = deps[storagePkg] ? (lockedVersion(appDir, storagePkg) ?? deps[storagePkg]!) : null;
  const storage = storageRange ? "prisma" : Object.keys(deps).some((d) => d.startsWith("@shopify/shopify-app-session-storage")) ? "other" : "unknown";
  const storageMin = minVersion(storageRange);
  const storageKeepsRefreshToken = storage === "prisma" && storageMin ? gte(storageMin, MIN_PRISMA_STORAGE) : null;
  if (storageKeepsRefreshToken === false) {
    problems.push(`${storagePkg} ${storageRange} drops the refresh token on save (fixed in 8.0.0); upgrade it before turning the flag on`);
  }

  let file: string | null = null;
  let futureFlag: ConfigFinding["futureFlag"] = "unknown";
  const sessionDelegates = new Set<string>(["session"]);
  let wiredLease = false;
  const app = findShopifyAppCall(project);
  if (app) {
    file = relativeFile(app.sf, appDir);
    futureFlag = "absent";
    const future = propInit(app.config, "future");
    if (future && Node.isObjectLiteralExpression(future)) {
      const flag = propInit(future, "expiringOfflineAccessTokens");
      if (flag) futureFlag = flag.getKind() === SyntaxKind.TrueKeyword ? "on" : flag.getKind() === SyntaxKind.FalseKeyword ? "off" : "unknown";
    }
    const storageExpr = sessionStorageExpr(app.config);
    if (storageExpr) {
      wiredLease = /withRefreshLease\s*\(/.test(storageExpr.getText());
      const table = storageExpr.getText().match(/tableName\s*:\s*["'`](\w+)["'`]/);
      if (table) sessionDelegates.add(table[1]!.charAt(0).toLowerCase() + table[1]!.slice(1));
    }
  } else {
    problems.push("no shopifyApp({...}) call found");
  }
  if (futureFlag === "absent" || futureFlag === "off") {
    problems.push(
      "future.expiringOfflineAccessTokens is not true: new installs keep non-expiring tokens (public apps without expiring tokens are delisted Jan 1 2027; their Admin API calls get 403 from Apr 1 2027)",
    );
  }

  const schemaPath = join(appDir, "prisma", "schema.prisma");
  let prismaProvider: string | null = null;
  let sessionHasRefreshColumns: boolean | null = null;
  if (existsSync(schemaPath)) {
    const schema = readFileSync(schemaPath, "utf8");
    prismaProvider = schema.match(/datasource\s+\w+\s*{[^}]*provider\s*=\s*"(\w+)"/)?.[1] ?? null;
    const model = schema.match(/model\s+Session\s*{([^}]*)}/);
    if (model) {
      sessionHasRefreshColumns = /\brefreshToken\s/.test(model[1]!) && /\brefreshTokenExpires\s/.test(model[1]!);
      if (!sessionHasRefreshColumns) problems.push("prisma model Session has no refreshToken / refreshTokenExpires columns: add them and migrate");
    }
  }

  return {
    file,
    framework,
    sdkPackage,
    sdkRange,
    sdkSupportsExpiring,
    futureFlag,
    storage,
    storageRange,
    storageKeepsRefreshToken,
    sessionDelegates: [...sessionDelegates],
    prismaProvider,
    sessionHasRefreshColumns,
    wiredLease,
    problems,
  };
}

export type ShopifyAppCall = NonNullable<ReturnType<typeof findShopifyAppCall>>;
export type { SourceFile };
