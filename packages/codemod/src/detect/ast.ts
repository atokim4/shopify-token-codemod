import { Node, SyntaxKind, type CallExpression, type Expression, type SourceFile } from "ts-morph";

export const READ_METHODS = new Set(["findFirst", "findFirstOrThrow", "findUnique", "findUniqueOrThrow", "findMany"]);
export const WRAPPERS = new Set([
  SyntaxKind.AwaitExpression,
  SyntaxKind.AsExpression,
  SyntaxKind.SatisfiesExpression,
  SyntaxKind.NonNullExpression,
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.TypeAssertionExpression,
]);

/** Climbs out of await / casts / parens and returns the outermost wrapper of `node`. */
export function climbWrappers(node: Node): Node {
  let current = node;
  let parent = current.getParent();
  while (parent && WRAPPERS.has(parent.getKind())) {
    current = parent;
    parent = current.getParent();
  }
  return current;
}

export function isAwaited(node: Node): boolean {
  let parent = node.getParent();
  // element of an awaited Promise.all([...])
  if (parent && Node.isArrayLiteralExpression(parent)) {
    const call = parent.getParent();
    if (call && Node.isCallExpression(call) && /^Promise\.(all|allSettled)$/.test(call.getExpression().getText())) return isAwaited(call);
  }
  while (parent) {
    if (parent.getKind() === SyntaxKind.AwaitExpression) return true;
    if (WRAPPERS.has(parent.getKind())) {
      parent = parent.getParent();
      continue;
    }
    // read().catch(() => null) is awaited if the .catch() call is
    const grand = parent.getParent();
    if (Node.isPropertyAccessExpression(parent) && parent.getName() === "catch" && grand && Node.isCallExpression(grand)) {
      parent = grand.getParent();
      continue;
    }
    return false;
  }
  return false;
}

export type FunctionLike = Node & { getBody?: () => Node | undefined };

export function enclosingFunction(node: Node): Node | undefined {
  return node.getFirstAncestor(
    (a) =>
      Node.isFunctionDeclaration(a) ||
      Node.isFunctionExpression(a) ||
      Node.isArrowFunction(a) ||
      Node.isMethodDeclaration(a),
  );
}

/** Best name for a function node: declared name, or the variable / property it is assigned to. */
export function functionName(fn: Node | undefined): string | null {
  if (!fn) return null;
  if (Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn) || Node.isFunctionExpression(fn)) {
    const name = fn.getName?.();
    if (name) return name;
  }
  const holder = fn.getParent();
  if (holder && (Node.isVariableDeclaration(holder) || Node.isPropertyAssignment(holder))) return holder.getName();
  if (holder && Node.isExportAssignment(holder)) return "default";
  return null;
}

export function isAsyncFunction(fn: Node | undefined): boolean {
  if (!fn) return false;
  return fn.getChildrenOfKind(SyntaxKind.AsyncKeyword).length > 0 || /^\s*(export\s+)?(default\s+)?async\b/.test(fn.getText());
}

/** `a.b?.c` / identifiers / literals / template literals of those: safe to evaluate twice. */
export function isSimpleExpression(expr: Expression | Node): boolean {
  if (Node.isIdentifier(expr) || Node.isStringLiteral(expr) || Node.isNoSubstitutionTemplateLiteral(expr)) return true;
  if (Node.isPropertyAccessExpression(expr)) return isSimpleExpression(expr.getExpression());
  if (Node.isNonNullExpression(expr) || Node.isParenthesizedExpression(expr)) return isSimpleExpression(expr.getExpression());
  if (Node.isElementAccessExpression(expr)) {
    const arg = expr.getArgumentExpression();
    return isSimpleExpression(expr.getExpression()) && !!arg && (Node.isStringLiteral(arg) || Node.isNumericLiteral(arg));
  }
  return false;
}

/** The statement that owns `node` and sits directly in a block / file / case clause (where we can insert before it). */
export function insertionStatement(node: Node): Node | undefined {
  let current: Node | undefined = node;
  while (current) {
    const parent = current.getParent();
    if (!parent) return undefined;
    if (Node.isStatement(current) && (Node.isBlock(parent) || Node.isSourceFile(parent) || Node.isCaseClause(parent) || Node.isDefaultClause(parent))) {
      return current;
    }
    // Do not cross a function boundary: the read must be in the function we insert into.
    if (Node.isArrowFunction(current) || Node.isFunctionExpression(current) || Node.isFunctionDeclaration(current) || Node.isMethodDeclaration(current)) {
      return undefined;
    }
    current = parent;
  }
  return undefined;
}

export function lineOf(node: Node): number {
  return node.getStartLineNumber();
}

export function relativeFile(sf: SourceFile, root: string): string {
  const path = sf.getFilePath();
  return path.startsWith(root) ? path.slice(root.length).replace(/^\/+/, "") : path;
}

export function calleeText(call: CallExpression): string {
  return call.getExpression().getText().replace(/\s+/g, "");
}
