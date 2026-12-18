import { Node, Project, SyntaxKind, type CallExpression, type SourceFile } from "ts-morph";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { calleeText, enclosingFunction, functionName, insertionStatement, isAwaited, lineOf, relativeFile } from "./detect/ast.js";
import { inspectConfig } from "./detect/config.js";
import { findRawSessionSql, findSessionReads, type SessionRead } from "./detect/session-reads.js";
import { findTokenCopies } from "./detect/token-copies.js";
import { analyzeValueFlow, type ValueFlow } from "./detect/token-flow.js";
import type { ConfigFinding, Site } from "./types.js";

export const SOURCE_GLOBS = [
  "**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "!**/node_modules/**",
  "!**/build/**",
  "!**/dist/**",
  "!**/.cache/**",
  "!**/extensions/**",
  "!**/public/**",
  "!**/*.d.ts",
  "!**/*.test.*",
  "!**/*.spec.*",
];

export function loadProject(appDir: string): Project {
  const project = new Project({
    compilerOptions: { allowJs: true, jsx: 4 /* react-jsx */ },
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
  });
  project.addSourceFilesAtPaths(SOURCE_GLOBS.map((g) => (g.startsWith("!") ? `!${resolve(appDir, g.slice(1))}` : resolve(appDir, g))));
  return project;
}

/** A read the rewrite can make fresh, with everything the rewriter needs. */
export interface PlannedRead {
  site: Site;
  read: SessionRead;
}

const ADMIN_CALL_RE = /x-shopify-access-token|\/admin\/api\/|clients\.(Graphql|Rest)|createAdminApiClient|GraphqlClient/i;

/** Body text of a function called `name` that is declared in `sf` or imported into it (one hop). */
function functionBodyText(sf: SourceFile, name: string): string | null {
  const local = sf.getFunction(name) ?? sf.getVariableDeclaration(name)?.getInitializer();
  if (local) return local.getText();
  for (const decl of sf.getImportDeclarations()) {
    const named = decl.getNamedImports().find((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name);
    const isDefault = decl.getDefaultImport()?.getText() === name;
    if (!named && !isDefault) continue;
    const target = decl.getModuleSpecifierSourceFile() ?? resolveRelative(sf, decl.getModuleSpecifierValue());
    if (!target) return null;
    const exported = isDefault ? target.getDefaultExportSymbol()?.getDeclarations()[0] : undefined;
    const original = named?.getName() ?? name;
    const fn = exported ?? target.getFunction(original) ?? target.getVariableDeclaration(original)?.getInitializer();
    return fn?.getText() ?? null;
  }
  return null;
}

function resolveRelative(sf: SourceFile, spec: string): SourceFile | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = resolve(sf.getDirectoryPath(), spec).replace(/\.(js|mjs|cjs|jsx)$/, "");
  const project = sf.getProject();
  for (const ext of ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", "/index.ts", "/index.js"]) {
    const hit = project.getSourceFile(base + ext);
    if (hit) return hit;
  }
  return undefined;
}

/** Turns "passed to adminGraphql" into a sink when adminGraphql() visibly calls the Admin API. */
function resolvePassed(sf: SourceFile, flow: ValueFlow): void {
  for (const name of [...flow.passedTo]) {
    const simple = name.match(/^[A-Za-z_$][\w$]*$/)?.[0];
    if (!simple) continue;
    const body = functionBodyText(sf, simple);
    if (body && ADMIN_CALL_RE.test(body)) {
      flow.sinks.push(`Admin API call in ${simple}()`);
      flow.passedTo = flow.passedTo.filter((n) => n !== name);
    }
  }
}

interface HelperUse {
  callers: string[];
  flows: ValueFlow[];
}

/** Callers of a named helper across the project (same file or a file that imports the name). */
function helperCallers(project: Project, name: string, defFile: SourceFile): CallExpression[] {
  const calls: CallExpression[] = [];
  for (const sf of project.getSourceFiles()) {
    const local = sf === defFile;
    const imported = sf.getImportDeclarations().some((d) => d.getNamedImports().some((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name));
    if (!local && !imported) continue;
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (call.getExpression().getText() === name) calls.push(call);
    }
  }
  return calls;
}

function followHelper(project: Project, appDir: string, read: SessionRead, kind: "session" | "token", depth = 0): HelperUse {
  const fn = enclosingFunction(read.call);
  const name = functionName(fn);
  const use: HelperUse = { callers: [], flows: [] };
  if (!name || depth > 2) return use;
  for (const call of helperCallers(project, name, read.call.getSourceFile())) {
    if (enclosingFunction(call) === fn) continue;
    use.callers.push(`${relativeFile(call.getSourceFile(), appDir)}:${lineOf(call)}`);
    const flow = analyzeValueFlow(call, kind);
    resolvePassed(call.getSourceFile(), flow);
    use.flows.push(flow);
    if (flow.returned) {
      // helper of a helper: getOfflineToken() -> getClient() -> route
      const inner = followHelper(project, appDir, { ...read, call }, kind, depth + 1);
      use.callers.push(...inner.callers);
      use.flows.push(...inner.flows);
    }
  }
  return use;
}

function judge(read: SessionRead, flow: ValueFlow, helper: HelperUse | null, appDir: string, appRoot: string | null): Site {
  const sf = read.call.getSourceFile();
  const fn = enclosingFunction(read.call);
  const evidence = [...flow.sinks];
  const passed = [...flow.passedTo];
  if (helper) {
    for (const f of helper.flows) {
      evidence.push(...f.sinks.map((s) => `caller: ${s}`));
      passed.push(...f.passedTo);
    }
  }
  if (passed.length) evidence.push(`passed to ${[...new Set(passed)].slice(0, 4).join(", ")}`);
  const tokenUsed = flow.tokenUsed || (helper?.flows.some((f) => f.tokenUsed) ?? false);
  const handrolled = flow.handrolledRefresh || (helper?.flows.some((f) => f.handrolledRefresh) ?? false);
  const base: Site = {
    file: relativeFile(sf, appDir),
    line: lineOf(read.call),
    call: calleeText(read.call),
    kind: "session-read",
    shop: read.shop?.getText() ?? null,
    inFunction: functionName(fn),
    evidence: [...new Set(evidence)],
    confidence: "low",
    action: "skip",
    note: "",
    ...(helper && helper.callers.length ? { callers: helper.callers } : {}),
  };

  if (read.online) return { ...base, note: "online session read (user token), not the offline token" };
  if (!read.selectsToken && !tokenUsed) return { ...base, note: "does not read accessToken" };
  if (!tokenUsed && !flow.returned) return { ...base, note: "accessToken is not used for an API call (existence check or logging)" };
  if (handrolled) {
    return { ...base, action: "flag", confidence: "medium", note: "already refreshes by hand next to the SDK, without a per-shop lease: replace that refresh with ensureFreshOfflineToken() (left untouched)" };
  }

  const hasSink = base.evidence.some((e) => !e.startsWith("passed to"));
  const confidence = hasSink ? "high" : "medium";
  if (read.method === "findMany" && !read.shop) {
    return { ...base, action: "flag", confidence, note: "reads sessions of many shops (loop or script): call ensureFreshOfflineToken(row.shop) inside the loop before using each token" };
  }
  const inApp = appRoot === null ? !/^(scripts|bin|tools)\//.test(base.file) : base.file.startsWith(`${appRoot}/`);
  if (!inApp || /\.cjs$/.test(base.file)) {
    return { ...base, action: "flag", confidence, note: "script outside the app bundle: refresh the token here too (import the generated helper from a built app, or exchange the refresh token under the same lease) before calling the Admin API" };
  }
  if (!read.shop) return { ...base, action: "flag", confidence, note: `${read.shopProblem ?? "shop unknown"}: add await ensureFreshOfflineToken(shop) before this read by hand` };
  if (!isAwaited(read.call)) return { ...base, action: "flag", confidence, note: "read is not awaited (promise chain): add ensureFreshOfflineToken by hand" };
  if (!insertionStatement(read.call)) return { ...base, action: "flag", confidence, note: "read sits in an expression-bodied arrow or a field initializer: add ensureFreshOfflineToken by hand" };
  return { ...base, action: "rewrite", confidence, note: `await ensureFreshOfflineToken(${read.shop.getText()}) before the read` };
}

export interface Analysis {
  project: Project;
  config: ConfigFinding;
  sites: Site[];
  planned: PlannedRead[];
}

export function analyzeApp(appDirInput: string): Analysis {
  const appDir = resolve(appDirInput);
  if (!existsSync(appDir)) throw new Error(`No such directory: ${appDir}`);
  const project = loadProject(appDir);
  const config = inspectConfig(project, appDir);
  const delegates = new Set(config.sessionDelegates);
  const tables = new Set(["Session", "session", "shopify_sessions", ...config.sessionDelegates.map((d) => d.charAt(0).toUpperCase() + d.slice(1))]);
  const sites: Site[] = [];
  const planned: PlannedRead[] = [];
  // the directory that holds shopify.server (app/ in the templates): only code in there is rewritten
  const appRoot = config.file && config.file.includes("/") ? config.file.split("/")[0]! : null;

  for (const sf of project.getSourceFiles()) {
    const file = relativeFile(sf, appDir);
    for (const read of findSessionReads(sf, delegates)) {
      const flow = analyzeValueFlow(read.call, "session");
      resolvePassed(sf, flow);
      let helper: HelperUse | null = null;
      if (flow.returned) {
        // a helper like getValidSession(shop) / getOfflineToken(shop): judge it by what its callers do
        const returnsToken = flow.tokenUsed && !flow.sinks.length;
        helper = followHelper(project, appDir, read, returnsToken ? "token" : "session");
      }
      const site = judge(read, flow, helper, appDir, appRoot);
      sites.push(site);
      if (site.action === "rewrite") planned.push({ site, read });
    }
    for (const raw of findRawSessionSql(sf, tables)) {
      sites.push({
        file, line: lineOf(raw), call: "$queryRaw", kind: "raw-sql", shop: null,
        inFunction: functionName(enclosingFunction(raw)), evidence: [], confidence: "low", action: "flag",
        note: "raw SQL on the session table: call ensureFreshOfflineToken(shop) before it, or read through shopify.unauthenticated.admin(shop)",
      });
    }
    for (const hit of findTokenCopies(sf, delegates)) {
      sites.push({
        file, line: lineOf(hit.node), call: hit.call, kind: hit.kind, shop: null,
        inFunction: functionName(enclosingFunction(hit.node)), evidence: [hit.detail], confidence: "medium", action: "flag",
        note:
          hit.kind === "token-copy-write"
            ? "copies the offline token into another table; that copy is never refreshed and dies within the hour. Store only the shop and read the token through ensureFreshOfflineToken / the session table"
            : "uses a token copy from another table; replace with getFreshOfflineToken(shop)",
      });
    }
  }
  sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { project, config, sites, planned };
}

export type { Node };
