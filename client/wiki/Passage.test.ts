import { expect, test } from "bun:test";
import { ChangeSet, EditorState } from "@codemirror/state";
import * as Y from "yjs";
import { fieldRanges } from "../../src/wiki/structured";
import { PassageBinding, passageChanges } from "./Passage";

const page = (a: string, b: string) =>
  [
    "Overview",
    "<!-- stoke-document {} -->",
    '<!-- stoke-field {"linkId":"a"} -->',
    a,
    '<!-- stoke-field {"linkId":"b"} -->',
    b,
    "<!-- /stoke-document -->",
    "Footer",
  ].join("\n");

const span = (text: Y.Text, key = "b") => fieldRanges(text.toString()).get(key)!;
const doc = () => new Y.Doc().getText("markdown");

test("agent edits before and around a selection preserve unmodified text and cursor", () => {
  const text = doc();
  text.insert(0, page("a", "one two three"));
  const before = span(text);
  const start = EditorState.create({ doc: "one two three", selection: { anchor: 4, head: 7 } });
  let mapped: EditorState | undefined;
  text.observe((e) => {
    const changes = passageChanges(e.delta, before, span(text), text.toString());
    expect(changes).toEqual([
      { from: 0, to: 3, insert: "first" },
      { from: 8, to: 13, insert: "third" },
    ]);
    mapped = start.update({ changes }).state;
  });
  text.doc!.transact(() => {
    text.delete(before.from + 8, 5);
    text.insert(before.from + 8, "third");
    text.delete(before.from, 3);
    text.insert(before.from, "first");
    text.insert(span(text, "a").from, "# Heading\n\n- item\n");
  });
  expect(mapped!.doc.toString()).toBe("first two third");
  expect(mapped!.selection.main.anchor).toBe(6);
  expect(mapped!.selection.main.head).toBe(9);
});

test("simultaneous edits share one page and undo never changes another field or user's edit", () => {
  const text = doc(),
    remote = doc();
  text.insert(0, page("head", "tail"));
  Y.applyUpdate(remote.doc!, Y.encodeStateAsUpdate(text.doc!));
  const mine = new PassageBinding(text, span(text));
  const theirs = new PassageBinding(remote, span(remote));
  const undo = new Y.UndoManager(text, { trackedOrigins: new Set([mine]) });
  let current = EditorState.create({ doc: "tail" });
  const cursor = mine.toYPos(2);
  text.observe((e, tr) => {
    const before = mine.span;
    mine.span = span(text);
    if (tr.origin === mine) return;
    current = current.update({ changes: passageChanges(e.delta, before, mine.span, text.toString()) }).state;
  });
  const update = current.update({
    changes: [
      { from: 0, insert: "**" },
      { from: 4, insert: "**" },
    ],
  });
  current = update.state;
  mine.write(update.changes);
  theirs.write(ChangeSet.of([{ from: 1, insert: "🔥" }], 4));
  new PassageBinding(text, span(text, "a")).write(ChangeSet.of({ from: 4, insert: " line" }, 4));
  Y.applyUpdate(text.doc!, Y.encodeStateAsUpdate(remote.doc!));
  Y.applyUpdate(remote.doc!, Y.encodeStateAsUpdate(text.doc!));
  expect(text.toString()).toBe(page("head line", "**t🔥ail**"));
  expect(remote.toString()).toBe(text.toString());
  expect(current.doc.toString()).toBe("**t🔥ail**");
  expect(mine.fromYPos(cursor).pos).toBe(6);
  expect(Y.createAbsolutePositionFromRelativePosition(mine.toYPos(6), remote.doc!)?.index).toBe(
    span(remote).from + 6,
  );
  undo.undo();
  expect(current.doc.toString()).toBe("t🔥ail");
  expect(text.toString()).toBe(page("head line", "t🔥ail"));
  expect(undo.canUndo()).toBe(false);
  undo.redo();
  expect(text.toString()).toBe(remote.toString());
  undo.destroy();
});

test("empty fields, multiline Markdown and deleting an entire answer preserve delimiters", () => {
  const text = doc();
  text.insert(0, page("", ""));
  const binding = new PassageBinding(text, span(text));
  const rich = "\n## Title\n\n- [x] **Done**\n\n> Quote\n\n`<div/>`\n";
  let state = EditorState.create();
  text.observe((e) => {
    const next = span(text);
    state = state.update({ changes: passageChanges(e.delta, binding.span, next, text.toString()) }).state;
    binding.span = next;
  });
  binding.write(ChangeSet.of({ from: 0, insert: rich }, 0));
  expect(text.toString()).toBe(page("", rich));
  expect(state.doc.toString()).toBe(rich);
  binding.write(ChangeSet.of({ from: 0, to: rich.length }, rich.length));
  expect(text.toString()).toBe(page("", ""));
  expect(state.doc.length).toBe(0);
});
