import { PRISMA_LEASE_MODEL } from "shopify-token-lease";

export interface SchemaPlan {
  after: string;
  added: string[];
}

/** Adds the lease model and, if missing, the two refresh columns of the Session model. Additive only. */
export function planSchema(schema: string, sessionModel = "Session"): SchemaPlan {
  const added: string[] = [];
  let after = schema;
  const modelRe = new RegExp(`(model\\s+${sessionModel}\\s*\\{)([^}]*)\\}`);
  const model = after.match(modelRe);
  if (model) {
    const body = model[2]!;
    const indent = body.match(/\n([ \t]+)\w/)?.[1] ?? "  ";
    const missing: string[] = [];
    if (!/\brefreshToken\s/.test(body)) missing.push(`${indent}refreshToken        String?`);
    if (!/\brefreshTokenExpires\s/.test(body)) missing.push(`${indent}refreshTokenExpires DateTime?`);
    if (missing.length) {
      after = after.replace(modelRe, (_m, head: string, inner: string) => `${head}${inner.replace(/\s*$/, "")}\n${missing.join("\n")}\n}`);
      added.push(`${sessionModel}.refreshToken / refreshTokenExpires columns`);
    }
  }
  if (!/model\s+ShopifyTokenLease\s*\{/.test(after)) {
    after = `${after.replace(/\s*$/, "")}\n\n${PRISMA_LEASE_MODEL}\n`;
    added.push("model ShopifyTokenLease");
  }
  return { after, added };
}
