import { describe, expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ySyncAnnotation } from "y-codemirror.next";
import { keepScrollOnRemoteChanges } from "./keepScroll";

// The editor's top visible line starts at `top`; a stand-in view returns a snapshot of it
// (EditorView.scrollSnapshot is a scroll-into-view effect at that position).
const doc = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
const setup = () => {
  const state = EditorState.create({ doc, extensions: keepScrollOnRemoteChanges(() => view as any) });
  const top = state.doc.line(21).from;
  const view = { scrollSnapshot: () => EditorView.scrollIntoView(top, { y: "start", yMargin: -5 }) };
  return { state, top };
};
const remote = { annotations: ySyncAnnotation.of({} as any) };
const anchored = (tr: { effects: readonly { value: any }[] }) => tr.effects.map((e) => e.value?.range?.head).filter((h) => h !== undefined);

describe("a co-editor's change keeps the editor's visible text in place", () => {
  test("an insert above the top line: the snapshot follows the top line's text", () => {
    const { state, top } = setup();
    const insert = "co-editor\n".repeat(30);
    const tr = state.update({ changes: { from: 0, insert }, ...remote });
    expect(anchored(tr)).toEqual([top + insert.length]);
    expect(tr.state.doc.lineAt(anchored(tr)[0]).text).toBe("line 20");
  });
  test("a deletion above, an insert below: still the same line", () => {
    const { state, top } = setup();
    const cut = state.doc.line(3).from, cutTo = state.doc.line(8).from;
    const tr = state.update({ changes: [{ from: cut, to: cutTo }, { from: state.doc.line(40).from, insert: "x\ny\n" }], ...remote });
    expect(anchored(tr)).toEqual([top - (cutTo - cut)]);
    expect(tr.state.doc.lineAt(anchored(tr)[0]).text).toBe("line 20");
  });
  test("this editor's own typing and remote cursor updates carry no snapshot", () => {
    const { state } = setup();
    expect(anchored(state.update({ changes: { from: 0, insert: "typed" }, userEvent: "input.type" }))).toEqual([]);
    expect(anchored(state.update({ ...remote }))).toEqual([]);
  });
});
