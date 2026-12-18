#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { toJson, toMarkdown } from "./report.js";
import { runCodemod } from "./run.js";

const HELP = `shopify-token-codemod <app-dir> [options]

Finds code that reads the Shopify offline token from session storage and calls the Admin API with it,
and makes those reads refresh first (expiring offline tokens live 1 hour). Dry run by default.

  --write             apply the fixes (default: report only, nothing changes)
  --runtime vendor|npm  vendor: copy the shopify-token-lease runtime into the app (default)
                      npm: import it from the shopify-token-lease package
  --set-flag          also set future.expiringOfflineAccessTokens: true in shopifyApp()
  --report <file>     write the Markdown report here (default: stdout)
  --json <file>       also write the report as JSON
  --fail-on-findings  exit 1 if anything is fixable or needs a manual step (for CI)
  -h, --help`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    write: { type: "boolean", default: false },
    runtime: { type: "string", default: "vendor" },
    "set-flag": { type: "boolean", default: false },
    report: { type: "string" },
    json: { type: "string" },
    "fail-on-findings": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help || positionals.length !== 1) {
  process.stdout.write(`${HELP}\n`);
  process.exit(values.help ? 0 : 2);
}
if (values.runtime !== "vendor" && values.runtime !== "npm") {
  process.stderr.write("--runtime must be vendor or npm\n");
  process.exit(2);
}

try {
  const result = runCodemod(positionals[0]!, { write: values.write, runtime: values.runtime, setFlag: values["set-flag"] });
  const markdown = toMarkdown(result, values.write ? "write" : "dry-run");
  if (values.report) writeFileSync(values.report, markdown);
  else process.stdout.write(markdown);
  if (values.json) writeFileSync(values.json, toJson(result));
  const open = result.sites.filter((s) => s.action !== "skip").length + result.config.problems.length;
  process.exit(values["fail-on-findings"] && open > 0 ? 1 : 0);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
