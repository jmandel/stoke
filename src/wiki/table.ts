// A grid is a view of a Markdown pipe table. All positions are UTF-16 offsets into
// that table's exact source. Even column operations leave the other cells in place,
// so Yjs merges a collaborator's keystrokes with ours rather than replacing a table.
import type { Edit } from "./merge";

export interface Cell { value: string; from: number; to: number; left: number; right: number }
export interface Grid {
  source: string;
  rows: Cell[][];
  rule: Cell[];
}

export function cells(line: string, at: number): Cell[] | undefined {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") pipes.push(i);
  }
  // Irregular and unbounded tables remain fully editable as source. Do not
  // normalize them or guess which row a continuation line belongs to.
  if (pipes.length < 2 || line.slice(0, pipes[0]).trim() || line.slice(pipes.at(-1)! + 1).trim()) return;
  return pipes.slice(1).map((end, i) => {
    const start = pipes[i] + 1;
    const raw = line.slice(start, end);
    const value = raw.trim();
    const from = at + start + (value ? raw.indexOf(value) : Math.floor(raw.length / 2));
    return { value, from, to: from + value.length, left: at + start - 1, right: at + end };
  });
}

export function gridOf(source: string): Grid | undefined {
  const rows: Cell[][] = [];
  let at = 0;
  for (const line of source.split("\n")) {
    const row = cells(line, at);
    if (!row || (rows.length && row.length !== rows[0].length)) return;
    rows.push(row);
    at += line.length + 1;
  }
  if (rows.length < 2 || !rows[1].every((c) => /^:?-+:?$/.test(c.value))) return;
  const [rule] = rows.splice(1, 1);
  return { source, rows, rule };
}

export const escapeCell = (s: string) => s.replace(/\r?\n/g, "<br>").replace(/(\\*)\|/g, (_, slashes) => slashes + (slashes.length % 2 ? "|" : "\\|"));
const lineOf = (values: string[]) => "| " + values.join(" | ") + " |";

export function tableMarkdown(data: string[][]): string {
  if (!data.length) return "";
  const width = data.reduce((w, row) => Math.max(w, row.length), 1);
  const lines = data.map((row) => lineOf(Array.from({ length: width }, (_, i) => escapeCell(row[i] ?? ""))));
  lines.splice(1, 0, lineOf(Array(width).fill("---")));
  return lines.join("\n");
}

export function blankTable(columns: number, rows: number): string {
  return tableMarkdown([Array.from({ length: columns }, (_, i) => "Column " + (i + 1)), ...Array.from({ length: rows }, () => [])]);
}

/** Only the differing run inside a cell. Preserve CRDT positions and undo history
 * on either side, even when typing in the middle of a long imported cell. */
export function setCell(cell: Cell, next: string): Edit {
  const before = cell.value, after = escapeCell(next);
  let a = 0, b = 0;
  while (a < before.length && before[a] === after[a]) a++;
  while (b < before.length - a && b < after.length - a && before[before.length - b - 1] === after[after.length - b - 1]) b++;
  // Never cut a surrogate pair in half in the shared text.
  if (a && /[\uD800-\uDBFF]/.test(before[a - 1])) a--;
  if (b && /[\uDC00-\uDFFF]/.test(before[before.length - b])) b--;
  return { from: cell.from + a, to: cell.to - b, insert: after.slice(a, after.length - b) };
}

export type GridAction = "addRow" | "dropRow" | "addColumn" | "dropColumn" | "clear" | "left" | "center" | "right";
export function gridEdits(grid: Grid, r: number, c: number, action: GridAction): Edit[] {
  const { source, rows, rule } = grid;
  const here = rows[r]?.[c];
  if (!here) return [];
  const all = [rows[0], rule, ...rows.slice(1)];
  switch (action) {
    case "clear": return [setCell(here, "")];
    case "left": case "right": case "center":
      return [setCell(rule[c], { left: ":---", right: "---:", center: ":---:" }[action])];
    case "addColumn": return all.map((row) => {
      const pos = row[c].right;
      return { from: pos, to: pos, insert: row === rule ? "| --- " : "|  " };
    });
    case "dropColumn": return rule.length === 1 ? [] : all.map((row) => ({ from: row[c].left, to: row[c].right, insert: "" }));
    case "addRow": {
      const end = source.indexOf("\n", (r === 0 ? rule : rows[r])[0].left);
      const pos = end < 0 ? source.length : end;
      return [{ from: pos, to: pos, insert: "\n" + lineOf(Array(rule.length).fill("")) }];
    }
    case "dropRow": {
      if (!r) return [];
      const start = source.lastIndexOf("\n", here.left);
      const end = source.indexOf("\n", here.right);
      return [{ from: start, to: end < 0 ? source.length : end, insert: "" }];
    }
  }
}

/** Markdown grids, Excel, Sheets and tab-separated text. Avoid treating ordinary indented prose as a grid. */
export function pastedGrid(text: string): string | undefined {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  if (lines[0].trimStart().startsWith("|")) {
    const grid = gridOf(lines.join("\n"));
    if (grid) return grid.source;
  }
  const data = spreadsheet(text);
  if (!data || data.length < 2 || data.every(row=>!row[0])) return;
  return tableMarkdown(data);
}

// Each line in a cell can carry its own checkbox. Keep offsets in the
// unmodified Markdown so ticking one box never rewrites the cell or row.
export function cellLines(value: string) {
  let start = 0;
  return value.split(/<br>/i).map(raw => {
    const from = start;
    start += raw.length + 4;
    const box = /^(\s*)([☐☑]|\[[ xX]\])(?: |$)/.exec(raw);
    const prefix = box?.[0] ?? "";
    return {from, raw, text: raw.slice(prefix.length), prefix, mark: box?.[2], checked: /^(☑|\[[xX]\])$/.test(box?.[2] ?? ""), at: from + (box?.[1].length ?? 0)};
  });
}

// A caption repeats only short, plain labels. Don't duplicate mentions, links,
// action items or other active Markdown from a parent cell.
export function tableContext(row: string, column: string): string {
  const labels = [row, column].map((s) => s.trim()).filter((s) =>
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,/()&+–—-]{0,63}$/u.test(s) && !/^See (table|list) \d+ below/i.test(s)
  );
  return labels.length ? " — " + [...new Set(labels)].join(" · ") : "";
}

// Excel and Sheets quote cells containing line breaks, tabs or double quotes.
export function spreadsheet(text: string): string[][] | undefined {
  if (!text.includes("\t") || text.length > 1_000_000) return;
  const data: string[][] = [];
  const source = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  let row: string[] = [], value = "", quoted = false, count = 0;
  for (let i = 0; i <= source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (source[i+1] === '"') { value += '"'; i++; }
      else if (i+1 === source.length || /[\t\n]/.test(source[i+1])) quoted = false;
      else return;
    } else if (ch === '"' && !value) quoted = true;
    else if (ch === "\t" || ch === "\n" || i === source.length) {
      if (++count > 30000) return;
      row.push(value);
      value = "";
      if (ch !== "\t") {
        if (row.length < 2 || (data.length && row.length !== data[0].length)) return;
        data.push(row);
        row = [];
      }
    } else value += ch;
  }
  return quoted ? undefined : data;
}

// Grow only the edges, retaining existing row IDs in the collaborative text.
export function pasteCells(grid: Grid, r: number, c: number, data: string[][]) {
  if (!grid.rows[r]?.[c] || !data[0]?.length || data.some(row=>row.length!==data[0].length)) return;
  const width = Math.max(grid.rule.length, c + data[0].length);
  const height = Math.max(grid.rows.length, r + data.length);
  if (width * height > 1200) return;
  const changes: Edit[] = [];
  let overwritten = 0;
  function extend(row: Cell[], values: string[]) {
    if (!values.length) return;
    const pos = row.at(-1)!.right;
    changes.push({from:pos,to:pos,insert:values.map(v=>"| "+escapeCell(v)+" ").join("")});
  }
  const extra = width - grid.rule.length;
  extend(grid.rule, Array(extra).fill("---"));
  for (const [i,row] of grid.rows.entries()) {
    const values = data[i-r];
    if (values) for (let j=c; j<Math.min(row.length,c+values.length);j++) {
      const before = row[j], after = values[j-c].trim();
      if (before.value === escapeCell(after)) continue;
      if (before.value) overwritten++;
      changes.push(setCell(before,after));
    }
    extend(row,Array.from({length:extra},(_,k)=>values?.[row.length+k-c]?.trim() ?? ""));
  }
  const end = grid.source.length;
  for (let i=grid.rows.length; i<height; i++) {
    const values = Array.from({length:width}, (_,j)=>escapeCell(data[i-r][j-c]?.trim() ?? ""));
    changes.push({from:end,to:end,insert:"\n"+lineOf(values)});
  }
  return {changes:changes.sort((a,b)=>a.from-b.from),overwritten};
}
