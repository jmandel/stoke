// A co-editor's change (and a Yjs undo, and an image upload finishing) arrives as a transaction
// from y-codemirror's sync plugin. CodeMirror keeps the visible text in place across a change above
// the viewport only when its next measure finds a line height it had estimated wrong; when the
// estimate was right (plain lines, often with the editor focused) the measure ends early and the
// text moves down under the reader. So each such transaction carries a scroll snapshot taken just
// before it (the top visible line and how far into it), mapped through its changes: the editor
// shows the same text at the same place afterwards. Text inserted inside the visible area still
// pushes what is below it down, as it should.
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ySyncAnnotation } from "y-codemirror.next";

export function keepScrollOnRemoteChanges(view: () => EditorView | null | undefined): Extension {
  return EditorState.transactionExtender.of((tr) => {
    if (!tr.docChanged || tr.annotation(ySyncAnnotation) === undefined) return null;
    const v = view();
    // The extender's effects apply after the changes: the snapshot is of the document before them.
    return v ? { effects: v.scrollSnapshot().map(tr.changes) ?? [] } : null;
  });
}
