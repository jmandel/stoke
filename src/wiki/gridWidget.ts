import { WidgetType, type EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { cellLines, escapeCell, gridEdits, setCell, type Grid, type GridAction } from "./table";

/**
 * Keep inputs mounted while people type. CodeMirror can recycle a widget's DOM at
 * a different offset after an edit above it. Events read its current model, never
 * a position captured by a click handler at mount time.
 */
const models = new WeakMap<HTMLElement, GridWidget>();
const factories = new WeakMap<HTMLElement, (i: number) => void>();
const controls: [GridAction, string][] = [
  ["addRow", "+ Row"],
  ["addColumn", "+ Column"],
  ["clear", "Clear cell"],
  ["left", "Left"],
  ["center", "Center"],
  ["right", "Right"],
  ["dropRow", "Delete row"],
  ["dropColumn", "Delete column"],
];

export class GridWidget extends WidgetType {
  constructor(
    readonly start: number,
    readonly grid: Grid,
  ) {
    super();
  }

  override eq(other: GridWidget) {
    return this.start === other.start && this.grid.source === other.grid.source;
  }

  override get estimatedHeight() {
    return this.grid.rows.length * 40 + 42;
  }

  override toDOM(view: EditorView) {
    const root = document.createElement("div");
    root.className = "wr-grid";
    root.contentEditable = "false";
    const tools = root.appendChild(document.createElement("div"));
    tools.className = "wr-grid-tools";
    const table = root.appendChild(document.createElement("table"));
    table.style.minWidth = this.grid.rule.length * 118 + "px";
    const title = tools.appendChild(document.createElement("span"));
    let row = 0,
      col = 0,
      line = 0;
    const focus = (r: number, c: number, i = 0) => {
      line = i;
      row = r;
      col = c;
      title.textContent = `Row ${r + 1} · Column ${c + 1}`;
      tools.querySelector<HTMLButtonElement>('[data-op="dropRow"]')!.disabled = r === 0;
      tools.querySelector<HTMLButtonElement>('[data-op="dropColumn"]')!.disabled = table.rows[0].cells.length === 1;
    };
    const edit = (r: number, c: number, op?: GridAction, text?: string) => {
      const { grid, start } = models.get(root)!;
      if (view.state.sliceDoc(start, start + grid.source.length) !== grid.source) return;
      const cell = grid.rows[r][c];
      // Padding around a pipe is not content. Leave a trailing space in the
      // focused input until the next word arrives rather than doubling it.
      if (!op && cell.value === escapeCell(text!.trim())) return;
      const edits = op ? gridEdits(grid, r, c, op) : [setCell(cell, text!.trim())];
      const changes = edits.map(({ from, to, insert }) => ({ from: start + from, to: start + to, insert }));
      if (!changes.length) return;
      view.dispatch({ changes, userEvent: op ? "input.table" : "input.type" });
      // A change of shape remounts this widget. Restore the operator's focus
      // to the inserted cell (or its nearest neighbor after removal). Never
      // move focus on somebody else's structural edit.
      if (op === "addRow" || op === "addColumn" || op === "dropRow" || op === "dropColumn") {
        for (const widget of view.contentDOM.querySelectorAll<HTMLElement>(".wr-grid")) {
          if (models.get(widget)?.start !== start) continue;
          const rows = widget.querySelector("table")!.rows;
          const cells = rows[Math.min(rows.length - 1, op === "addRow" ? r + 1 : r)].cells;
          cells[Math.min(cells.length - 1, op === "addColumn" ? c + 1 : c)].querySelector("textarea")?.focus();
          break;
        }
      }
    };
    for (const [op, label] of controls) {
      const button = tools.appendChild(document.createElement("button"));
      button.type = "button";
      button.textContent = label;
      button.dataset.op = op;
      button.title =
        op === "addRow" ? "Insert below selected row" : op === "addColumn" ? "Insert after selected column" : label;
      button.onmousedown = (e) => e.preventDefault();
      button.onclick = () => {
        if ((op === "dropColumn" || op === "dropRow") && !confirm(label + " from the shared draft?")) return;
        edit(row, col, op);
      };
    }
    const boxTool = tools.appendChild(document.createElement("button"));
    boxTool.type = "button";
    boxTool.textContent = "Checkbox";
    boxTool.title = "Add or remove a checkbox on the current line";
    boxTool.onmousedown = (e) => e.preventDefault();
    const changeLine = (
      r: number,
      c: number,
      i: number,
      fn: (part: ReturnType<typeof cellLines>[number]) => string,
    ) => {
      const cell = models.get(root)!.grid.rows[r][c];
      const parts = cellLines(cell.value);
      if (!parts[i]) return;
      const part = parts[i];
      edit(r, c, undefined, cell.value.slice(0, part.from) + fn(part) + cell.value.slice(part.from + part.raw.length));
    };
    boxTool.onclick = () => changeLine(row, col, line, (p) => (p.mark ? p.text : "☐ " + p.text));
    for (const [r, cells] of this.grid.rows.entries()) {
      const tr = table.insertRow();
      for (let c = 0; c < cells.length; c++) {
        const td = tr.appendChild(document.createElement(r ? "td" : "th"));
        const makeLine = (i: number) => {
          const wrap = td.appendChild(document.createElement("div"));
          wrap.className = "wr-cell-line";
          const box = wrap.appendChild(document.createElement("input"));
          box.type = "checkbox";
          box.onfocus = () => focus(r, c, i);
          box.onchange = () =>
            changeLine(
              r,
              c,
              i,
              (p) => p.raw.slice(0, p.at - p.from) + (box.checked ? "☑" : "☐") + p.raw.slice(p.at - p.from + 1),
            );
          const input = wrap.appendChild(document.createElement("textarea"));
          input.rows = 1;
          input.setAttribute("aria-label", `Row ${r + 1}, column ${c + 1}` + (i ? `, line ${i + 1}` : ""));
          input.onfocus = () => focus(r, c, i);
          input.oninput = () => changeLine(r, c, i, (p) => (p.mark ? p.prefix.trimEnd() + " " : "") + input.value);
          input.onkeydown = (e) => {
            if ((e.metaKey || e.ctrlKey) && /^(z|y)$/i.test(e.key)) {
              e.preventDefault();
              const key = e.shiftKey || e.key.toLowerCase() === "y" ? "Mod-y" : "Mod-z";
              yUndoManagerKeymap.find((k) => k.key === key)?.run?.(view);
            } else if (e.key === "Backspace" && i > 0 && input.selectionStart === 0 && input.selectionEnd === 0) {
              e.preventDefault();
              const current = models.get(root)!.grid.rows[r][c].value;
              const part = cellLines(current)[i];
              const previous = td.querySelectorAll("textarea")[i - 1];
              const pos = previous.value.length;
              edit(r, c, undefined, current.slice(0, part.from - 4) + current.slice(part.from + part.prefix.length));
              previous.focus();
              previous.setSelectionRange(pos, pos);
            } else if (e.key === "Enter" && e.shiftKey) {
              e.preventDefault();
              const { value, selectionStart: a, selectionEnd: b } = input;
              changeLine(r, c, i, (p) => p.prefix + value.slice(0, a) + "<br>" + (p.mark ? "☐ " : "") + value.slice(b));
              const next = td.querySelectorAll("textarea")[i + 1];
              next?.focus();
              next?.setSelectionRange(0, 0);
            } else if (e.key === "Enter") {
              e.preventDefault();
              const next = table.rows[r + 1]?.cells[c].querySelector("textarea");
              if (next) next.focus();
              else edit(r, c, "addRow");
            } else if (e.key === "Escape") {
              e.preventDefault();
              const { grid, start } = models.get(root)!;
              view.dispatch({ selection: { anchor: start + grid.source.length } });
              view.focus();
            }
          };
        };
        factories.set(td, makeLine);
      }
    }
    this.updateDOM(root);
    focus(0, 0);
    return root;
  }

  override updateDOM(root: HTMLElement) {
    const rows = root.querySelector("table")!.rows;
    const grid = this.grid;
    if (rows.length !== grid.rows.length || rows[0].cells.length !== grid.rule.length) return false;
    models.set(root, this);
    for (const [r, cells] of grid.rows.entries()) {
      for (const [c, cell] of cells.entries()) {
        const td = rows[r].cells[c];
        const parts = cellLines(cell.value);
        while (td.children.length > parts.length) td.lastElementChild!.remove();
        while (td.children.length < parts.length) factories.get(td)!(td.children.length);
        for (const [i, part] of parts.entries()) {
          const wrap = td.children[i];
          const box = wrap.querySelector("input")!;
          box.hidden = !part.mark;
          box.checked = part.mark === "☑";
          if (part.mark)
            box.setAttribute("aria-label", part.text || `Row ${r + 1}, column ${c + 1}, checkbox ${i + 1}`);
          const input = wrap.querySelector("textarea")!;
          const rule = grid.rule[c].value;
          input.style.textAlign = rule.endsWith(":") ? (rule.startsWith(":") ? "center" : "right") : "left";
          const active = document.activeElement === input;
          if (input.value === part.text || (active && escapeCell(input.value.trim()) === part.text)) continue;
          const before = input.value,
            caret = input.selectionStart;
          input.value = part.text;
          if (active) {
            // Account for insertions/deletions by a remote editor before this caret.
            const shift = part.text.length - before.length;
            const pos = part.text.startsWith(before.slice(0, caret)) ? caret : Math.max(0, caret + shift);
            input.setSelectionRange(pos, pos);
          }
        }
      }
    }
    return true;
  }
}
