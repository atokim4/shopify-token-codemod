// Golden counts on real apps from the offline-token census (pinned commits, fixtures-census/MANIFEST.json).
// Those repos carry no licence, so the fixtures are local only and this suite skips when they are absent.
import { existsSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { analyzeApp } from "../src/analyze.js";
import { runCodemod } from "../src/run.js";

const ROOT = join(import.meta.dirname, "../../../fixtures-census");
const count = (id: string) => {
  const { sites } = analyzeApp(join(ROOT, id));
  return {
    rewrite: sites.filter((s) => s.action === "rewrite").length,
    flag: sites.filter((s) => s.action === "flag").length,
  };
};

describe.skipIf(!existsSync(ROOT))("census apps (local fixtures)", () => {
  it.each([
    ["S7e4459", 3, 0],
    ["S8d7532", 1, 0],
    ["S24b684", 3, 1],
    ["S9eca27", 1, 0],
    ["Sb9a9ab", 3, 1],
    ["Sbc2986", 2, 0],
    ["S2b924d", 0, 5],
    ["S66d662", 0, 14],
    ["Seff62d", 0, 1],
    ["S682cbe", 0, 18],
    ["Safcd27", 0, 5],
  ])("%s: %i fixable, %i manual", (id, rewrite, flag) => {
    expect(count(id)).toEqual({ rewrite, flag });
  });

  it.each(["S217d26", "S2180e4", "S554d12", "S8bb6f2", "Sc337f8", "S18e276", "S1f8885"])("%s (census false positive): nothing rewritten or flagged", (id) => {
    expect(count(id)).toEqual({ rewrite: 0, flag: 0 });
  });
});

describe.skipIf(!existsSync(ROOT))("census apps: rewrite (dry run on the pinned fixtures)", () => {
  const ensureLines = (r: ReturnType<typeof runCodemod>) =>
    r.changes.filter((c) => !c.file.includes("shopify-token-lease/")).reduce((n, c) => n + (c.after.match(/^\s*await ensureFreshOfflineToken\(/gm)?.length ?? 0) - (c.before.match(/^\s*await ensureFreshOfflineToken\(/gm)?.length ?? 0), 0);

  it.each([
    // app, reads fixed, ensure calls inserted (one call can cover several reads), shopify.server wired
    ["S24b684", 3, 3, true],
    ["S7e4459", 3, 2, true],
    ["S8d7532", 1, 1, true],
    ["S9eca27", 1, 1, true],
    ["Sbc2986", 2, 2, true],
  ])("%s: %i reads fixed with %i inserted calls", (id, fixed, inserted, wired) => {
    const r = runCodemod(join(ROOT, id));
    expect(r.sites.filter((s) => s.action === "rewrite")).toHaveLength(fixed);
    expect(ensureLines(r)).toBe(inserted);
    expect(r.changes.some((c) => /shopify\.server\.(ts|js)$/.test(c.file) && c.after.includes("withRefreshLease("))).toBe(wired);
  });

  it.each([
    ["Sb9a9ab", /several shopifyApp\(\) instances/],
    ["S2b924d", /overrides storeSession/],
    ["S66d662", /overrides storeSession/],
    ["Safcd27", /not new PrismaSessionStorage/],
    ["Seff62d", /not new PrismaSessionStorage/],
  ])("%s: not auto-wired, reason given", (id, reason) => {
    const r = runCodemod(join(ROOT, id));
    expect(r.changes).toEqual([]);
    expect(r.sites.filter((s) => s.action === "rewrite")).toHaveLength(0);
    expect(r.manualSteps.join("\n")).toMatch(reason);
  });
});

describe.skipIf(!existsSync(ROOT))("census apps: transformed code adds no type or syntax errors", () => {
  // The census apps' own dependencies are not installed, so absolute error counts mean little; what
  // must hold is that the transform adds none (same program, strict, before vs after, line-independent).
  const diagnostics = (files: Map<string, string>) => {
    const options: ts.CompilerOptions = { strict: true, noEmit: true, allowJs: true, checkJs: false, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, types: [] };
    const host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host);
    host.readFile = (f) => files.get(f) ?? read(f);
    host.fileExists = ((exists) => (f: string) => files.has(f) || exists(f))(host.fileExists.bind(host));
    const program = ts.createProgram([...files.keys()].filter((f) => /\.(m?[jt]sx?)$/.test(f)), options, host);
    return new Set(
      [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]
        .filter((d) => d.file && files.has(d.file.fileName))
        .map((d) => `${d.file!.fileName.replace(/.*fixtures-census\//, "")}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`),
    );
  };

  it.each(["S24b684", "S7e4459", "S8d7532", "S9eca27", "Sbc2986"])("%s", (id) => {
    const dir = join(ROOT, id);
    const r = runCodemod(dir);
    const changed = r.changes.filter((c) => /\.(m?[jt]sx?)$/.test(c.file) && !c.file.endsWith(".d.ts"));
    const before = new Map(changed.filter((c) => c.before).map((c) => [join(dir, c.file), c.before]));
    const after = new Map(changed.map((c) => [join(dir, c.file), c.after]));
    const added = [...diagnostics(after)].filter((d) => !diagnostics(before).has(d) && !/shopify-token(-lease|\.server)/.test(d.split(":")[0]!));
    expect(added).toEqual([]);
    // and the new files themselves parse
    const syntax = [...diagnostics(after)].filter((d) => /shopify-token\.server/.test(d.split(":")[0]!) && /expected|Unexpected|Invalid character/.test(d));
    expect(syntax).toEqual([]);
  });
});
