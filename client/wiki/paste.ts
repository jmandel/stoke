import { linkDestination } from "../../src/wiki/format";
import { pastedGrid, tableContext, tableMarkdown } from "../../src/wiki/table";

// Read an inert fragment. Never mount clipboard DOM or copy its attributes.
// Leave mixed prose and tables to the editor's normal plain-text paste.
export function clipboardGrid(text: string, html: string, source: () => string) {
  if (!/<table\b/i.test(html)) return pastedGrid(text);
  if (html.length > 1_000_000) return pastedGrid(text);
  const template = document.createElement("template");
  template.innerHTML = html;
  const root = template.content;
  root.querySelectorAll("style,script,template,noscript,meta,link").forEach((node) => node.remove());
  const outer = root.querySelector("table");
  if (!outer) return pastedGrid(text);
  outer.remove();
  if (root.textContent?.trim() || root.querySelector("table,img,video,svg")) return;
  // A spreadsheet often provides both TSV and HTML. Prefer TSV only when
  // nothing meaningful in the markup would be dropped.
  if (!outer.querySelector("table,a[href],input,br,[rowspan],[colspan],caption")) {
    const plain = pastedGrid(text);
    if (plain) return plain;
  }
  let number = 0;
  if (outer.querySelector("table")) {
    for (const m of source().matchAll(/^\*\*Table (\d{1,8})\b/gm)) number = Math.max(number, Number(m[1]));
  }
  const parts: string[] = [];
  let budget = 30000;
  const literal = (s: string) => s.replace(/\s+/g, " ").replace(/([\\`*_[\]<>!~])/g, "\\$1");
  function extract(table: HTMLTableElement, label = "", depth = 0): string {
    if (depth > 12) throw new RangeError();
    const at = parts.push("") - 1;
    const rows: string[][] = [];
    const until: number[] = [];
    const elements = Array.from(table.rows);
    for (const [i, tr] of elements.entries()) {
      const row: string[] = [];
      const skip = () => {
        while (until[row.length] > i) row.push("");
      };
      for (const cell of Array.from(tr.cells)) {
        skip();
        const c = row.length;
        const column = i && elements[0].cells[0]?.tagName === "TH" ? rows[0][c] : "";
        const context = tableContext(c ? row[0] : "", column ?? "");
        function read(node: Node, level: number): string {
          if (level > 64) throw new RangeError();
          if (node.nodeType === 3) return literal(node.textContent ?? "");
          const el = node as HTMLElement;
          if (el.tagName === "TABLE") {
            const n = ++number;
            extract(el as HTMLTableElement, "Table " + n + context, depth + 1);
            return "\nSee table " + n + " below\n";
          }
          if (el.tagName === "BR") return "\n";
          if (el.tagName === "IMG") return literal(el.getAttribute("alt") ?? "");
          if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "checkbox")
            return (el as HTMLInputElement).checked ? "☑ " : "☐ ";
          const body = Array.from(node.childNodes, (child) => read(child, level + 1)).join("");
          if (el.tagName === "A" && body.trim() && !body.includes("\n")) {
            const to = linkDestination(el.getAttribute("href")?.trim() || "");
            if (to) return "[" + body + "](" + to + ")";
          }
          return /^(P|DIV|LI)$/.test(el.tagName) ? "\n" + body + "\n" : body;
        }
        row.push(
          read(cell, 0)
            .replace(/ *\n[ \n]*/g, "\n")
            .trim(),
        );
        while (row.length < c + cell.colSpan) row.push("");
        for (let j = c; j < row.length; j++) until[j] = i + (cell.rowSpan || elements.length);
      }
      skip();
      budget -= Math.max(1, row.length);
      if (budget < 0) throw new RangeError();
      rows.push(row);
    }
    const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
    if (!width || width * rows.length > 30000) throw new RangeError();
    parts[at] = [label && "**" + label + "**", literal(table.caption?.textContent ?? "").trim(), tableMarkdown(rows)]
      .filter(Boolean)
      .join("\n\n");
    return parts[at];
  }
  try {
    extract(outer);
    return parts.join("\n\n");
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return;
  }
}
