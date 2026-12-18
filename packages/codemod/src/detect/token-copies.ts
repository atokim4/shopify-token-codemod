import { Node, SyntaxKind, type SourceFile } from "ts-morph";
import { READ_METHODS } from "./ast.js";

const WRITE_METHODS = new Set(["create", "createMany", "update", "updateMany", "upsert"]);

export interface CopyHit {
  node: Node;
  kind: "token-copy-write" | "token-copy-read";
  call: string;
  detail: string;
}

/**
 * accessToken written into, or read from, a Prisma model that is not the session model: the classic
 * afterAuth "copy the token into my Shop table" pattern. Those copies never get refreshed.
 */
export function findTokenCopies(sf: SourceFile, delegates: ReadonlySet<string>): CopyHit[] {
  const hits: CopyHit[] = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    const method = callee.getName();
    const owner = callee.getExpression();
    if (!Node.isPropertyAccessExpression(owner)) continue;
    const model = owner.getName();
    if (delegates.has(model) || model.startsWith("$")) continue;
    const arg = call.getArguments()[0];
    if (!arg || !Node.isObjectLiteralExpression(arg)) continue;
    const callText = `${owner.getExpression().getText()}.${model}.${method}`;

    if (WRITE_METHODS.has(method)) {
      for (const key of ["data", "create", "update"]) {
        const p = arg.getProperty(key);
        const init = p && Node.isPropertyAssignment(p) ? p.getInitializer() : undefined;
        if (!init || !Node.isObjectLiteralExpression(init)) continue;
        const tokenProp = init.getProperties().find((pp) => {
          const name = Node.isPropertyAssignment(pp) || Node.isShorthandPropertyAssignment(pp) ? pp.getName() : "";
          if (!/^(access_?token|shopify_?access_?token|offline_?token|token)$/i.test(name)) return false;
          // the value has to come from a token; `accessToken: null` clears a copy, it does not make one
          const value = Node.isShorthandPropertyAssignment(pp) ? pp.getNameNode() : Node.isPropertyAssignment(pp) ? pp.getInitializer() : undefined;
          return !!value && /accessToken|access_token/i.test(value.getText());
        });
        if (tokenProp) {
          hits.push({ node: call, kind: "token-copy-write", call: callText, detail: tokenProp.getText().slice(0, 80) });
          break;
        }
      }
    } else if (READ_METHODS.has(method)) {
      const outer = call.getParentWhile((p) => Node.isAwaitExpression(p) || Node.isParenthesizedExpression(p) || Node.isAsExpression(p)) ?? call;
      const decl = outer.getParent();
      const select = arg.getProperty("select");
      const selectText = select?.getText() ?? "";
      let name: string | null = null;
      if (decl && Node.isVariableDeclaration(decl) && Node.isIdentifier(decl.getNameNode())) name = decl.getName();
      const fn = call.getFirstAncestor((a) => Node.isFunctionDeclaration(a) || Node.isArrowFunction(a) || Node.isFunctionExpression(a) || Node.isMethodDeclaration(a));
      const scopeText = (fn ?? sf).getText();
      const reads =
        /accessToken\s*:\s*true/.test(selectText) ||
        (name !== null && new RegExp(`\\b${name}\\??\\.accessToken\\b`).test(scopeText));
      if (reads) hits.push({ node: call, kind: "token-copy-read", call: callText, detail: `accessToken read from ${model}` });
    }
  }
  return hits;
}
