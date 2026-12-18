// The transformed app must still type-check: real @shopify/shopify-app-react-router 4.0.6 types, real
// PrismaSessionStorage 11, a real generated Prisma 6 client (test/template.prisma = template Session model +
// ShopifyTokenLease, i.e. the state after `prisma migrate dev`), and the vendored runtime's .d.ts files.
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { runCodemod } from "../src/run.js";
import { writeApp as writeFixtureApp } from "./fixture-app.js";

const ROOT = join(import.meta.dirname, "../../..");
const scratch = mkdtempSync(join(ROOT, ".tmp-compile-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function writeApp(name: string): string {
  return writeFixtureApp(join(scratch, name));
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return /\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

function typeErrors(appDir: string): string[] {
  const program = ts.createProgram(tsFiles(join(appDir, "app")), {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    esModuleInterop: true,
    skipLibCheck: true,
    types: ["node"],
    typeRoots: [join(ROOT, "node_modules/@types")],
  });
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

describe("transformed app type-checks (tsc --noEmit, strict)", () => {
  it("baseline: the untouched app compiles", () => {
    expect(typeErrors(writeApp("before"))).toEqual([]);
  });

  it("control: the harness does report a real type error (wrong prisma model field)", () => {
    const dir = writeApp("control");
    writeFileSync(join(dir, "app/bad.ts"), 'import prisma from "./db.server";\nexport const x = prisma.session.findFirst({ where: { shopp: "a" } });\n');
    expect(typeErrors(dir).join("\n")).toMatch(/shopp/);
  });

  for (const runtime of ["vendor"] as const) {
    it(`after --write --set-flag (runtime ${runtime}): rewrites applied and still 0 type errors`, () => {
      const dir = writeApp(`after-${runtime}`);
      const result = runCodemod(dir, { write: true, setFlag: true, runtime });
      expect(result.sites.filter((s) => s.action === "rewrite")).toHaveLength(2);
      expect(result.changes.map((c) => c.file)).toEqual(
        expect.arrayContaining(["app/routes/apps.proxy.products.ts", "app/utils/token.server.ts", "app/shopify.server.ts", "app/shopify-token.server.ts", "prisma/schema.prisma"]),
      );
      expect(typeErrors(dir)).toEqual([]);
    });
  }
});
