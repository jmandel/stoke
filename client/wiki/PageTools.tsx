import { LinkDetails, type LinkSelection } from "./LinkDetails";
import { editorLink } from "../../src/wiki/editorLink";
import { PageForm } from "./PageForm";
import { QuarterSummary } from "../forms/Week";
import React, { useEffect, useRef, useState } from "react";
import { Compartment, type TransactionSpec } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage, markdownKeymap } from "@codemirror/lang-markdown";
import { UndoManager } from "yjs";
import { yUndoManagerKeymap } from "y-codemirror.next";
import {
  Bold,
  Code,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTree,
  ListTodo,
  Vote,
  Plus,
  Quote,
  Radio,
  Redo2,
  SquareCheck,
  Strikethrough,
  Table2,
  Undo2,
  type LucideIcon,
} from "lucide-react";
import { visualProjection, type Pick } from "../../src/wiki/visual";
import {
  codeBlock,
  jsonDocument,
  markdownBlock,
  insertionPoint,
  issueKey,
  lineStyle,
  toggleInline,
  type InsertionPoint,
} from "../../src/wiki/format";
import { formatCell, tableUndoBoundary } from "../../src/wiki/gridWidget";
import { clipboardGrid, richPaste } from "./paste";
import type { CoSession } from "../../src/wiki/coedit";
import { syntaxTree } from "@codemirror/language";
import { Overlay } from "./Overlay";
import { Insert } from "./Insert";

export type Slot = Pick["kind"] | "choose";

export const editorModes = ["Write", "Markdown", "Preview"] as const;
export type EditorMode = (typeof editorModes)[number];
type FieldOutline = { fields: { key: string; title: string }[]; jump: (key: string) => void };

// Both editors use these controls. Each passage has its own CodeMirror state,
// but only the focused passage receives commands. Mode changes reconfigure all
// mounted views in place, preserving selections, undo, Yjs bindings and focus.
export function usePageTools(s: CoSession, mode: EditorMode, fields?: FieldOutline) {
  const [views] = useState(() => new Set<EditorView>());
  const [enabled, enable] = useState(!fields);
  const editor = useRef<EditorView>(null);
  const [projection] = useState(() => new Compartment());
  const projected = useRef(mode === "Write");
  const [dialog, setDialog] = useState<{ kind: Slot; point: InsertionPoint; image?: File }>();
  const [headings, outline] = useState<{ title: string; at: number; depth: number }[]>();
  const listHeadings = () => {
    if (fields) return outline(fields.fields.map((f, at) => ({ title: f.title, at, depth: 1 })));
    const state = editor.current?.state;
    if (!state) return;
    const items: { title: string; at: number; depth: number }[] = [];
    syntaxTree(state).iterate({
      enter(n) {
        if (!/^ATXHeading/.test(n.name)) return;
        items.push({
          title: state.sliceDoc(n.from, n.to).replace(/^#+ +/, ""),
          at: n.from,
          depth: Number(n.name.slice(-1)),
        });
      },
    });
    outline(items);
  };
  const [cell, setCell] = useState<HTMLTextAreaElement>();
  const [style, setStyle] = useState("");
  const [active, mark] = useState("");
  // Android Chrome otherwise pans the entire page when the keyboard opens,
  // leaving the formatting toolbar above the visible part of the screen.
  useEffect(() => {
    const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!viewport || viewport.content.includes("interactive-widget")) return;
    const original = viewport.content;
    viewport.content = original + ", interactive-widget=resizes-content";
    return () => {
      viewport.content = original;
    };
  }, []);
  const visual = mode === "Write";
  const [linkDetails, inspect] = useState<LinkSelection>();
  useEffect(() => {
    inspect(undefined);
  }, [mode, s.text]);
  function showLink(v: EditorView, at: number, target?: HTMLElement) {
    if (v.dom.closest(".folio-canvas")?.getAttribute("data-mode") !== "Write") return false;
    const link = editorLink(v.state, at);
    if (!link) return false;
    const rect = target?.getBoundingClientRect() ?? v.coordsAtPos(at);
    if (!rect) return false;
    const point = insertionPoint(v, { kind: "link", from: link.from, source: link.source });
    const boundary = v.state.facet(tableUndoBoundary)[0];
    const applyLink = (source: string) => {
      boundary?.();
      const changed = point.apply(source);
      boundary?.();
      return changed;
    };
    inspect({
      link,
      point: { ...point, apply: applyLink },
      anchor: new DOMRect(rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top),
      edit: !target,
    });
    return true;
  }
  const open = (kind: Slot, pick?: Pick, image?: File, v = editor.current) => {
    if (!v) return;
    if (editor.current !== v) activate(v);
    if (kind === "link" && !pick && showLink(v, v.state.selection.main.head)) return;
    const point = insertionPoint(v, pick ?? { kind: kind === "choose" ? "action" : kind });
    setDialog({ kind, point, image });
  };
  // Palette commands write at the selection. Meeting shortcuts go to a named
  // section when the authors retained one, without relying on its line number.
  const record = (kind: "motion" | "action") => {
    const view = editor.current;
    if (!view) return;
    const section = kind === "motion" ? /^(decisions|motions)$/i : /^(actions|action items)$/i;
    const { state } = view;
    let found = false;
    let end = state.doc.length;
    syntaxTree(state).iterate({
      enter(n) {
        if (n.name !== "ATXHeading2" || n.from >= end) return;
        if (found) {
          end = n.from;
          return;
        }
        found = section.test(state.sliceDoc(n.from, n.to).replace(/^## +/, "").trim());
      },
    });
    if (found) {
      const anchor = state.sliceDoc(0, end).trimEnd().length;
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
    }
    open(kind);
  };
  const apply = (fn: (v: EditorView) => void) => {
    const v = editor.current;
    if (v) {
      fn(v);
      v.focus();
    }
  };
  function formatSelection(view: EditorView, change: TransactionSpec) {
    // Undo formatting independently of typing on either side of the command.
    const boundary = view.state.facet(tableUndoBoundary)[0];
    boundary?.();
    view.dispatch(change);
    boundary?.();
    return true;
  }
  const inline = (prefix: string) => (view: EditorView) => formatSelection(view, toggleInline(view.state, prefix));
  const line = (prefix: string) => apply((v) => formatSelection(v, lineStyle(v.state, style === prefix ? "" : prefix)));
  const undo = (key: string) => apply((v) => yUndoManagerKeymap.find((b) => b.key === key)?.run?.(v));
  const selection = (v: EditorView) => {
    const range = v.state.selection.main;
    const current = v.state.doc.lineAt(range.head);
    setStyle(
      /^\s*(#{1,6} |> |- \[[xX ]\] |- |\d+\. )/
        .exec(current.text)?.[1]
        .replace(/\d+\./, "1.")
        .replace(/\[[xX]\]/, "[ ]") || "",
    );
    mark(
      ["**", "*", "~~", "`"]
        .filter(
          (m) =>
            v.state.sliceDoc(Math.max(0, range.from - m.length), range.from) === m &&
            v.state.sliceDoc(range.to, range.to + m.length) === m,
        )
        .join("|"),
    );
  };

  function activate(view: EditorView | null) {
    editor.current = view;
    enable(!!view);
    if (view) selection(view);
    else {
      setStyle("");
      mark("");
    }
  }
  const surfaceEvents = {
    onFocusCapture({ target }: React.FocusEvent<HTMLDivElement>) {
      if (fields) activate(EditorView.findFromDOM(target));
      if (target instanceof HTMLTextAreaElement && target.closest(".wr-grid")) setCell(target);
    },
    onBlurCapture() {
      setCell(undefined);
    },
  };
  function render(v: () => EditorView) {
    return visualProjection(
      (p) => open(p.kind, p, undefined, v()),
      (form, session) => <QuarterSummary form={form} session={session} />,
      (block) => <PageForm block={block} preview />,
    );
  }
  function extensions(manager: UndoManager) {
    let current: EditorView;
    const paste = (e: ClipboardEvent | DragEvent, v: EditorView) => {
      const transfer = "clipboardData" in e ? e.clipboardData : e.dataTransfer;
      const file = transfer?.files[0];
      const text = transfer?.getData("text/plain") || "";
      if (file?.type.startsWith("image/")) {
        if ("clientX" in e) {
          const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
          if (pos != null) v.dispatch({ selection: { anchor: pos } });
        }
        open("image", undefined, file, v);
      } else if (v.dom.closest(".folio-canvas")?.getAttribute("data-mode") === "Write" && "clipboardData" in e) {
        // A paste into an example must never become a table, issue or another fence.
        const selection = v.state.selection.main;
        const node = syntaxTree(v.state).resolveInner(selection.from, 1);
        for (let part: typeof node | null = node; part; part = part.parent) {
          if (["FencedCode", "CodeBlock", "InlineCode"].includes(part.name)) return false;
        }
        const plain = text.replace(/\r\n?/g, "\n");
        const markdown = transfer?.getData("text/markdown") || (markdownBlock(plain) ? plain : "");
        const json = !markdown && jsonDocument(text);
        if (json || markdown) {
          manager.stopCapturing();
          if (json || markdownBlock(markdown))
            insertionPoint(v, { kind: "code" }).apply(json ? codeBlock(plain, "json") : markdown, true);
          else v.dispatch(v.state.replaceSelection(markdown), { scrollIntoView: true, userEvent: "input.paste" });
          manager.stopCapturing();
          e.preventDefault();
          return true;
        }
        const grid = clipboardGrid(text, transfer?.getData("text/html") || "", () => v.state.doc.toString());
        if (grid) insertionPoint(v, { kind: "table" }).apply(grid, true);
        else if (issueKey(text.trim())) open("issue", { kind: "issue", url: text.trim() }, undefined, v);
        else {
          const rich = richPaste(transfer?.getData("text/html") || "", () => v.state.doc.toString());
          if (!rich) return false;
          manager.stopCapturing();
          if (rich.block && v.state.selection.main.empty) insertionPoint(v, { kind: "table" }).apply(rich.text, true);
          else v.dispatch(v.state.replaceSelection(rich.text), { scrollIntoView: true, userEvent: "input.paste" });
          manager.stopCapturing();
        }
      } else return false;
      e.preventDefault();
      return true;
    };

    return [
      ViewPlugin.define((v) => {
        current = v;
        views.add(v);
        return {
          destroy() {
            views.delete(v);
          },
        };
      }),
      projection.of(visual ? render(() => current) : []),
      EditorView.lineWrapping,
      keymap.of([
        { key: "Mod-b", run: inline("**") },
        { key: "Mod-i", run: inline("*") },
        {
          key: "Mod-k",
          run: () => {
            open("link");
            return true;
          },
        },
        {
          key: "Mod-s",
          run: () => {
            void s.checkpoint();
            return true;
          },
        },
        {
          key: "/",
          run: (v) => {
            if (
              v.dom.closest(".folio-canvas")?.getAttribute("data-mode") !== "Write" ||
              v.state.doc.lineAt(v.state.selection.main.head).text.trim()
            )
              return false;
            open("choose");
            return true;
          },
        },
        ...yUndoManagerKeymap,
        ...markdownKeymap,
        ...defaultKeymap,
      ]),
      markdown({ base: markdownLanguage }),
      EditorView.domEventHandlers({
        paste,
        drop: paste,
        click(event, view) {
          const el = event.target instanceof Element && event.target.closest<HTMLElement>(".wr-link");
          if (!el || event.button !== 0 || event.detail > 1 || !view.state.selection.main.empty) return false;
          return showLink(view, view.posAtDOM(el), el);
        },
        beforeinput(event, view) {
          // Chromium can rebuild a whole run of projected lines for a single
          // multiline insertion, consuming a blank line beside a distant list.
          // Apply precisely the requested replacement before it mutates the DOM.
          if (
            event.inputType !== "insertText" ||
            !event.cancelable ||
            event.isComposing ||
            !event.data ||
            !/[\n\r]/.test(event.data) ||
            event.target !== view.contentDOM
          )
            return false;
          event.preventDefault();
          view.dispatch(view.state.replaceSelection(event.data), { scrollIntoView: true, userEvent: "input.type" });
          return true;
        },
      }),
      EditorView.updateListener.of((u) => {
        if (editor.current === u.view && (u.selectionSet || u.docChanged)) selection(u.view);
      }),
      tableUndoBoundary.of(() => manager.stopCapturing()),
    ];
  }
  React.useLayoutEffect(() => {
    if (mode === "Preview") return;
    for (const view of views) {
      if (projected.current !== visual)
        view.dispatch({ effects: projection.reconfigure(visual ? render(() => view) : []) });
      view.requestMeasure();
    }
    projected.current = visual;
  }, [mode, views]);
  const tool = (label: string, Icon: LucideIcon, fn: () => void, on?: boolean, availableInGrid = false) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={(!enabled && label !== "Page outline") || (!!cell && !availableInGrid)}
      aria-pressed={cell ? undefined : on}
      onMouseDown={(e) => e.preventDefault()}
      onClick={fn}
    >
      <Icon />
    </button>
  );
  const format = (label: string, icon: LucideIcon, code: string) =>
    tool(
      label,
      icon,
      () => (cell ? formatCell(cell, code) : apply(inline(code))),
      active.split("|").includes(code),
      true,
    );
  const toolbar = (
    <div className="folio-tools" role="group" aria-label="Page tools">
      {tool("Page outline", ListTree, listHeadings)}
      {tool("Undo", Undo2, () => undo("Mod-z"), undefined, true)}
      {tool("Redo", Redo2, () => undo("Mod-y"), undefined, true)}
      <i />
      <select
        disabled={!enabled || !!cell}
        aria-label="Paragraph style"
        value={style.startsWith("#") ? style : ""}
        onChange={(e) => line(e.target.value)}
      >
        <option value="">Paragraph</option>
        {[1, 2, 3, 4, 5, 6].map((n) => (
          <option key={n} value={"#".repeat(n) + " "}>
            Heading {n}
          </option>
        ))}
      </select>
      {format("Bold", Bold, "**")}
      {format("Italic", Italic, "*")}
      {format("Strike", Strikethrough, "~~")}
      {format("Code", Code, "`")}
      <i />
      {tool("Bulleted list", List, () => line("- "), style === "- ")}
      {tool("Numbered list", ListOrdered, () => line("1. "), style === "1. ")}
      {tool("Checklist", SquareCheck, () => line("- [ ] "), style === "- [ ] ")}
      {tool("Quote", Quote, () => line("> "), style === "> ")}
      {tool("Outdent", IndentDecrease, () => line("outdent"))}
      {tool("Indent", IndentIncrease, () => line("indent"))}
      <i />
      {tool("Insert link", Link2, () => open("link"))}
      {tool("Insert table", Table2, () => open("table"))}
      {tool("Insert image", ImagePlus, () => open("image"))}
      {tool("Insert live list", Radio, () => open("list"))}
      {!fields && s.page.meeting && (
        <>
          <i />
          <button
            disabled={!enabled || !!cell}
            title="Record a motion under Decisions"
            onClick={() => record("motion")}
          >
            <Vote />
            Motion
          </button>
          <button disabled={!enabled || !!cell} title="Add a task under Actions" onClick={() => record("action")}>
            <ListTodo />
            Action
          </button>
        </>
      )}
      <button disabled={!enabled || !!cell} onClick={() => open("choose")} className="folio-insert">
        <Plus />
        Insert
      </button>
    </div>
  );
  const overlays = (
    <>
      {linkDetails && visual && (
        <LinkDetails
          selection={linkDetails}
          page={s.page}
          close={(focus) => {
            inspect(undefined);
            if (focus) editor.current?.focus();
          }}
        />
      )}
      {headings && (
        <Overlay heading="Page outline" close={() => outline(undefined)}>
          {headings.length ? (
            headings.map((h) => (
              <button
                key={h.at}
                className="folio-jump"
                style={{ paddingLeft: 8 * h.depth }}
                onClick={() => {
                  outline(undefined);
                  if (fields) {
                    fields.jump(fields.fields[h.at].key);
                    return;
                  }
                  requestAnimationFrame(() =>
                    apply((v) => {
                      const anchor = Math.min(h.at, v.state.doc.length);
                      v.dispatch({
                        selection: { anchor },
                        effects: EditorView.scrollIntoView(anchor, { y: "start", yMargin: 15 }),
                      });
                    }),
                  );
                }}
              >
                {h.title}
              </button>
            ))
          ) : (
            <p>This page has no headings yet. Use the paragraph menu to add one.</p>
          )}
        </Overlay>
      )}
      {dialog && (
        <Insert
          {...dialog}
          passage={!!fields}
          page={s.page}
          close={() => {
            setDialog(undefined);
            requestAnimationFrame(() => editor.current?.focus());
          }}
        />
      )}
    </>
  );
  return { editor, toolbar, overlays, extensions, surfaceEvents, apply, activate };
}
export type PageTools = ReturnType<typeof usePageTools>;
