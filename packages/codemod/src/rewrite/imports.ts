import { dirname, relative } from "node:path";
import type { SourceFile } from "ts-morph";
import type { TextEdit } from "./edits.js";

/** Module specifier from `fromFile` to `targetFile`, in the style the file already uses. */
export function specifierFor(sf: SourceFile, targetFile: string, appRootDir: string | null): string {
  const specs = sf.getImportDeclarations().map((d) => d.getModuleSpecifierValue());
  const targetNoExt = targetFile.replace(/\.(ts|tsx|js|jsx|mjs|mts)$/, "");
  if (appRootDir && specs.some((s) => s.startsWith("~/")) && targetNoExt.startsWith(`${appRootDir}/`)) {
    return `~/${targetNoExt.slice(appRootDir.length + 1)}`;
  }
  let rel = relative(dirname(sf.getFilePath()), targetNoExt).split("\\").join("/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  const relSpecs = specs.filter((s) => s.startsWith("."));
  // keep explicit extensions if the file writes them (`../db.server.js`), but a JS file cannot name a
  // .ts module as .js (only TypeScript importers get that mapping), so leave it off there
  const importerIsTs = /\.(m|c)?tsx?$/.test(sf.getFilePath());
  const targetIsTs = /\.(m|c)?tsx?$/.test(targetFile);
  if (relSpecs.length && relSpecs.every((s) => /\.(m?js|ts)$/.test(s)) && (importerIsTs || !targetIsTs)) rel += ".js";
  return rel;
}

/** Adds `import { names } from "spec"` unless every name is already imported (from anywhere). */
export function importEdit(sf: SourceFile, names: string[], spec: string): TextEdit | null {
  const imported = new Set(
    sf.getImportDeclarations().flatMap((d) => d.getNamedImports().map((n) => n.getAliasNode()?.getText() ?? n.getName())),
  );
  const missing = names.filter((n) => !imported.has(n));
  if (!missing.length) return null;
  const decls = sf.getImportDeclarations();
  const same = decls.find((d) => d.getModuleSpecifierValue() === spec && d.getNamedImports().length > 0 && !d.isTypeOnly());
  if (same) {
    const last = same.getNamedImports().at(-1)!;
    return { file: sf.getFilePath(), start: last.getEnd(), end: last.getEnd(), text: `, ${missing.join(", ")}` };
  }
  const sample = decls[0]?.getText() ?? "";
  const quote = sample.includes("'") && !sample.includes('"') ? "'" : '"';
  const semi = decls.length === 0 || decls.some((d) => d.getText().trimEnd().endsWith(";")) ? ";" : "";
  const line = `import { ${missing.join(", ")} } from ${quote}${spec}${quote}${semi}`;
  const lastDecl = decls.at(-1);
  if (lastDecl) return { file: sf.getFilePath(), start: lastDecl.getEnd(), end: lastDecl.getEnd(), text: `\n${line}` };
  // no imports: after a leading directive ("use server") or at the very top
  const first = sf.getStatements()[0];
  if (first && /^["']use \w+["'];?$/.test(first.getText().trim())) {
    return { file: sf.getFilePath(), start: first.getEnd(), end: first.getEnd(), text: `\n${line}` };
  }
  return { file: sf.getFilePath(), start: 0, end: 0, text: `${line}\n` };
}
