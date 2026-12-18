import { analyzeApp } from "./analyze.js";
import { applyRewrites, type RewriteOptions } from "./rewrite/apply.js";
import type { CodemodResult } from "./types.js";

export interface CodemodOptions extends Partial<RewriteOptions> {
  /** Write changes to disk. Default false (dry run: report only). */
  write?: boolean;
}

export function runCodemod(appDir: string, options: CodemodOptions = {}): CodemodResult {
  const analysis = analyzeApp(appDir);
  const { changes, manualSteps } = applyRewrites(analysis, appDir, { runtime: options.runtime ?? "vendor", write: options.write ?? false, setFlag: options.setFlag ?? false });
  return { appDir, sites: analysis.sites, config: analysis.config, changes, manualSteps };
}
