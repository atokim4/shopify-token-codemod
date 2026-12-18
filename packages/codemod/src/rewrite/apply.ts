import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Analysis } from "../analyze.js";
import { findShopifyAppCall } from "../detect/config.js";
import type { FileChange } from "../types.js";
import { applyEdits, groupByFile, type TextEdit } from "./edits.js";
import { importEdit, specifierFor } from "./imports.js";
import { ENSURE, insertionEdits, planInsertions } from "./insert-ensure.js";
import { planSchema } from "./schema.js";
import { helperSource } from "./templates.js";
import { vendoredRuntime } from "./vendor.js";
import { planWiring } from "./wire.js";

export interface RewriteOptions {
  /** vendor: copy the runtime into app/shopify-token-lease/ (default). npm: import "shopify-token-lease". */
  runtime: "vendor" | "npm";
  write: boolean;
  /** Also set future.expiringOfflineAccessTokens: true in shopifyApp(). Default false (reported only). */
  setFlag?: boolean;
}

const HELPER_BASENAME = "shopify-token.server";
const VENDOR_DIR = "shopify-token-lease";

/**
 * Turns the analysis into file changes: `await ensureFreshOfflineToken(shop)` before each fixable read,
 * the generated helper next to shopify.server, sessionStorage wrapped with withRefreshLease, the lease
 * model in schema.prisma and (vendor mode) the runtime copied into the app. Dry run computes the same
 * changes without writing them.
 */
export function applyRewrites(analysis: Analysis, appDir: string, options: RewriteOptions): { changes: FileChange[]; manualSteps: string[] } {
  const manualSteps: string[] = [];
  const changes: FileChange[] = [];
  const { config } = analysis;

  const plan = planInsertions(analysis.planned);
  for (const p of plan.alreadyCovered) {
    Object.assign(p.site, { action: "skip", note: `already calls ${ENSURE}(${p.read.shop?.getText()}) before this read` });
  }
  for (const r of plan.refused) {
    Object.assign(r.planned.site, { action: "flag", note: `${r.reason}: add await ${ENSURE}(shop) before it by hand` });
  }

  const app = findShopifyAppCall(analysis.project);
  const needsHelper = plan.insertions.length > 0 || analysis.sites.some((s) => s.action === "flag") || !config.wiredLease;
  if (!app) {
    demote(plan.insertions.flatMap((i) => i.planned), "no shopifyApp() call found to wire the token helper into");
    return { changes, manualSteps: ["Add shopifyApp() wiring by hand (no shopifyApp({...}) call found)."] };
  }
  if (!needsHelper) return { changes, manualSteps };

  const serverFile = app.sf.getFilePath();
  const ts = /\.tsx?$/.test(serverFile);
  const helperFile = join(dirname(serverFile), `${HELPER_BASENAME}.${ts ? "ts" : "js"}`);
  const helperExists = existsSync(helperFile) || existsSync(join(dirname(serverFile), `${HELPER_BASENAME}.${ts ? "js" : "ts"}`));
  const appRootDir = dirname(serverFile);
  const runtimeSpec = options.runtime === "vendor" ? `./${VENDOR_DIR}/index.js` : "shopify-token-lease";

  const wiring = planWiring(app, specifierFor(app.sf, helperFile, appRootDir), { setFlag: options.setFlag ?? false });
  if (wiring.problem || !wiring.prismaImport || !wiring.prismaName) {
    demote(plan.insertions.flatMap((i) => i.planned), `cannot generate the token helper: ${wiring.problem}`);
    manualSteps.push(`Token helper not generated: ${wiring.problem}.`);
    return { changes, manualSteps };
  }

  const edits: TextEdit[] = [...insertionEdits(plan), ...wiring.edits];
  for (const sf of new Set(plan.insertions.map((i) => i.statement.getSourceFile()))) {
    const imp = importEdit(sf, [ENSURE], specifierFor(sf, helperFile, appRootDir));
    if (imp) edits.push(imp);
  }
  for (const i of plan.insertions) {
    const verb = options.write ? "added" : "will add";
    for (const p of i.planned) Object.assign(p.site, { note: `${verb} await ${ENSURE}(${i.shop}) before the read` });
  }

  for (const [file, fileEdits] of groupByFile(edits)) {
    const before = readFileSync(file, "utf8");
    changes.push({ file: rel(appDir, file), before, after: applyEdits(before, fileEdits) });
  }

  if (!helperExists) {
    changes.push({
      file: rel(appDir, helperFile),
      before: "",
      after: helperSource({
        typescript: ts,
        runtimeSpec,
        prismaImport: wiring.prismaImport,
        prismaName: wiring.prismaName,
        sessionDelegate: wiring.sessionDelegate,
        apiKeyExpr: wiring.apiKeyExpr,
        apiSecretExpr: wiring.apiSecretExpr,
      }),
    });
  }

  if (options.runtime === "vendor") {
    const vendorDir = join(dirname(helperFile), VENDOR_DIR);
    for (const f of vendoredRuntime()) {
      const path = join(vendorDir, f.name);
      const before = existsSync(path) ? readFileSync(path, "utf8") : "";
      if (before !== f.text) changes.push({ file: rel(appDir, path), before, after: f.text });
    }
  } else {
    manualSteps.push("Add the runtime: `npm install shopify-token-lease` (or re-run with --runtime vendor to copy it into the app).");
  }

  const schemaPath = join(appDir, "prisma", "schema.prisma");
  if (existsSync(schemaPath)) {
    const before = readFileSync(schemaPath, "utf8");
    const model = wiring.sessionDelegate.charAt(0).toUpperCase() + wiring.sessionDelegate.slice(1);
    const schema = planSchema(before, model);
    if (schema.added.length) {
      changes.push({ file: rel(appDir, schemaPath), before, after: schema.after });
      manualSteps.push(`Create and apply the migration for ${schema.added.join(" + ")}: \`npx prisma migrate dev --name shopify_token_lease\` locally, then \`npx prisma migrate deploy\` where you deploy.`);
    }
  } else {
    manualSteps.push("No prisma/schema.prisma found: add the ShopifyTokenLease model to your schema and migrate.");
  }

  manualSteps.push(...wiring.notes);
  if (config.storageKeepsRefreshToken === false) manualSteps.push("Upgrade @shopify/shopify-app-session-storage-prisma to >= 8.0.0 (older versions drop the refresh token on save).");
  if (config.sdkSupportsExpiring === false) manualSteps.push(`Upgrade ${config.sdkPackage} (no expiring offline tokens in ${config.sdkRange}).`);
  if ((config.futureFlag === "absent" || config.futureFlag === "off") && !options.setFlag) {
    manualSteps.push("Set future.expiringOfflineAccessTokens: true in shopifyApp() once the steps above are deployed (or re-run with --set-flag).");
  }
  const flagged = analysis.sites.filter((s) => s.action === "flag");
  if (flagged.length) manualSteps.push(`Handle the ${flagged.length} manual site(s) in the table; ${ENSURE}(shop) and getFreshOfflineToken(shop) are exported from ${rel(appDir, helperFile)}.`);

  if (options.write) {
    for (const c of changes) {
      const path = join(appDir, c.file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, c.after);
    }
  }
  return { changes, manualSteps };
}

function demote(planned: { site: { action: string; note: string } }[], reason: string) {
  for (const p of planned) Object.assign(p.site, { action: "flag", note: reason });
}

const rel = (appDir: string, file: string) => relative(appDir, file).split("\\").join("/");
