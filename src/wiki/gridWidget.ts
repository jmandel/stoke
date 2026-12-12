import { WidgetType, type EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { escapeCell, gridEdits, setCell, type Grid, type GridAction } from "./table";

/**
 * Keep inputs mounted while people type. CodeMirror can recycle a widget's DOM at
 * a different offset after an edit above it. Events read its current model, never
 * a position captured by a click handler at mount time.
 */
const models = new WeakMap<HTMLElement, GridWidget>();
const controls: [GridAction, string][] = [
  ["addRow", "+ Row"], ["addColumn", "+ Column"], ["clear", "Clear cell"],
  ["left", "Left"], ["center", "Center"], ["right", "Right"],
  ["dropRow", "Delete row"], ["dropColumn", "Delete column"],
];

export class GridWidget extends WidgetType {
  constructor(readonly start: number, readonly grid: Grid) { super(); }

  override eq(other: GridWidget) {
    return this.start === other.start && this.grid.source === other.grid.source;
  }

  override get estimatedHeight() { return this.grid.rows.length * 40 + 42; }

  override toDOM(view: EditorView) {
    const root = document.createElement("div");
    root.className = "wr-grid";
    root.contentEditable = "false";
    const tools = root.appendChild(document.createElement("div"));
    tools.className = "wr-grid-tools";
    const table = root.appendChild(document.createElement("table"));
    table.style.minWidth = (this.grid.rule.length * 118) + "px";
    const title = tools.appendChild(document.createElement("span"));
    let row = 0, col = 0;
    const focus = (r: number, c: number) => {
      row = r; col = c;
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
      if (changes.length) view.dispatch({ changes, userEvent: op ? "input.table" : "input.type" });
    };
    for (const [op, label] of controls) {
      const button = tools.appendChild(document.createElement("button"));
      button.type = "button";
      button.textContent = label;
      button.dataset.op = op;
      button.title = op === "addRow" ? "Insert below selected row" : op === "addColumn" ? "Insert after selected column" : label;
      button.onmousedown = (e) => e.preventDefault();
      button.onclick = () => {
        if ((op === "dropColumn" || op === "dropRow") && !confirm(label + " from the shared draft?")) return;
        edit(row, col, op);
      };
    }
    for (const [r, cells] of this.grid.rows.entries()) {
      const tr = table.insertRow();
      for (let c = 0; c < cells.length; c++) {
        const td = tr.appendChild(document.createElement(r ? "td" : "th"));
        const input = td.appendChild(document.createElement("textarea"));
        input.rows = 1;
        input.setAttribute("aria-label", `Row ${r + 1}, column ${c + 1}`);
        input.onfocus = () => focus(r, c);
        input.oninput = () => edit(r, c, undefined, input.value);
        input.onkeydown = (e) => {
          if ((e.metaKey || e.ctrlKey) && /^(z|y)$/i.test(e.key)) {
            e.preventDefault();
            const key = e.shiftKey || e.key.toLowerCase() === "y" ? "Mod-y" : "Mod-z";
            yUndoManagerKeymap.find((k) => k.key === key)?.run?.(view);
          } else if (e.key === "Enter" && !e.shiftKey) {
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
        const input = rows[r].cells[c].querySelector("textarea")!;
        const rule = grid.rule[c].value;
        input.style.textAlign = rule.endsWith(":") ? rule.startsWith(":") ? "center" : "right" : "left";
        const active = document.activeElement === input;
        if (input.value === cell.value || (active && escapeCell(input.value.trim()) === cell.value)) continue;
        const before = input.value, caret = input.selectionStart;
        input.value = cell.value;
        if (active) {
          // Account for insertions/deletions by a remote editor before this caret.
          const shift = cell.value.length - before.length;
          const pos = cell.value.startsWith(before.slice(0, caret)) ? caret : Math.max(0, caret + shift);
          input.setSelectionRange(pos, pos);
        }
      }
    }
    return true;
  }
}
