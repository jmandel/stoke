// Write and Preview side by side scroll together. The map is by source line, not by scroll
// percentage (a live list or an image is far taller than its source): the preview's top-level
// blocks carry data-source-line (PageBody sourceLines), the editor's top visible line maps to a
// preview offset between the two neighbouring blocks, and the preview's scroll position maps back
// through the same anchors (src/sourceLines.ts).
//
// - One requestAnimationFrame per scroll; block offsets are re-measured only after the preview
//   changes (a render, an image loading, a resize), all reads before the one write.
// - The scroll event a programmatic scroll causes is ignored (and, briefly, the editor's own
//   settling as it measures lines it had only estimated), so the panes never chase each other.
// - Typing or moving the cursor keeps the cursor's block in view in the preview. When the preview
//   re-renders (a co-editor's change, a list's results), the preview follows the editor; the editor
//   is never moved for it.
import { useCallback, useEffect, useRef, useState } from "react";
import { Transaction } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { lineForOffset, monotonic, offsetForLine, type Anchor } from "../sourceLines";

/** A pane's scroll events this soon after a programmatic scroll of it are its own settling, not the reader's. */
const SETTLE_MS = 120;

export function useScrollSync(on: boolean) {
  const [view, setView] = useState<EditorView | null>(null);
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const update = useRef<(u: ViewUpdate) => void>(() => {});
  useEffect(() => {
    if (!on || !view || !pane) return;
    const s = attach(view, pane);
    update.current = s.update;
    return () => { update.current = () => {}; s.stop(); };
  }, [on, view, pane]);
  const onUpdate = useCallback((u: ViewUpdate) => update.current(u), []);
  return { onView: setView, onUpdate, previewRef: setPane };
}

type Side = "editor" | "preview";

function attach(view: EditorView, pane: HTMLElement) {
  const scroller = view.scrollDOM;
  let anchors: Anchor[] = [];
  let dirty = true, rendered = true, reveal = false, revealOnRender = false, frame = 0;
  let driver: Side = "editor";
  const expect: Record<Side, number | null> = { editor: null, preview: null };
  const wrote: Record<Side, number> = { editor: 0, preview: 0 };
  const el = (side: Side) => (side === "editor" ? scroller : pane);
  const schedule = () => { if (!frame) frame = requestAnimationFrame(run); };

  const measure = () => {
    const base = pane.getBoundingClientRect().top + pane.clientTop - pane.scrollTop;
    const found: Anchor[] = [];
    for (const b of pane.querySelectorAll<HTMLElement>("[data-source-line]")) {
      const line = Number(b.dataset.sourceLine);
      if (Number.isFinite(line) && b.offsetParent !== null) found.push({ line, top: b.getBoundingClientRect().top - base });
    }
    const lines = view.state.doc.lines;
    if (!found.some((a) => a.line === 0)) found.push({ line: 0, top: 0 });
    found.push({ line: lines, top: pane.scrollHeight });
    anchors = monotonic(found);
    dirty = false;
  };

  /** The source line (fractional: how far down it) at the top of the editor. */
  const editorLine = () => {
    const h = scroller.getBoundingClientRect().top + scroller.clientTop - view.documentTop;
    if (h <= 0) return 0;
    const b = view.lineBlockAtHeight(h);
    const n = view.state.doc.lineAt(b.from).number - 1;
    return n + (b.height > 0 ? Math.min(1, Math.max(0, (h - b.top) / b.height)) : 0);
  };
  /** The editor's scrollTop that puts a (fractional) source line at its top. */
  const editorTopFor = (line: number) => {
    const doc = view.state.doc;
    const n = Math.floor(line);
    const y = n >= doc.lines ? view.contentHeight : (() => { const b = view.lineBlockAt(doc.line(n + 1).from); return b.top + (line - n) * b.height; })();
    return y + view.documentTop - scroller.getBoundingClientRect().top - scroller.clientTop + scroller.scrollTop;
  };
  const max = (e: HTMLElement) => Math.max(0, e.scrollHeight - e.clientHeight);
  const atEnd = (e: HTMLElement) => e.scrollTop >= max(e) - 1;

  const write = (side: Side, top: number) => {
    const e = el(side);
    const t = Math.round(Math.min(max(e), Math.max(0, top)));
    if (Math.abs(t - e.scrollTop) < 1) return;
    e.scrollTop = t;
    expect[side] = t;
    wrote[side] = performance.now();
  };

  function run() {
    frame = 0;
    if (dirty) measure();
    const show = reveal || (rendered && revealOnRender); // typing: again once the preview shows the new text
    if (rendered) revealOnRender = false;
    if (driver === "editor" || rendered) {
      // Reads first: where the editor is, and where the cursor's block is.
      let target = scroller.scrollTop <= 0 ? 0 : atEnd(scroller) && max(scroller) > 0 ? max(pane) : offsetForLine(anchors, editorLine());
      if (show) {
        const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
        const top = offsetForLine(anchors, line), bottom = offsetForLine(anchors, line + 1);
        const h = pane.clientHeight, margin = Math.min(40, h / 4);
        if (top < target + margin || bottom > target + h - margin) {
          if (top < target + margin || bottom - top > h - 2 * margin) target = top - margin;
          else target = bottom - h + margin;
        }
      }
      write("preview", target);
    } else {
      write("editor", pane.scrollTop <= 0 ? 0 : atEnd(pane) && max(pane) > 0 ? max(scroller) : editorTopFor(lineForOffset(anchors, pane.scrollTop)));
    }
    rendered = reveal = false;
  }

  const onScroll = (side: Side) => () => {
    const e = el(side);
    if (expect[side] !== null && Math.abs(e.scrollTop - expect[side]!) < 1) { expect[side] = null; return; }
    expect[side] = null;
    if (performance.now() - wrote[side] < SETTLE_MS) return;
    driver = side;
    schedule();
  };
  // New text or a new size: re-measure, and the preview follows the editor. An image loading only moves
  // blocks (the browser keeps the preview's content in place), so whoever leads keeps leading.
  const changed = () => { dirty = rendered = true; schedule(); };
  const loaded = () => { dirty = true; schedule(); };
  const onEditor = onScroll("editor"), onPreview = onScroll("preview");
  scroller.addEventListener("scroll", onEditor, { passive: true });
  pane.addEventListener("scroll", onPreview, { passive: true });
  pane.addEventListener("load", loaded, true); // images (load does not bubble; capture sees it)
  const mo = new MutationObserver(changed);
  mo.observe(pane, { childList: true, subtree: true, characterData: true });
  const ro = new ResizeObserver(changed);
  ro.observe(pane);
  ro.observe(scroller);
  schedule();

  return {
    update(u: ViewUpdate) {
      // Only this editor's own typing and cursor moves (a co-editor's change carries no user event).
      if (!(u.selectionSet || u.docChanged) || !u.transactions.some((tr) => tr.annotation(Transaction.userEvent) !== undefined)) return;
      driver = "editor";
      reveal = true;
      if (u.docChanged) revealOnRender = true;
      schedule();
    },
    stop() {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", onEditor);
      pane.removeEventListener("scroll", onPreview);
      pane.removeEventListener("load", loaded, true);
      mo.disconnect();
      ro.disconnect();
    },
  };
}
