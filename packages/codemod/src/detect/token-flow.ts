import { Node, SyntaxKind } from "ts-morph";
import { climbWrappers, enclosingFunction } from "./ast.js";

export interface ValueFlow {
  /** The value (session row or bare token) leaves the function through `return`. */
  returned: boolean;
  /** Something reads the token off the value (or the value is the token). */
  tokenUsed: boolean;
  /** Admin-API-shaped uses we can name. */
  sinks: string[];
  /** Calls the value or its token is handed to (not followed here). */
  passedTo: string[];
  /** The function refreshes on its own (hand-rolled grant_type=refresh_token or a refresh*() call). */
  handrolledRefresh: boolean;
}

const HEADER_RE = /^["'`]?x-shopify-access-token["'`]?$/i;
const CLIENT_RE = /(clients\.(Graphql|Rest)|GraphqlClient|RestClient|createAdminApiClient|createAdminRestApiClient|\bSession)$/;
export const REFRESH_CALL_RE = /\b(refresh\w*(token|session|access|offline|auth)\w*|\w*(token|session)\w*refresh\w*)\s*\(/i;
const OUR_HELPER_RE = /ensureFreshOfflineToken|getFreshOfflineToken/;
/** Array methods that hand back one of the rows: sessions.find(...), rows.at(0)... */
const PICK_METHODS = new Set(["find", "findLast", "at", "pop", "shift"]);
const MAX_DEPTH = 6;

function calleeName(call: Node): string {
  if (Node.isCallExpression(call) || Node.isNewExpression(call)) return call.getExpression().getText().replace(/\s+/g, "");
  return "";
}

/** If `node` is element i of `await Promise.all([...])` bound to a variable, returns that declaration and i. */
export function promiseAllSlot(node: Node) {
  const arr = node.getParent();
  if (!arr || !Node.isArrayLiteralExpression(arr)) return null;
  const call = arr.getParent();
  if (!call || !Node.isCallExpression(call) || !/^Promise\.(all|allSettled)$/.test(call.getExpression().getText())) return null;
  const decl = climbWrappers(call).getParent();
  if (!decl || !Node.isVariableDeclaration(decl)) return null;
  return { decl, index: arr.getElements().indexOf(node as never) };
}

/** Climbs await/casts/parens and also `.catch(...)` / `.then(x => x)` tails: `await read().catch(() => null)`. */
export function climbValue(node: Node): Node {
  let current = climbWrappers(node);
  for (;;) {
    const parent = current.getParent();
    const grand = parent?.getParent();
    if (parent && grand && Node.isPropertyAccessExpression(parent) && parent.getName() === "catch" && Node.isCallExpression(grand)) {
      current = climbWrappers(grand);
      continue;
    }
    return current;
  }
}

function refsAfter(scope: Node, name: string, after: number): Node[] {
  return scope
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .filter((id) => id.getText() === name && id.getStart() > after)
    .filter((id) => {
      const p = id.getParent();
      if (p && Node.isPropertyAccessExpression(p) && p.getNameNode() === id) return false;
      if (p && (Node.isVariableDeclaration(p) || Node.isBindingElement(p) || Node.isParameterDeclaration(p)) && p.getNameNode() === id) return false;
      if (p && Node.isPropertyAssignment(p) && p.getNameNode() === id) return false;
      return true;
    });
}

class Tracker {
  readonly flow: ValueFlow = { returned: false, tokenUsed: false, sinks: [], passedTo: [], handrolledRefresh: false };
  private readonly seen = new Set<Node>();
  constructor(private readonly scope: Node) {}

  /** `node` evaluates to a session row (or rows). */
  session(node: Node, depth: number): void {
    if (depth > MAX_DEPTH || this.seen.has(node)) return;
    this.seen.add(node);
    const outer = climbValue(node);
    const parent = outer.getParent();
    if (!parent) return;

    const slot = promiseAllSlot(outer);
    if (slot) {
      const binding = slot.decl.getNameNode();
      if (Node.isArrayBindingPattern(binding)) {
        const el = binding.getElements()[slot.index];
        if (el && Node.isBindingElement(el)) this.bound(el.getNameNode(), slot.decl.getEnd(), "session", depth);
      }
      return;
    }
    if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === outer) {
      const name = parent.getName();
      if (name === "accessToken") return this.token(parent, depth);
      const call = parent.getParent();
      if (PICK_METHODS.has(name) && call && Node.isCallExpression(call)) return this.session(call, depth + 1);
      return;
    }
    if (Node.isElementAccessExpression(parent) && parent.getExpression() === outer) return this.session(parent, depth + 1);
    if (Node.isBinaryExpression(parent)) {
      const op = parent.getOperatorToken().getKind();
      if (op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) return this.session(parent, depth + 1);
      if (op === SyntaxKind.EqualsToken && parent.getRight() === outer) {
        const left = parent.getLeft();
        if (Node.isIdentifier(left)) for (const ref of refsAfter(this.scope, left.getText(), parent.getEnd())) this.session(ref, depth + 1);
      }
      return;
    }
    if (Node.isConditionalExpression(parent) && parent.getCondition() !== outer) return this.session(parent, depth + 1);
    if (Node.isVariableDeclaration(parent)) return this.bound(parent.getNameNode(), parent.getEnd(), "session", depth);
    if (Node.isReturnStatement(parent) || (Node.isArrowFunction(parent) && parent.getBody() === outer)) {
      this.flow.returned = true;
      return;
    }
    if (Node.isShorthandPropertyAssignment(parent) || Node.isPropertyAssignment(parent)) {
      const holder = climbWrappers(parent.getParentOrThrow()).getParent();
      if (holder && (Node.isCallExpression(holder) || Node.isNewExpression(holder))) this.handedTo(holder, "session");
      return;
    }
    if ((Node.isCallExpression(parent) || Node.isNewExpression(parent)) && parent.getArguments().includes(outer as never)) {
      this.handedTo(parent, "session");
    }
  }

  /** `node` evaluates to the bare access token. */
  token(node: Node, depth: number): void {
    if (depth > MAX_DEPTH || this.seen.has(node)) return;
    this.seen.add(node);
    this.flow.tokenUsed = true;
    const outer = climbValue(node);
    const parent = outer.getParent();
    if (!parent) return;
    if (Node.isBinaryExpression(parent)) {
      const op = parent.getOperatorToken().getKind();
      if (op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) return this.token(parent, depth + 1);
      if (op === SyntaxKind.EqualsToken && parent.getRight() === outer && Node.isIdentifier(parent.getLeft())) {
        for (const ref of refsAfter(this.scope, parent.getLeft().getText(), parent.getEnd())) this.token(ref, depth + 1);
      }
      if (op === SyntaxKind.PlusToken) return this.token(parent, depth + 1); // "Bearer " + token, rare but cheap
      return;
    }
    if (Node.isConditionalExpression(parent) && parent.getCondition() !== outer) return this.token(parent, depth + 1);
    if (Node.isTemplateSpan(parent)) return this.token(parent.getParentOrThrow(), depth + 1);
    if (Node.isVariableDeclaration(parent)) return this.bound(parent.getNameNode(), parent.getEnd(), "token", depth);
    if (Node.isReturnStatement(parent) || (Node.isArrowFunction(parent) && parent.getBody() === outer)) {
      this.flow.returned = true;
      return;
    }
    if (Node.isPropertyAssignment(parent) || Node.isShorthandPropertyAssignment(parent)) {
      const key = parent.getNameNode().getText();
      if (HEADER_RE.test(key)) {
        this.flow.sinks.push("X-Shopify-Access-Token header");
        return;
      }
      const obj = climbWrappers(parent.getParentOrThrow());
      const holder = obj.getParent();
      if (holder && (Node.isCallExpression(holder) || Node.isNewExpression(holder))) return this.handedTo(holder, "token");
      if (holder && Node.isVariableDeclaration(holder) && Node.isIdentifier(holder.getNameNode())) {
        // const config = { shop, accessToken: session.accessToken }; adapter(config)
        for (const ref of refsAfter(this.scope, holder.getName(), holder.getEnd())) {
          const call = climbWrappers(ref).getParent();
          if (call && (Node.isCallExpression(call) || Node.isNewExpression(call)) && call.getArguments().includes(climbWrappers(ref) as never)) {
            this.handedTo(call, "token");
          }
        }
      }
      if (holder && (Node.isReturnStatement(holder) || Node.isArrowFunction(holder))) this.flow.returned = true;
      return;
    }
    if ((Node.isCallExpression(parent) || Node.isNewExpression(parent)) && parent.getArguments().includes(outer as never)) {
      this.handedTo(parent, "token");
    }
  }

  private bound(nameNode: Node, after: number, kind: "session" | "token", depth: number): void {
    if (Node.isIdentifier(nameNode)) {
      for (const ref of refsAfter(this.scope, nameNode.getText(), after)) {
        if (kind === "session") this.session(ref, depth + 1);
        else this.token(ref, depth + 1);
      }
    } else if (Node.isObjectBindingPattern(nameNode) && kind === "session") {
      for (const el of nameNode.getElements()) {
        if ((el.getPropertyNameNode()?.getText() ?? el.getName()) === "accessToken") {
          for (const ref of refsAfter(this.scope, el.getName(), after)) this.token(ref, depth + 1);
        }
      }
    }
  }

  private handedTo(call: Node, kind: "session" | "token"): void {
    const name = calleeName(call);
    if (CLIENT_RE.test(name)) {
      this.flow.tokenUsed = true;
      this.flow.sinks.push(`${kind} for ${name}`);
      return;
    }
    if (kind === "session" && REFRESH_CALL_RE.test(`${name}(`) && !OUR_HELPER_RE.test(name)) this.flow.handrolledRefresh = true;
    if (kind === "token") this.flow.tokenUsed = true;
    this.flow.passedTo.push(name);
  }
}

/**
 * Follows a value (the result of a session read, or of a helper that returns a session or token) through
 * the function it is in, and says where the token goes.
 */
export function analyzeValueFlow(valueNode: Node, kind: "session" | "token"): ValueFlow {
  const fn = enclosingFunction(valueNode);
  const scope = fn ?? valueNode.getSourceFile();
  const tracker = new Tracker(scope);
  if (kind === "session") tracker.session(valueNode, 0);
  else tracker.token(valueNode, 0);
  const flow = tracker.flow;

  const text = scope.getText();
  if (flow.tokenUsed && /\/admin\/api\//.test(text) && !flow.sinks.length) flow.sinks.push("Admin API URL in the same function");
  if (/grant_type["']?\s*:\s*["']refresh_token/.test(text)) flow.handrolledRefresh = true;
  const otherRefreshCall = [...text.matchAll(new RegExp(REFRESH_CALL_RE.source, "gi"))].some((m) => !OUR_HELPER_RE.test(m[0]));
  if (otherRefreshCall && flow.tokenUsed) flow.handrolledRefresh = true;
  flow.sinks = [...new Set(flow.sinks)];
  flow.passedTo = [...new Set(flow.passedTo)];
  return flow;
}
