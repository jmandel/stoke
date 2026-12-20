import { expect, test } from "bun:test";
import { recoveryCopies } from "./recovery";

const prefix = "stoke.unsaved.editor.Composition/minutes-draft";
const base = { title: "Minutes", text: "Agenda" };
const copy = (text: string, at: number) =>
  JSON.stringify({
    ...base,
    text,
    baseText: base.text,
    baseTitle: base.title,
    at,
  });

function local(entries: Record<string, string>) {
  return {
    get length() {
      return Object.keys(entries).length;
    },
    getItem(key: string) {
      return entries[key] ?? null;
    },
    removeItem(key: string) {
      delete entries[key];
    },
    key(i: number) {
      return Object.keys(entries)[i] ?? null;
    },
  } as Storage;
}

test("only closed copies for this editor and draft are offered, including legacy storage", () => {
  const store = local({
    [prefix]: copy("Legacy copy", 2),
    [prefix + ":first"]: copy("First", 1),
    [prefix + ":second"]: copy("Second", 3),
    [prefix + ":still-open"]: copy("Running", 4),
    [prefix + ":invalid"]: "{",
    [prefix + "-more"]: copy("Another page", 6),
    ["stoke.unsaved.other.Composition/minutes-draft:tab"]: copy("Another account", 7),
  });
  const entries = recoveryCopies(store, prefix, new Set([prefix + ":still-open"]), base);
  expect(entries.map((x) => x.text)).toEqual(["Second", "Legacy copy", "First"]);
  expect(store.length).toBe(7);
});

test("consecutive already-saved backups are cleared without losing the next copy", () => {
  const store = local({
    [prefix + ":a"]: copy("Agenda", 1),
    [prefix + ":b"]: copy("New agenda", 2),
    [prefix + ":c"]: copy("Early attendance", 3),
    [prefix + ":d"]: copy("New agenda", 4),
  });
  const entries = recoveryCopies(store, prefix, new Set([prefix + ":d"]), { ...base, text: "New agenda" });
  expect(entries.map((x) => x.text)).toEqual(["Early attendance"]);
  expect(store.length).toBe(2);
  expect(store.getItem(prefix + ":d")).toBeTruthy();
});

test("C5: structured-page offline copies with empty text are retained when fields differ and cleared when fields match", () => {
  const baseFields = { summary: { prose: true, value: "Initial" }, tags: { prose: false, value: [{ valueString: "a" }] } };
  const editedFields = { summary: { prose: true, value: "Offline edit" }, tags: { prose: false, value: [{ valueString: "a" }, { valueString: "b" }] } };
  const store = local({
    [prefix + ":edited"]: JSON.stringify({
      title: "Structured",
      text: "",
      baseTitle: "Structured",
      baseText: "",
      fields: editedFields,
      baseFields,
      at: 10,
    }),
    [prefix + ":unchanged"]: JSON.stringify({
      title: "Structured",
      text: "",
      baseTitle: "Structured",
      baseText: "",
      fields: baseFields,
      baseFields,
      at: 5,
    }),
  });
  const entries = recoveryCopies(store, prefix, new Set(), { title: "Structured", text: "", fields: baseFields });
  expect(entries).toHaveLength(1);
  expect(entries[0].key).toBe(prefix + ":edited");
  expect(entries[0].fields).toEqual(editedFields);
  // The unchanged copy is cleaned up while the edited structured copy survives
  expect(store.getItem(prefix + ":unchanged")).toBeNull();
  expect(store.getItem(prefix + ":edited")).toBeTruthy();
});

test("C2 M3: a malformed structured copy is skipped without hiding the sound ones", () => {
  const fields = (f: unknown) => JSON.stringify({ title: "T", text: "", baseTitle: "T", baseText: "", fields: f, baseFields: {}, at: 1 });
  const store = local({
    [prefix + ":null"]: fields({ notes: null }),
    [prefix + ":bare"]: fields({ notes: "text" }),
    [prefix + ":kind"]: fields({ notes: { value: "text" } }),
    [prefix + ":prose"]: fields({ notes: { prose: true, value: [] } }),
    [prefix + ":typed"]: fields({ notes: { prose: false, value: "x" } }),
    [prefix + ":answer"]: fields({ notes: { prose: false, value: [null] } }),
    [prefix + ":good"]: fields({ notes: { prose: true, value: "Kept" } }),
  });
  expect(recoveryCopies(store, prefix, new Set(), base).map((c) => c.key)).toEqual([prefix + ":good"]);
  expect(store.length).toBe(7);
});
