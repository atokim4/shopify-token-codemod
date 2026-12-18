import { readFileSync } from "node:fs";

/** A replacement of [start, end) in a file's original text. Insertions have start === end. */
export interface TextEdit {
  file: string;
  start: number;
  end: number;
  text: string;
}

/**
 * Applies edits to `original`. Edits must not overlap; insertions at the same position keep the order
 * they were given in.
 */
export function applyEdits(original: string, edits: TextEdit[]): string {
  const ordered = edits.map((e, i) => ({ e, i })).sort((a, b) => b.e.start - a.e.start || b.i - a.i);
  let out = original;
  let floor = Number.POSITIVE_INFINITY;
  for (const { e } of ordered) {
    if (e.end > floor) throw new Error(`overlapping edits in ${e.file} at ${e.start}`);
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    floor = e.start;
  }
  return out;
}

export function groupByFile(edits: TextEdit[]): Map<string, TextEdit[]> {
  const map = new Map<string, TextEdit[]>();
  for (const e of edits) map.set(e.file, [...(map.get(e.file) ?? []), e]);
  return map;
}

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}
