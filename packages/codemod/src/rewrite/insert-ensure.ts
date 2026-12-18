import { Node, SyntaxKind, type Statement } from "ts-morph";
import type { TextEdit } from "./edits.js";
import { enclosingFunction, insertionStatement } from "../detect/ast.js";
import type { PlannedRead } from "../analyze.js";

export const ENSURE = "ensureFreshOfflineToken";

/** A statement that will get `await ensureFreshOfflineToken(<shop>);` in front of it. */
export interface Insertion {
  statement: Statement;
  shop: string;
  planned: PlannedRead[];
}

export interface InsertPlan {
  insertions: Insertion[];
  /** Reads already preceded by an ensureFreshOfflineToken(shop) call (an earlier run, or done by hand). */
  alreadyCovered: PlannedRead[];
  /** Reads we cannot rewrite safely after all, with the reason. */
  refused: { planned: PlannedRead; reason: string }[];
}

const norm = (text: string) => text.replace(/\s+/g, "").replace(/!/g, "");

/** Text of the shop argument if `stmt` is `await ensureFreshOfflineToken(<shop>);`. */
function ensureCallShop(stmt: Node): string | null {
  if (!Node.isExpressionStatement(stmt)) return null;
  let expr: Node = stmt.getExpression();
  if (Node.isAwaitExpression(expr)) expr = expr.getExpression();
  if (!Node.isCallExpression(expr) || expr.getExpression().getText() !== ENSURE) return null;
  const arg = expr.getArguments()[0];
  return arg ? norm(arg.getText()) : null;
}

/**
 * True if `target` is preceded, in its own block or any enclosing block of the same function, by a
 * statement for which `isCover` holds. Statements in sibling branches do not count.
 */
function coveredBefore(target: Statement, isCover: (stmt: Node) => boolean): boolean {
  const fn = enclosingFunction(target);
  let current: Node = target;
  for (;;) {
    const parent = current.getParent();
    if (!parent) return false;
    if (Node.isBlock(parent) || Node.isSourceFile(parent) || Node.isCaseClause(parent) || Node.isDefaultClause(parent)) {
      for (const sibling of parent.getStatements()) {
        if (sibling === current) break;
        if (isCover(sibling)) return true;
      }
    }
    if (parent === fn || Node.isSourceFile(parent)) return false;
    current = parent;
  }
}

/** The shop expression must not use a name the statement itself declares (`const shop = ..., s = await read(shop)`). */
function shopDeclaredInside(planned: PlannedRead, statement: Statement): boolean {
  const shop = planned.read.shop;
  if (!shop) return true;
  const ids = Node.isIdentifier(shop) ? [shop] : shop.getDescendantsOfKind(SyntaxKind.Identifier);
  const root = ids[0];
  if (!root) return false;
  // `where: { shop }`: the identifier's own symbol is the property; we want the variable it reads
  const parent = root.getParent();
  const symbol = parent && Node.isShorthandPropertyAssignment(parent) ? parent.getValueSymbol() : root.getSymbol();
  const decls = symbol?.getDeclarations() ?? [];
  return decls.some((d) => d.getStart() >= statement.getStart() && d.getEnd() <= statement.getEnd());
}

export function planInsertions(planned: PlannedRead[]): InsertPlan {
  const plan: InsertPlan = { insertions: [], alreadyCovered: [], refused: [] };
  const ordered = [...planned].sort(
    (a, b) => a.read.call.getSourceFile().getFilePath().localeCompare(b.read.call.getSourceFile().getFilePath()) || a.read.call.getStart() - b.read.call.getStart(),
  );
  for (const p of ordered) {
    const statement = insertionStatement(p.read.call) as Statement | undefined;
    const shopNode = p.read.shop;
    if (!statement || !shopNode) {
      plan.refused.push({ planned: p, reason: "no statement to insert before" });
      continue;
    }
    const shop = norm(shopNode.getText());
    if (coveredBefore(statement, (s) => ensureCallShop(s) === shop)) {
      plan.alreadyCovered.push(p);
      continue;
    }
    if (shopDeclaredInside(p, statement)) {
      plan.refused.push({ planned: p, reason: "the shop is declared in the same statement as the read" });
      continue;
    }
    const same = plan.insertions.find((i) => i.statement === statement && norm(i.shop) === shop);
    if (same) {
      same.planned.push(p);
      continue;
    }
    // an insertion planned earlier in this run, in this block or an enclosing one, covers this read too
    const earlier = plan.insertions.find((i) => norm(i.shop) === shop && coveredBefore(statement, (s) => s === i.statement));
    if (earlier) {
      earlier.planned.push(p);
      continue;
    }
    plan.insertions.push({ statement, shop: shopNode.getText(), planned: [p] });
  }
  return plan;
}

/** Text edits that put `await ensureFreshOfflineToken(<shop>);` on its own line in front of each statement. */
export function insertionEdits(plan: InsertPlan): TextEdit[] {
  return plan.insertions.map((ins) => {
    const sf = ins.statement.getSourceFile();
    const start = ins.statement.getStart();
    const text = sf.getFullText();
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const indent = text.slice(lineStart, start).match(/^[ \t]*/)![0];
    const onOwnLine = text.slice(lineStart, start).trim() === "";
    const prefix = onOwnLine ? `await ${ENSURE}(${ins.shop});\n${indent}` : `await ${ENSURE}(${ins.shop}); `;
    return { file: sf.getFilePath(), start, end: start, text: prefix };
  });
}
