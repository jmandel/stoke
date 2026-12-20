import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import type { StructuredData } from "./structured";
import { fieldAnswers, readStructuredDoc, rowKeys, seedStructuredDoc, setAnswers } from "./structuredDoc";

const v = (...xs: string[]) => xs.map((valueString) => ({ valueString }));
const data = (answer: any[], schema?: any): StructuredData => ({
  form: "f",
  ...(schema ? { schema } : {}),
  qr: { resourceType: "QuestionnaireResponse", questionnaire: "http://example.org/f", item: [{ linkId: "tags", text: "Tags", answer }] },
});

/** Two people's live copies of one room. */
function pair(answer: any[], repeats?: boolean) {
  const a = new Y.Doc(), b = new Y.Doc();
  seedStructuredDoc(a, data(answer), {}, repeats === undefined ? {} : { tags: repeats });
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const sync = () => {
    const fromA = Y.encodeStateAsUpdate(a), fromB = Y.encodeStateAsUpdate(b);
    Y.applyUpdate(a, fromB);
    Y.applyUpdate(b, fromA);
    expect(fieldAnswers(a, "tags")).toEqual(fieldAnswers(b, "tags"));
    expect(readStructuredDoc(a)).toEqual(readStructuredDoc(b));
    return fieldAnswers(a, "tags");
  };
  return { a, b, sync };
}
const texts = (xs: any[]) => xs.map((x) => x.valueString).sort();

describe("C3 H1: simultaneous edits of a repeating field", () => {
  test.each([true, undefined])("both additions survive (repeats: %p)", (repeats) => {
    for (const start of [[], ["x"], ["x", "y"]]) {
      const { a, b, sync } = pair(v(...start), repeats);
      setAnswers(a, "tags", v(...start, "A"));
      setAnswers(b, "tags", v(...start, "B"));
      const merged = sync();
      expect(merged.slice(0, start.length)).toEqual(v(...start));
      expect(texts(merged)).toEqual([...start, "A", "B"].sort());
    }
  });

  test("a removal, a change and an addition all apply", () => {
    const { a, b, sync } = pair(v("x", "y", "z"), true);
    setAnswers(a, "tags", v("y", "z", "A"));
    setAnswers(b, "tags", v("x", "y", "Z"));
    const merged = sync();
    expect(texts(merged)).toEqual(["A", "Z", "y"]);
  });

  test("removing the same answer twice removes one; duplicates of it stay", () => {
    const { a, b, sync } = pair(v("x", "x", "y"), true);
    setAnswers(a, "tags", v("x", "y"));
    setAnswers(b, "tags", v("x", "y"));
    expect(sync()).toEqual(v("x", "y"));
  });

  test("a field with one answer keeps one, also when the form is unknown and it is yes/no", () => {
    const one = pair(v("x"), false);
    setAnswers(one.a, "tags", v("A"));
    setAnswers(one.b, "tags", v("B"));
    expect(one.sync()).toHaveLength(1);
    const yes = pair([]);
    setAnswers(yes.a, "tags", [{ valueBoolean: true }]);
    setAnswers(yes.b, "tags", [{ valueBoolean: false }]);
    expect(yes.sync()).toHaveLength(1);
  });

  test("the page's own copy of the form says which fields repeat", () => {
    const d = new Y.Doc();
    seedStructuredDoc(d, data(v("x"), { resourceType: "Questionnaire", item: [{ linkId: "tags", type: "string" }] }));
    expect(d.getMap("fields").get("tags")).toEqual(v("x"));
    seedStructuredDoc(d, data(v("x"), { resourceType: "Questionnaire", item: [{ linkId: "tags", type: "string", repeats: true }] }));
    expect(d.getMap("fields").get("tags")).toBeInstanceOf(Y.Array);
  });

  test("every small change arrives exactly, whatever was inserted, removed or moved", () => {
    const lists = ["", "a", "b", "ab", "ba", "aab", "abc", "cab", "acbd", "dbca", "aabbc"];
    for (const from of lists) for (const to of lists) {
      const { a, sync } = pair(v(...from), true);
      setAnswers(a, "tags", v(...to));
      expect(sync()).toEqual(v(...to));
    }
  });

  test("an input keeps its key when others add or remove answers around it", () => {
    let n = 0;
    const fresh = () => ++n;
    const first = rowKeys([], ["a", "b"], fresh);
    const second = rowKeys(first, ["new", "a", "b", "c"], fresh);
    expect(second.map((r) => r.key)).toEqual([3, 1, 2, 4]);
    expect(rowKeys(second, ["b"], fresh).map((r) => r.key)).toEqual([2]);
  });
});
