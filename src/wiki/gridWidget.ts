import { toggleInline } from "./format";
import { EditorState, Facet } from "@codemirror/state";
import { WidgetType, type EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { pasteCells, spreadsheet, cellLines, escapeCell, gridEdits, setCell, type Grid, type GridAction } from "./table";

// A grid owns focus independently of the surrounding CodeMirror selection.
export function formatCell(input: HTMLTextAreaElement, mark: string) {
  if (!input.isConnected) return;
  const state = EditorState.create({
    doc: input.value,
    selection: { anchor: input.selectionStart, head: input.selectionEnd },
  });
  const next = state.update(toggleInline(state, mark)).state;
  input.focus();
  input.value = next.doc.toString();
  input.setSelectionRange(next.selection.main.from, next.selection.main.to);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Keep inputs mounted while people type. CodeMirror can recycle a widget's DOM at
 * a different offset after an edit above it. Events read its current model, never
 * a position captured by a click handler at mount time.
 */
export const tableUndoBoundary = Facet.define<() => void>();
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
    // Size once per shape. Typing and peer edits must not move adjacent columns.
    const widths = this.grid.rule.map((_,c) => {
      const longest = Math.max(...this.grid.rows.map(row => row[c].value.length));
      return longest > 40 && (c !== 0 || this.grid.rule.length < 5) ? 218 : 118;
    });
    const minimum = widths.reduce((a,b)=>a+b,0);
    table.style.minWidth = minimum + "px";
    const columns = table.appendChild(document.createElement("colgroup"));
    for (const width of widths) columns.appendChild(document.createElement("col")).style.width = width * 100 / minimum + "%";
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
    const refocus = (r:number,c:number,start:number) => {
      for (const widget of view.contentDOM.querySelectorAll<HTMLElement>(".wr-grid")) {
        if (models.get(widget)?.start !== start) continue;
        const rows = widget.querySelector("table")!.rows;
        const cells = rows[Math.min(rows.length-1,r)].cells;
        cells[Math.min(cells.length-1,c)].querySelector("textarea")?.focus();
        break;
      }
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
        refocus(op === "addRow" ? r+1 : r, op === "addColumn" ? c+1 : c, start);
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
    boxTool.onclick = () => changeLine(row, col, line, (p) => (p.mark ? p.text : "[ ] " + p.text));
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
              (p) => p.raw.slice(0, p.at - p.from) + (box.checked ? "[x]" : "[ ]") + p.raw.slice(p.at - p.from + (p.mark?.length ?? 0)),
            );
          const input = wrap.appendChild(document.createElement("textarea"));
          input.rows = 1;
          input.setAttribute("aria-label", `Row ${r + 1}, column ${c + 1}` + (i ? `, line ${i + 1}` : ""));
          input.onfocus = () => focus(r, c, i);
          const advance = () => {
            const next = table.rows[r + 1]?.cells[c].querySelector("textarea");
            if (next) next.focus();
            else edit(r, c, "addRow");
          };
          input.onbeforeinput = (event) => {
            // Android keyboards can send Enter as an editing operation with
            // no usable keydown. Never leave a hidden newline in a single line.
            if (event.inputType === "insertLineBreak" && event.cancelable && !event.isComposing) {
              event.preventDefault();
              advance();
            }
          };
          input.oninput = () => {
            const value = input.value;
            const before = value.slice(0,input.selectionStart).split("\n");
            if (before.length > 1) input.value = value.split("\n",1)[0];
            changeLine(r, c, i, (p) => (p.mark ? p.prefix.trimEnd() + " " : "") + value.replaceAll("\n","<br>"));
            if (before.length > 1) {
              const next = td.querySelectorAll("textarea")[i+before.length-1];
              const pos = before.at(-1)!.length;
              next?.focus();
              next?.setSelectionRange(pos,pos);
            }
          };
          input.onpaste = (e) => {
            e.stopPropagation();
            const values = spreadsheet(e.clipboardData?.getData("text/plain") || "");
            if (!values) return;
            e.preventDefault();
            const {grid,start} = models.get(root)!;
            const result = pasteCells(grid,r,c,values);
            if (!result) return alert("This paste would exceed 1,200 cells. Split the table or paste in Source.");
            if (!result.changes.length) return;
            if (result.overwritten && !confirm("Paste "+values.length+" × "+values[0].length+" cells and replace "+result.overwritten+" nonempty cells in the shared draft?")) return;
            if (view.state.sliceDoc(start,start+grid.source.length)!==grid.source) return;
            const stop = view.state.facet(tableUndoBoundary)[0];
            stop?.();
            view.dispatch({changes:result.changes.map(e=>({...e,from:e.from+start,to:e.to+start})), userEvent:"input.paste"});
            stop?.();
            refocus(r,c,start);
          };
          input.onkeydown = (e) => {
            if (e.isComposing) return;
            if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[bi]$/i.test(e.key)) {
              e.preventDefault();
              formatCell(input, e.key.toLowerCase() === "b" ? "**" : "*");
              return;
            }
            if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
              const width = tr.cells.length;
              const pos = r*width+c+(e.shiftKey?-1:1);
              if (pos<0) return;
              e.preventDefault();
              const next = table.rows[Math.floor(pos/width)]?.cells[pos%width].querySelector("textarea");
              if (next) { next.focus(); next.select(); }
              else edit(r,0,"addRow");
              return;
            }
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
              changeLine(r, c, i, (p) => p.prefix + value.slice(0, a) + "<br>" + (p.mark ? "[ ] " : "") + value.slice(b));
              const next = td.querySelectorAll("textarea")[i + 1];
              next?.focus();
              next?.setSelectionRange(0, 0);
            } else if (e.key === "Enter") {
              e.preventDefault();
              advance();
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
          box.checked = part.checked;
          if (part.mark)
            box.setAttribute("aria-label", part.text || `Row ${r + 1}, column ${c + 1}, checkbox ${i + 1}`);
          const input = wrap.querySelector("textarea")!;
          const rule = grid.rule[c].value;
          input.style.textAlign = rule.endsWith(":") ? (rule.startsWith(":") ? "center" : "right") : "left";
          if (wrap.getAttribute("data-text") !== part.text) wrap.setAttribute("data-text", part.text);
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
