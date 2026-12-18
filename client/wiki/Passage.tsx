import { useLayoutEffect, useRef, useState } from "react";
import { EditorState, type ChangeSet, type Range } from "@codemirror/state";
import { Decoration, EditorView, placeholder, ViewPlugin, WidgetType } from "@codemirror/view";
import type { PageTools } from "./PageTools";
import * as Y from "yjs";
import { yCollab, yRemoteSelectionsTheme, ySync, ySyncAnnotation, YSyncConfig, ySyncFacet } from "y-codemirror.next";
import type { CoSession } from "../../src/wiki/coedit";
import { fieldRanges } from "../../src/wiki/structured";
import { keepScrollOnRemoteChanges } from "../../src/wiki/keepScroll";

type Span = { from: number; to: number };
type Edit = Span & { insert: string };

// Intersect each unchanged run with this field in both versions. The gaps
// are the only edits to dispatch, even if an agent also changed other fields.
export function passageChanges(delta: Y.YTextEvent["delta"], before: Span, after: Span, markdown: string) {
  const edits: Edit[] = [];
  let old = 0,
    next = 0,
    a = before.from,
    b = after.from;
  function gap(to: number, end: number) {
    if (to > a || end > b) edits.push({ from: a - before.from, to: to - before.from, insert: markdown.slice(b, end) });
  }
  function retain(length: number) {
    const lo = Math.max(0, before.from - old, after.from - next);
    const hi = Math.min(length, before.to - old, after.to - next);
    if (lo < hi) {
      gap(old + lo, next + lo);
      a = old + hi;
      b = next + hi;
    }
    old += length;
    next += length;
  }
  for (const op of delta) {
    if (op.retain) retain(op.retain);
    if (op.delete) old += op.delete;
    if (op.insert) next += typeof op.insert === "string" ? op.insert.length : 1;
  }
  retain(markdown.length - next);
  gap(before.to, after.to);
  return edits;
}

// Positions on the wire and in undo records always refer to the complete
// page. Only CodeMirror sees positions relative to the field.
export class PassageBinding extends YSyncConfig {
  constructor(
    readonly text: Y.Text,
    public span: Span,
  ) {
    super(text, null);
  }
  override toYPos(pos: number, assoc = 0) {
    return super.toYPos(this.span.from + pos, assoc);
  }
  override fromYPos(rpos: Y.RelativePosition) {
    const { pos, assoc } = super.fromYPos(rpos);
    return { pos: Math.max(0, Math.min(pos, this.span.to) - this.span.from), assoc };
  }
  write(changes: ChangeSet) {
    this.text.doc!.transact(() => {
      changes.iterChanges((from, to, at, _end, insert) => {
        const pos = this.span.from + at;
        if (to > from) this.text.delete(pos, to - from);
        if (insert.length) this.text.insert(pos, insert.toString());
      });
    }, this);
  }
}

class Peer extends WidgetType {
  constructor(
    readonly color: string,
    readonly name: string,
  ) {
    super();
  }
  override eq(other: Peer) {
    return other.color === this.color && other.name === this.name;
  }
  override toDOM() {
    const caret = document.createElement("span");
    caret.className = "cm-ySelectionCaret";
    caret.style.backgroundColor = caret.style.borderColor = this.color;
    const info = document.createElement("span");
    info.className = "cm-ySelectionInfo";
    info.textContent = this.name;
    caret.append("\u2060", info, "\u2060");
    return caret;
  }
}

function peers(binding: PassageBinding, awareness: CoSession["awareness"]) {
  const {
    text,
    span: { from, to },
  } = binding;
  const marks: Range<Decoration>[] = [];
  for (const [id, { cursor, user }] of awareness.getStates()) {
    if (id === awareness.clientID || !cursor?.anchor || !cursor?.head) continue;
    const a = Y.createAbsolutePositionFromRelativePosition(cursor.anchor, text.doc!);
    const h = Y.createAbsolutePositionFromRelativePosition(cursor.head, text.doc!);
    if (a?.type !== text || h?.type !== text) continue;
    const color = /^#[0-9a-f]{6}$/i.test(user?.color) ? user.color : "#2f6fb3";
    const lo = Math.max(from, Math.min(a.index, h.index)),
      hi = Math.min(to, Math.max(a.index, h.index));
    if (lo < hi)
      marks.push(
        Decoration.mark({
          class: "cm-ySelection",
          attributes: { style: "background-color:" + color + "33" },
        }).range(lo - from, hi - from),
      );
    if (h.index >= from && h.index <= to)
      marks.push(
        Decoration.widget({
          side: h.index > a.index ? -1 : 1,
          widget: new Peer(color, user?.name || "Anonymous"),
        }).range(h.index - from),
      );
  }
  return Decoration.set(marks, true);
}

// A peer may be replacing the document structure. Never let an invalid
// intermediate snapshot take down a Yjs observer or write at the old offset.
function rangesOf(markdown: string) {
  try {
    return fieldRanges(markdown);
  } catch {
    return new Map<string, Span>();
  }
}

// Parse only once per transaction, regardless of the number of editors.
const snapshots = new WeakMap<Y.YTextEvent, { markdown: string; ranges: Map<string, Span> }>();
function snapshot(event: Y.YTextEvent) {
  let current = snapshots.get(event);
  if (!current) {
    const markdown = event.target.toString();
    current = { markdown, ranges: rangesOf(markdown) };
    snapshots.set(event, current);
  }
  return current;
}

export function Passage({
  session,
  linkId,
  label,
  tools,
  ytext,
}: {
  session: CoSession;
  linkId: string;
  label: string;
  tools: PageTools;
  ytext?: Y.Text;
}) {
  const { text, awareness } = session;
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    // Native Y.Map("fields") prose field: bind directly to its nested Y.Text with zero marker smuggling.
    if (ytext) {
      setError("");
      const manager = new Y.UndoManager(ytext);
      const view = new EditorView({
        parent: host.current!,
        doc: ytext.toString(),
        extensions: [
          tools.extensions(manager),
          placeholder("Start writing…"),
          EditorView.contentAttributes.of({ "aria-label": label, "aria-multiline": "true" }),
          yCollab(ytext, awareness, { undoManager: manager }),
          keepScrollOnRemoteChanges(() => view),
        ],
      });
      return () => {
        view.destroy();
        manager.destroy();
      };
    }

    const raw = text.toString();
    const span = rangesOf(raw).get(linkId);
    const missing = "This field changed outside the form. Review the latest draft before editing.";
    if (!span) {
      setError(missing);
      return;
    }
    setError("");

    const binding = new PassageBinding(text, span);
    const manager = new Y.UndoManager(text, { trackedOrigins: new Set() });
    // Retain y-codemirror's table, keyboard and native undo handlers.
    // Replace its whole-page sync plugin with the field binding.
    const plugins = yCollab(text, null, { undoManager: manager });
    if (!Array.isArray(plugins) || !plugins.includes(ySync))
      throw Error("Unsupported CodeMirror collaboration configuration");
    let valid = true;
    const view: EditorView = new EditorView({
      parent: host.current!,
      doc: raw.slice(span.from, span.to),
      extensions: [
        tools.extensions(manager),
        placeholder("Start writing…"),
        EditorView.contentAttributes.of({ "aria-label": label, "aria-multiline": "true" }),
        EditorState.transactionFilter.of((tr) => {
          if (!tr.docChanged || tr.annotation(ySyncAnnotation)) return tr;
          if (!valid) return [];
          const reserved = /^<!-- (?:stoke-field |stoke-document |\/stoke-document -->)/m.test(tr.newDoc.toString());
          setError(reserved ? "This edit contains a reserved page marker. Remove it and try again." : "");
          return reserved ? [] : tr;
        }),
        ViewPlugin.define(() => ({
          update(u) {
            if (u.docChanged && !u.transactions.some((t) => t.annotation(ySyncAnnotation))) binding.write(u.changes);
            if (valid && u.view.hasFocus && (u.focusChanged || u.selectionSet || u.docChanged)) {
              const { anchor, head } = u.state.selection.main;
              const local = awareness.getLocalState();
              if (local)
                awareness.setLocalState({
                  ...local,
                  titleHead: null,
                  cursor: { anchor: binding.toYPos(anchor), head: binding.toYPos(head) },
                });
            }
          },
        })),
        plugins.filter((p) => p !== ySync),
        ySyncFacet.of(binding),
        yRemoteSelectionsTheme,
        EditorView.decorations.of(() => (valid ? peers(binding, awareness) : Decoration.none)),
        keepScrollOnRemoteChanges(() => view),
      ],
    });
    function receive(event: Y.YTextEvent, tr: Y.Transaction) {
      const { markdown, ranges } = snapshot(event);
      const next = ranges.get(linkId);
      if (!next) {
        valid = false;
        setError(missing);
        return;
      }
      const before = binding.span;
      binding.span = next;
      if (tr.origin === binding) return;
      const changes = valid
        ? passageChanges(event.delta, before, next, markdown)
        : [{ from: 0, to: view.state.doc.length, insert: markdown.slice(next.from, next.to) }];
      if (!valid) {
        valid = true;
        setError("");
      }
      if (changes.length) view.dispatch({ changes, annotations: ySyncAnnotation.of(binding) });
    }
    function moved({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) {
      if ([...added, ...updated, ...removed].some((id) => id !== awareness.clientID)) view.dispatch({});
    }
    text.observe(receive);
    awareness.on("change", moved);
    return () => {
      text.unobserve(receive);
      awareness.off("change", moved);
      view.destroy();
      manager.destroy();
    };
  }, [text, awareness, linkId, label, session, ytext]);
  return (
    <div className="folio-passage">
      <div ref={host} />
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
