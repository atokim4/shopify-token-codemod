import type { CodemodResult, Site } from "./types.js";

const label = (action: Site["action"], mode: "dry-run" | "write") =>
  action === "rewrite" ? (mode === "write" ? "fixed" : "fixable") : action === "flag" ? "manual" : "ok";
const cell = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" ").trim();

export function toJson(result: CodemodResult): string {
  return `${JSON.stringify({ ...result, changes: result.changes.map((c) => c.file) }, null, 2)}\n`;
}

export function toMarkdown(result: CodemodResult, mode: "dry-run" | "write"): string {
  const { config, sites } = result;
  const fixes = sites.filter((s) => s.action === "rewrite");
  const flags = sites.filter((s) => s.action === "flag");
  const skips = sites.filter((s) => s.action === "skip");
  const lines: string[] = [];
  lines.push(`# Expiring offline token report (${mode})`, "");
  lines.push(
    `Shopify delists public apps that still use non-expiring offline tokens on Jan 1 2027 (no new installs), and Admin API calls made with non-expiring tokens get 403 from Apr 1 2027. Expiring offline tokens live 1 hour, so every place that reads the stored token and calls the Admin API itself has to refresh first.`,
    "",
  );
  lines.push("## App config", "");
  lines.push(`| check | result |`, `|---|---|`);
  lines.push(`| shopifyApp() | ${config.file ?? "not found"} |`);
  lines.push(`| SDK | ${cell(config.sdkPackage ?? "?", config.sdkRange, config.sdkSupportsExpiring === false ? "(too old)" : null)} |`);
  lines.push(`| future.expiringOfflineAccessTokens | ${config.futureFlag} |`);
  lines.push(`| session storage | ${cell(config.storage, config.storageRange, config.storageKeepsRefreshToken === false ? "(drops refresh token)" : null)} |`);
  lines.push(`| Session model refresh columns | ${config.sessionHasRefreshColumns === null ? "n/a" : config.sessionHasRefreshColumns ? "yes" : "missing"} |`);
  lines.push(`| sessionStorage wrapped with withRefreshLease | ${config.wiredLease ? "yes" : "no"} |`, "");
  if (config.problems.length) {
    lines.push("Problems:", "", ...config.problems.map((p) => `- ${p}`), "");
  }
  lines.push(`## Token reads: ${fixes.length} ${mode === "write" ? "fixed" : "fixable"}, ${flags.length} manual, ${skips.length} ok`, "");
  if (sites.length) {
    lines.push("| | file:line | call | shop | confidence | evidence | note |", "|---|---|---|---|---|---|---|");
    for (const s of sites) {
      const callers = s.callers?.length ? `${s.note.endsWith(".") ? "" : "."} Callers: ${s.callers.slice(0, 5).join(", ")}${s.callers.length > 5 ? ` (+${s.callers.length - 5})` : ""}.` : "";
      lines.push(
        `| ${label(s.action, mode)} | ${s.file}:${s.line} | \`${s.call}\` | ${s.shop ? `\`${s.shop}\`` : ""} | ${s.action === "skip" ? "" : s.confidence} | ${s.evidence.join("; ").replace(/\|/g, "\\|")} | ${(s.note + callers).replace(/\|/g, "\\|")} |`,
      );
    }
    lines.push("");
  }
  if (result.changes.length) {
    lines.push(`## Files ${mode === "write" ? "changed" : "that --write would change"}`, "");
    const vendored = result.changes.filter((c) => c.file.includes("shopify-token-lease/"));
    for (const c of result.changes.filter((c) => !vendored.includes(c))) {
      lines.push(`- ${c.file}${c.before ? ` (+${lineDelta(c.before, c.after)} lines)` : " (new)"}`);
    }
    if (vendored.length) lines.push(`- ${vendored[0]!.file.replace(/[^/]+$/, "")} (${vendored.length} runtime files, MIT)`);
    lines.push("");
  }
  if (result.manualSteps.length) {
    lines.push("## Manual steps", "", ...result.manualSteps.map((m, i) => `${i + 1}. ${m}`), "");
  }
  if (mode === "dry-run" && fixes.length) lines.push("Nothing was changed. Run again with `--write` to apply the fixes listed as fixable.", "");
  return lines.join("\n");
}

function lineDelta(before: string, after: string): number {
  return after.split("\n").length - before.split("\n").length;
}
