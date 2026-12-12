// The Markdown source editor (CodeMirror 6) bound to the page's shared Yjs text (src/wiki/coedit.ts)
// with y-codemirror.next: everyone's typing appears live, others' cursors and selections show
// with their names, and undo only undoes your own changes. Line wrapping, Markdown highlighting
// (headings stand out, so the page's sections are easy to see) and the usual keyboard handling.
// Tab is left to move focus (Esc then Tab, or Tab directly), so keyboard users are never trapped.
// Pasting or dropping images uploads them (src/binary/upload.ts): the placeholder and then the
// image go into the shared text, so every co-editor sees both.
import React, { useEffect, useRef, useState } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, placeholder as placeholderExt, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { markdown } from "@codemirror/lang-markdown";
import * as Y from "yjs";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import type { Awareness } from "y-protocols/awareness";
import { imageFiles, pasteImages, type ImageTarget } from "../binary/upload";
import { placeholderInsert } from "../binary/model";
import { pageAssist, toggleAsideAt, type EditorVocab } from "../blocks/editor";

/** Move the section the cursor is in into the page's side column or back (`{aside}` on its heading). */
const toggleAside = (view: EditorView) => {
  const change = toggleAsideAt(view.state.doc.toString(), view.state.selection.main.head);
  if (change) view.dispatch({ changes: change });
  view.focus();
  return true;
};
/** The editor page's Side column button asks the editor on screen to toggle (src/wiki/pages.tsx). */
export const TOGGLE_ASIDE_EVENT = "stoke:toggle-aside";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { Toolbar } from "./Toolbar";
import { InsertDialog } from "./InsertDialog";
import { visualProjection, type Pick } from "./visual";
import { insertionPoint, issueKey, toggleInline, type InsertionPoint } from "./format";
import { pastedGrid } from "./table";
import type { Page } from "./model";
import { keepScrollOnRemoteChanges } from "./keepScroll";

const theme = EditorView.theme({
  "&": { fontSize: "15px", color: "var(--text)", border: "1px solid var(--border-strong)", borderRadius: "4px", background: "var(--bg)", height: "100%" },
  "&.cm-focused": { outline: "2px solid var(--blue)", outlineOffset: "-1px" },
  // Prose in the page font (monospace made lines short and hard to read); code stays monospace.
  ".cm-scroller": { fontFamily: "inherit", fontSize: "15px", lineHeight: "24px", overflow: "auto" },
  ".cm-content": { padding: "10px 0", caretColor: "var(--text)" },
  ".cm-line": { padding: "0 12px" },
  // Others' cursors: always labelled with the name (colour is only a hint).
  ".cm-ySelectionInfo": { opacity: 1, fontFamily: "system-ui, sans-serif", fontSize: "11px", top: "-1.35em", borderRadius: "3px", padding: "0 4px", whiteSpace: "nowrap" },
  ".cm-ySelectionCaret": { borderLeftWidth: "2px" },
  ".cm-placeholder": { color: "var(--text-subtlest)" },
  ".cm-cursor": { borderLeftColor: "var(--text)" },
  // Checks as you type (src/blocks/editor.ts): underlines that do not rely on colour alone (wavy for errors, dotted for warnings).
  ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--red-strong)", textUnderlineOffset: "3px" },
  ".cm-lintRange-warning": { backgroundImage: "none", textDecoration: "underline dotted var(--text-subtle)", textDecorationThickness: "2px", textUnderlineOffset: "3px" },
  ".cm-tooltip": { background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border-strong)", borderRadius: "4px", fontSize: "13px" },
  ".cm-tooltip-lint": { maxWidth: "460px" },
  ".cm-diagnostic": { padding: "4px 8px", borderLeftWidth: "4px" },
  ".cm-diagnostic-error": { borderLeftColor: "var(--red-strong)" },
  ".cm-diagnostic-warning": { borderLeftColor: "var(--text-subtle)" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { background: "var(--selection)", color: "var(--text)" },
  ".cm-completionDetail": { color: "var(--text-subtlest)", fontStyle: "normal", marginLeft: "8px" },
  ".cm-help-info a": { color: "var(--blue)" },
  ".cm-gutters": { display: "none" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { background: "var(--selection)" },
});

/** Markdown marks, in theme colours: headings bold and larger (sections stand out), code monospace. */
const highlight = HighlightStyle.define([
  { tag: t.heading1, fontWeight: "700", fontSize: "1.2em" },
  { tag: t.heading2, fontWeight: "700", fontSize: "1.12em" },
  { tag: [t.heading3, t.heading4, t.heading5, t.heading6], fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--blue)" },
  { tag: t.url, color: "var(--text-subtlest)" },
  { tag: t.monospace, fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: "0.88em" },
  { tag: [t.processingInstruction, t.meta, t.comment], color: "var(--text-subtlest)" },
  { tag: t.quote, color: "var(--text-subtle)" },
  { tag: t.contentSeparator, color: "var(--text-subtlest)" },
]);

/** `imageContext`: what pasted images belong to (the page, "Composition/<page id>"). */
/** `vocab`: what the page-block checks and completion know (src/blocks/editor.ts); read on each check. */
/** `onView` gets the editor once made (and null when it goes); `onUpdate` sees each update (scroll sync, src/wiki/scrollSync.ts). */
export function MarkdownSource({ heading, visual, page, space, ytext, awareness, label, onSave, imageContext, vocab, onView, onUpdate }: { heading: React.ReactNode; visual: boolean; page: Page; space?: string; ytext: Y.Text; awareness: Awareness; label: string; onSave?: () => void; imageContext?: string; vocab?: EditorVocab; onView?: (v: EditorView | null) => void; onUpdate?: (u: ViewUpdate) => void }) {
  const mode = useRef(new Compartment());
  const [view, setView] = useState<EditorView | null>(null);
  const [point, setPoint] = useState<InsertionPoint>();
  const open = (v: EditorView, pick: Pick) => {
    const target = insertionPoint(v, pick);
    switch (pick.kind) {
      case "rule": target.apply("---", true); break;
      case "code": target.apply("```\n" + (target.selected || "Code") + "\n```", true); break;
      case "callout": case "warning":
        target.apply("> [!" + (pick.kind === "warning" ? "WARNING" : "NOTE") + "]\n> " + (target.selected || "Add a note").replaceAll("\n", "\n> "), true); break;
      default: setPoint(target); return;
    }
    v.focus();
  };
  useEffect(() => {
    if (view) view.dispatch({ effects: mode.current.reconfigure(visual ? visualProjection((pick) => open(view, pick)) : []) });
  }, [visual, view]);
  const visualRef = useRef(visual);
  visualRef.current = visual;
  const vocabRef = useRef(vocab);
  vocabRef.current = vocab;
  const host = useRef<HTMLDivElement>(null);
  const save = useRef(onSave);
  save.current = onSave;
  const context = useRef(imageContext);
  context.current = imageContext;
  const [uploading, setUploading] = useState<string | null>(null);
  const viewCb = useRef(onView);
  viewCb.current = onView;
  const updateCb = useRef(onUpdate);
  updateCb.current = onUpdate;

  useEffect(() => {
    const undoManager = new Y.UndoManager(ytext);
    // The placeholder goes in at the cursor through the editor; the replacement goes straight into
    // the shared text, found by the placeholder's (unique) text, since positions move as people type.
    const images = (view: EditorView): ImageTarget => ({
      text: () => ytext.toString(),
      insert: (ph) => {
        const sel = view.state.selection.main;
        const ins = placeholderInsert(view.state.doc.toString(), sel.from, ph);
        view.dispatch({ changes: { from: sel.from, to: sel.to, insert: ins }, selection: { anchor: sel.from + ins.length }, userEvent: "input.paste" });
      },
      replace: (ph, md) => {
        const at = ytext.toString().indexOf(ph);
        if (at < 0) return false;
        ytext.doc!.transact(() => { ytext.delete(at, ph.length); if (md) ytext.insert(at, md); });
        return true;
      },
      status: setUploading,
    });
    const take = (view: EditorView, dt: DataTransfer | null, fromClipboard: boolean) => {
      const files = context.current ? imageFiles(dt) : [];
      if (!files.length) return false;
      pasteImages(files, fromClipboard, context.current!, images(view));
      return true;
    };
    let made: EditorView | null = null;
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: ytext.toString(),
        extensions: [
          mode.current.of([]),
          keymap.of([
            { key: "Mod-b", run: (v) => { v.dispatch(toggleInline(v.state, "**")); return true; } },
            { key: "Mod-i", run: (v) => { v.dispatch(toggleInline(v.state, "*")); return true; } },
            { key: "Mod-k", run: (v) => { open(v, { kind: "link" }); return true; } },
            { key: "Mod-s", preventDefault: true, run: () => { save.current?.(); return true; } }, { key: "Mod-Alt-a", preventDefault: true, run: toggleAside }, ...yUndoManagerKeymap, ...defaultKeymap]),
          markdown({ base: markdownLanguage }),
          syntaxHighlighting(highlight),
          EditorView.lineWrapping,
          placeholderExt("Start writing…"),
          EditorView.contentAttributes.of({ "aria-label": label, "aria-multiline": "true" }),
          theme,
          EditorView.domEventHandlers({
            paste: (e, view) => {
              if (take(view, e.clipboardData, true)) { e.preventDefault(); return true; }
              if (!visualRef.current) return false;
              const text = e.clipboardData?.getData("text/plain") ?? "";
              const table = pastedGrid(text);
              if (table) insertionPoint(view, { kind: "table" }).apply(table, true);
              else if (issueKey(text.trim())) open(view, { kind: "issue", url: text.trim() });
              else return false;
              e.preventDefault();
              return true;
            },
            dragover: (e) => { if (context.current && e.dataTransfer?.types.includes("Files")) { e.preventDefault(); return true; } return false; },
            drop: (e, view) => {
              if (!context.current || !imageFiles(e.dataTransfer).length) return false;
              e.preventDefault();
              const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
              if (pos != null) view.dispatch({ selection: { anchor: pos } });
              return take(view, e.dataTransfer, false);
            },
          }),
          yCollab(ytext, awareness, { undoManager }),
          keepScrollOnRemoteChanges(() => made),
          ...pageAssist(() => vocabRef.current),
          EditorView.updateListener.of((u) => updateCb.current?.(u)),
        ],
      }),
    });
    const onToggle = () => toggleAside(v);
    window.addEventListener(TOGGLE_ASIDE_EVENT, onToggle);
    made = v;
    setView(v);
    viewCb.current?.(v);
    return () => { viewCb.current?.(null); window.removeEventListener(TOGGLE_ASIDE_EVENT, onToggle); v.destroy(); undoManager.destroy(); };
  }, [ytext, awareness]);

  return (
    <>
      {view && <Toolbar view={view} aside={() => toggleAside(view)} open={(pick) => open(view, pick)} />}
      {heading}
      <div className={visual ? "wiki-source wr-visual" : "wiki-source"} ref={host} />
      {point && view && <InsertDialog view={view} page={page} space={space} point={point} vocab={vocab} onClose={() => setPoint(undefined)} />}
      {uploading && <div className="wiki-upload small" role="status">{uploading}</div>}
    </>
  );
}
