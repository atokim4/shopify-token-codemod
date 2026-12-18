import { resolve } from "node:path";
import { Node, SyntaxKind, type ClassDeclaration, type Expression, type SourceFile } from "ts-morph";
import { sessionStorageExpr, type ShopifyAppCall } from "../detect/config.js";
import type { TextEdit } from "./edits.js";
import { importEdit } from "./imports.js";

export interface WiringPlan {
  /** Everything the generated helper needs from shopify.server. Null with `problem` when we cannot wire. */
  prismaImport: string | null;
  prismaName: string | null;
  sessionDelegate: string;
  apiKeyExpr: string;
  apiSecretExpr: string;
  edits: TextEdit[];
  problem: string | null;
  notes: string[];
}

const ENV_EXPR = /^process\.env\.[A-Z0-9_]+$/;
const ENV_WITH_DEFAULT = /^process\.env\.[A-Z0-9_]+\s*(\|\||\?\?)\s*(""|''|``)$/;

/** apiKey / apiSecretKey expression usable in a file that only has process.env in scope. */
function credentialExpr(app: ShopifyAppCall, prop: string, fallbackEnv: string, notes: string[]): string {
  const p = app.config.getProperty(prop);
  const init = p && Node.isPropertyAssignment(p) ? p.getInitializer()?.getText().trim() : undefined;
  if (init && ENV_WITH_DEFAULT.test(init)) return init;
  if (init && ENV_EXPR.test(init)) return `${init} || ""`;
  notes.push(`${prop} in shopifyApp() is \`${init ?? "missing"}\`; the generated helper reads process.env.${fallbackEnv} instead. Change it if your app gets the value elsewhere.`);
  return `process.env.${fallbackEnv} || ""`;
}

/** Plans the shopify.server changes: wrap sessionStorage, import the keeper, optionally turn the future flag on. */
export function planWiring(app: ShopifyAppCall, helperSpec: string, options: { setFlag: boolean }): WiringPlan {
  const notes: string[] = [];
  const plan: WiringPlan = {
    prismaImport: null,
    prismaName: null,
    sessionDelegate: "session",
    apiKeyExpr: credentialExpr(app, "apiKey", "SHOPIFY_API_KEY", notes),
    apiSecretExpr: credentialExpr(app, "apiSecretKey", "SHOPIFY_API_SECRET", notes),
    edits: [],
    problem: null,
    notes,
  };
  const found = findStorage(app);
  if (!found) return { ...plan, problem: "shopifyApp() has no sessionStorage property" };
  const storage = found.expr;
  const text = storage.getText().replace(/\s+/g, " ");
  const alreadyWired = /withRefreshLease\s*\(/.test(text);
  if (countShopifyAppCalls(app) > 1 && !alreadyWired) {
    return { ...plan, problem: "several shopifyApp() instances (different API keys) share this session storage; a refresh must use the client id of the app that installed each shop, so wire one keeper per app by hand" };
  }

  const construct = storage.asKind(SyntaxKind.NewExpression);
  const className = construct?.getExpression().getText();
  if (!construct || !className) {
    return { ...plan, problem: `sessionStorage is \`${text.slice(0, 60)}\`, not new PrismaSessionStorage(...): wire withRefreshLease by hand` };
  }
  if (className !== "PrismaSessionStorage") {
    const verdict = subclassVerdict(app.sf, className);
    if (verdict !== "plain-subclass") {
      return {
        ...plan,
        problem:
          verdict === "overrides-store"
            ? `${className} overrides storeSession(); the keeper writes the session row directly and would skip that code, so wire withRefreshLease by hand`
            : `sessionStorage is \`${text.slice(0, 60)}\`, not new PrismaSessionStorage(...): wire withRefreshLease by hand`,
      };
    }
    notes.push(`${className} extends PrismaSessionStorage without overriding storeSession(); the token helper reads and writes its table directly.`);
  }
  const [clientArg, optionsArg] = construct.getArguments();
  if (!clientArg || !Node.isIdentifier(clientArg)) {
    return { ...plan, problem: "PrismaSessionStorage gets no plain PrismaClient variable" };
  }
  const name = clientArg.getText();
  if (optionsArg && Node.isObjectLiteralExpression(optionsArg)) {
    const table = optionsArg.getProperty("tableName");
    const value = table && Node.isPropertyAssignment(table) ? table.getInitializer() : undefined;
    if (value && (Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value))) {
      const t = value.getLiteralText();
      plan.sessionDelegate = t.charAt(0).toLowerCase() + t.slice(1);
    } else if (table) {
      return { ...plan, problem: "PrismaSessionStorage tableName is not a string literal" };
    }
  }
  const decl = app.sf.getImportDeclarations().find(
    (d) => d.getDefaultImport()?.getText() === name || d.getNamedImports().some((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name),
  );
  if (!decl) {
    return { ...plan, problem: `${name} (the PrismaClient) is created inside ${app.sf.getBaseName()}; move it to its own module (db.server) so the token helper can import it without a cycle` };
  }
  const spec = decl.getModuleSpecifierValue();
  if (decl.getDefaultImport()?.getText() === name) {
    plan.prismaImport = `import ${name} from "${spec}";`;
  } else {
    const named = decl.getNamedImports().find((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name)!;
    plan.prismaImport = `import { ${named.getText()} } from "${spec}";`;
  }
  plan.prismaName = name;

  if (!alreadyWired) {
    plan.edits.push({ file: app.sf.getFilePath(), start: storage.getStart(), end: storage.getStart(), text: "withRefreshLease(" });
    plan.edits.push({ file: app.sf.getFilePath(), start: storage.getEnd(), end: storage.getEnd(), text: ", tokenKeeper)" });
    const imp = importEdit(app.sf, ["tokenKeeper", "withRefreshLease"], helperSpec);
    if (imp) plan.edits.push(imp);
  }

  if (options.setFlag) plan.edits.push(...flagEdits(app));
  return plan;
}

/** future.expiringOfflineAccessTokens: true (adds the property, or the whole future block). */
function flagEdits(app: ShopifyAppCall): TextEdit[] {
  const file = app.sf.getFilePath();
  const future = app.config.getProperty("future");
  const futureInit = future && Node.isPropertyAssignment(future) ? future.getInitializer() : undefined;
  if (futureInit && Node.isObjectLiteralExpression(futureInit)) {
    const flag = futureInit.getProperty("expiringOfflineAccessTokens");
    if (flag && Node.isPropertyAssignment(flag)) {
      const value = flag.getInitializerOrThrow();
      if (value.getKind() === SyntaxKind.TrueKeyword) return [];
      return [{ file, start: value.getStart(), end: value.getEnd(), text: "true" }];
    }
    const props = futureInit.getProperties();
    const last = props.at(-1);
    if (!last) return [{ file, start: futureInit.getStart(), end: futureInit.getEnd(), text: "{ expiringOfflineAccessTokens: true }" }];
    const multiline = futureInit.getText().includes("\n");
    const indent = multiline ? (app.sf.getFullText().slice(0, last.getStart()).match(/[ \t]*$/)?.[0] ?? "  ") : "";
    const commaToken = last.getNextSiblingIfKind(SyntaxKind.CommaToken);
    const comma = !!commaToken;
    const at = commaToken ? commaToken.getEnd() : last.getEnd();
    return [{ file, start: at, end: at, text: multiline ? `${comma ? "" : ","}\n${indent}expiringOfflineAccessTokens: true${comma ? "," : ""}` : `${comma ? "" : ","} expiringOfflineAccessTokens: true` }];
  }
  if (future) return []; // future: someVariable, leave it to the report
  const last = app.config.getProperties().at(-1);
  if (!last) return [];
  const indent = app.sf.getFullText().slice(0, last.getStart()).match(/[ \t]*$/)?.[0] ?? "  ";
  const commaToken = last.getNextSiblingIfKind(SyntaxKind.CommaToken);
  const comma = !!commaToken;
  const at = commaToken ? commaToken.getEnd() : last.getEnd();
  return [{ file, start: at, end: at, text: `${comma ? "" : ","}\n${indent}future: { expiringOfflineAccessTokens: true }${comma ? "," : ""}` }];
}

/** Strips `as any`, `satisfies X`, `!` and parentheses. */
function unwrap(expr: Expression): Expression {
  let e: Expression = expr;
  while (Node.isAsExpression(e) || Node.isSatisfiesExpression(e) || Node.isParenthesizedExpression(e) || Node.isNonNullExpression(e)) e = e.getExpression();
  return e;
}

/** sessionStorage in the shopifyApp() literal, or in a same-file const object spread into it. */
function findStorage(app: ShopifyAppCall): { expr: Expression } | null {
  const direct = sessionStorageExpr(app.config);
  if (direct) return { expr: unwrap(direct) };
  for (const prop of app.config.getProperties()) {
    if (!Node.isSpreadAssignment(prop)) continue;
    const target = prop.getExpression();
    if (!Node.isIdentifier(target)) continue;
    const init = app.sf.getVariableDeclaration(target.getText())?.getInitializer();
    if (init && Node.isObjectLiteralExpression(init)) {
      const expr = sessionStorageExpr(init);
      if (expr) return { expr: unwrap(expr) };
    }
  }
  return null;
}

function countShopifyAppCalls(app: ShopifyAppCall): number {
  return app.sf.getDescendantsOfKind(SyntaxKind.CallExpression).filter((c) => c.getExpression().getText() === "shopifyApp").length;
}

/** Is `name` a class (here or imported one hop) that extends PrismaSessionStorage, and does it override storeSession? */
function subclassVerdict(sf: SourceFile, name: string): "plain-subclass" | "overrides-store" | "unknown" {
  let cls: ClassDeclaration | undefined = sf.getClass(name);
  if (!cls) {
    const decl = sf.getImportDeclarations().find((d) => d.getNamedImports().some((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name));
    const target = decl?.getModuleSpecifierSourceFile() ?? resolveSibling(sf, decl?.getModuleSpecifierValue());
    const original = decl?.getNamedImports().find((n) => (n.getAliasNode()?.getText() ?? n.getName()) === name)?.getName();
    cls = original ? target?.getClass(original) : undefined;
  }
  if (!cls) return "unknown";
  const base = cls.getExtends()?.getExpression().getText();
  if (base !== "PrismaSessionStorage") return "unknown";
  return cls.getMethod("storeSession") || cls.getProperty("storeSession") ? "overrides-store" : "plain-subclass";
}

function resolveSibling(sf: SourceFile, spec: string | undefined): SourceFile | undefined {
  if (!spec?.startsWith(".")) return undefined;
  const base = resolve(sf.getDirectoryPath(), spec).replace(/\.(js|mjs|ts)$/, "");
  for (const ext of [".ts", ".js", ".tsx", ".jsx", ".mjs", "/index.ts", "/index.js"]) {
    const hit = sf.getProject().getSourceFile(base + ext);
    if (hit) return hit;
  }
  return undefined;
}
