import { Node, SyntaxKind, type CallExpression, type Expression, type ObjectLiteralExpression, type SourceFile } from "ts-morph";
import { READ_METHODS, isSimpleExpression } from "./ast.js";

export interface SessionRead {
  call: CallExpression;
  method: string;
  /** model delegate, e.g. `session` */
  delegate: string;
  /** the client expression text, e.g. `prisma` / `db` */
  client: string;
  shop: Expression | null;
  shopProblem: string | null;
  /** select: { accessToken: true } or no select at all (whole row) */
  selectsToken: boolean;
  /** where.isOnline === true or an online id: not an offline token read */
  online: boolean;
}

function getProp(obj: ObjectLiteralExpression, name: string): Node | undefined {
  return obj.getProperty(name);
}

function initializerOf(prop: Node | undefined): Expression | undefined {
  if (!prop) return undefined;
  if (Node.isShorthandPropertyAssignment(prop)) return prop.getNameNode();
  if (Node.isPropertyAssignment(prop)) return prop.getInitializer();
  return undefined;
}

/** Pulls the shop out of `where: { shop }`, `where: { shop: { equals: x } }`, `id: \`offline_${x}\`` or `id: "offline_" + x`. */
export function shopFromWhere(where: ObjectLiteralExpression): { shop: Expression | null; problem: string | null } {
  let shopExpr = initializerOf(getProp(where, "shop"));
  if (shopExpr && Node.isObjectLiteralExpression(shopExpr)) shopExpr = initializerOf(getProp(shopExpr, "equals"));
  if (shopExpr) {
    return isSimpleExpression(shopExpr)
      ? { shop: shopExpr, problem: null }
      : { shop: null, problem: `shop is a computed expression (${shopExpr.getText().slice(0, 60)})` };
  }
  const id = initializerOf(getProp(where, "id"));
  if (id && Node.isTemplateExpression(id) && id.getHead().getLiteralText() === "offline_" && id.getTemplateSpans().length === 1) {
    const span = id.getTemplateSpans()[0]!;
    const expr = span.getExpression();
    if (span.getLiteral().getLiteralText() === "" && isSimpleExpression(expr)) return { shop: expr, problem: null };
  }
  if (id && Node.isBinaryExpression(id) && id.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
    const left = id.getLeft();
    const right = id.getRight();
    if (Node.isStringLiteral(left) && left.getLiteralText() === "offline_" && isSimpleExpression(right)) return { shop: right, problem: null };
  }
  if (id) return { shop: null, problem: `read by id ${id.getText().slice(0, 60)}; cannot tell the shop` };
  return { shop: null, problem: "no shop in the where clause" };
}

function isOnlineRead(where: ObjectLiteralExpression | undefined): boolean {
  if (!where) return false;
  const online = initializerOf(getProp(where, "isOnline"));
  if (online && online.getKind() === SyntaxKind.TrueKeyword) return true;
  const id = initializerOf(getProp(where, "id"));
  return !!id && /online_|_\d+[`'"]?$/.test(id.getText()) && !/offline_/.test(id.getText());
}

function selectsAccessToken(args: ObjectLiteralExpression | undefined): boolean {
  if (!args) return true;
  const select = initializerOf(getProp(args, "select"));
  if (!select) return true; // whole row
  if (!Node.isObjectLiteralExpression(select)) return true; // computed select: assume yes
  const token = initializerOf(getProp(select, "accessToken"));
  return !!token && token.getKind() !== SyntaxKind.FalseKeyword;
}

/** Finds `<client>.<delegate>.findFirst(...)`-style reads of the session model in a file. */
export function findSessionReads(sf: SourceFile, delegates: ReadonlySet<string>): SessionRead[] {
  const reads: SessionRead[] = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    const method = callee.getName();
    if (!READ_METHODS.has(method)) continue;
    const owner = callee.getExpression();
    if (!Node.isPropertyAccessExpression(owner)) continue;
    const delegate = owner.getName();
    if (!delegates.has(delegate)) continue;
    const firstArg = call.getArguments()[0];
    const args = firstArg && Node.isObjectLiteralExpression(firstArg) ? firstArg : undefined;
    const whereExpr = args ? initializerOf(getProp(args, "where")) : undefined;
    const where = whereExpr && Node.isObjectLiteralExpression(whereExpr) ? whereExpr : undefined;
    const { shop, problem } = where
      ? shopFromWhere(where)
      : { shop: null, problem: firstArg ? "where clause is not an object literal" : "no where clause (reads every shop)" };
    reads.push({
      call,
      method,
      delegate,
      client: owner.getExpression().getText(),
      shop,
      shopProblem: problem,
      selectsToken: selectsAccessToken(args),
      online: isOnlineRead(where),
    });
  }
  return reads;
}

/** `prisma.$queryRaw` / `$queryRawUnsafe` whose SQL names the session table. */
export function findRawSessionSql(sf: SourceFile, tables: ReadonlySet<string>): Node[] {
  const hits: Node[] = [];
  const tableRe = new RegExp(`\\b(from|join|update)\\s+"?(${[...tables].map((t) => t.replace(/[^A-Za-z0-9_]/g, "")).join("|")})"?`, "i");
  const check = (node: Node, text: string) => {
    if (tableRe.test(text) && /accessToken|access_token|\*/i.test(text)) hits.push(node);
  };
  for (const tagged of sf.getDescendantsOfKind(SyntaxKind.TaggedTemplateExpression)) {
    if (/\$queryRaw/.test(tagged.getTag().getText())) check(tagged, tagged.getTemplate().getText());
  }
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (/\$queryRawUnsafe$|\$queryRaw$/.test(call.getExpression().getText())) {
      const first = call.getArguments()[0];
      if (first) check(call, first.getText());
    }
  }
  return hits;
}
