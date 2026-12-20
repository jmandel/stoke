import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { IDLE_MS, MAX_MS, MIN_GAP_MS, applyEdits, checkpointDue, keepsAnswers, keepsChanges, leaderOf, merge3, mergeAnswers, threeWay, mergeCopies } from "./merge";
import { applyToText, mergeStructuredFields, seedDoc, snapshotStructuredFields } from "./coedit";
import { richFieldUrl, type StructuredData } from "./structured";
import { fieldAnswers, seedStructuredDoc } from "./structuredDoc";

describe("threeWay", () => {
  test("theirs only: ours becomes theirs", () => {
    expect(merge3("a b c", "a b c", "a B c d")).toBe("a B c d");
  });
  test("changes in different paragraphs are both kept", () => {
    const base = "Intro\n\n## Roles\nClient\n\n## Scenarios\nRead\n";
    const ours = "Intro, edited by us\n\n## Roles\nClient\n\n## Scenarios\nRead\n";
    const theirs = "Intro\n\n## Roles\nClient\nServer\n\n## Scenarios\nRead and write\n";
    expect(merge3(base, ours, theirs)).toBe("Intro, edited by us\n\n## Roles\nClient\nServer\n\n## Scenarios\nRead and write\n");
  });
  test("both insert at the same place: ours first, nothing lost", () => {
    expect(merge3("ab", "aXb", "aYb")).toBe("aXYb");
  });
  test("theirs deletes a range ours typed into: ours' typing is kept", () => {
    expect(merge3("hello cruel world", "hello cruel new world", "hello world")).toBe("hello new world");
  });
  test("both delete the same text", () => {
    expect(merge3("one two three", "one three", "one three")).toBe("one three");
  });
  test("theirs replaces a word ours left alone, while ours appended", () => {
    expect(merge3("The quick fox.", "The quick fox. It ran.", "The slow fox.")).toBe("The slow fox. It ran.");
  });
  test("several of theirs' inserts where ours deleted between them keep their order", () => {
    expect(merge3("a123b", "ab", "aX123Yb")).toBe("aXYb");
  });
  test("no change from theirs: no edits", () => {
    expect(threeWay("x", "xy", "x")).toEqual([]);
  });
  test("random edits: theirs' inserted text always arrives and ours' insertions are kept", () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const words = "alpha beta gamma delta epsilon zeta eta theta iota kappa".split(" ");
    for (let round = 0; round < 300; round++) {
      const base = Array.from({ length: 12 }, () => words[rnd(words.length)]).join(" ");
      const ins = (s: string, tag: string) => { const p = rnd(s.length + 1); return s.slice(0, p) + tag + s.slice(p); };
      const ours = ins(base, "[O]"), theirs = ins(base, "[T]");
      const m = merge3(base, ours, theirs);
      expect(m.includes("[O]") && m.includes("[T]")).toBe(true);
      expect(m.length).toBe(base.length + 6);
    }
  });
  test.each([
    ["", "cat", "at", "catat"],          // theirs is a suffix of ours
    ["", "cat", "ca", "catca"],          // a prefix
    ["", "at", "cat", "atcat"],          // ours is a suffix of theirs
    ["", "ca", "cat", "cacat"],          // a prefix
    ["", "aa", "a", "aaa"],              // repeated characters
    ["x\n", "x\n- call Bob\n- done\n", "x\n- done\n", "x\n- call Bob\n- done\n- done\n"],
    ["", "cat", "cat", "cat"],           // identical: one change
  ])("independent inserts at one place are both kept: %j, %j, %j", (base, ours, theirs, merged) => {
    expect(merge3(base, ours, theirs)).toBe(merged);
  });
  test("random overlapping inserts at one place keep every character of both", () => {
    let seed = 11;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const word = () => Array.from({ length: 1 + rnd(4) }, () => "ab"[rnd(2)]).join("");
    for (let round = 0; round < 500; round++) {
      const o = word(), t = word();
      expect(merge3("<>", `<${o}>`, `<${t}>`)).toBe(o === t ? `<${o}>` : `<${o}${t}>`);
    }
  });
  test("applyEdits applies from the end", () => {
    expect(applyEdits("abcdef", [{ from: 4, to: 5, insert: "E" }, { from: 1, to: 1, insert: "-" }])).toBe("a-bcdEf");
  });
});

describe("leader and checkpoints", () => {
  test("the lowest session id leads, whoever computes it", () => {
    expect(leaderOf(["tab-c", "tab-a", "tab-b"])).toBe("tab-a");
    expect(leaderOf(["tab-b", "tab-c"])).toBe("tab-b"); // tab-a left: handover
    expect(leaderOf([])).toBeUndefined();
  });
  test("save on a pause, or every MAX_MS while typing, never while saving", () => {
    const t0 = 1_000_000;
    expect(checkpointDue({ dirty: false, saving: false, lastChange: t0, dirtySince: t0 }, t0 + 60_000)).toBe(false);
    expect(checkpointDue({ dirty: true, saving: false, lastChange: t0, dirtySince: t0 }, t0 + IDLE_MS - 1)).toBe(false);
    expect(checkpointDue({ dirty: true, saving: false, lastChange: t0, dirtySince: t0 }, t0 + IDLE_MS)).toBe(true);
    // Typing every 300 ms: no pause, so the save comes at MAX_MS.
    expect(checkpointDue({ dirty: true, saving: false, lastChange: t0 + MAX_MS - 300, dirtySince: t0 }, t0 + MAX_MS - 1)).toBe(false);
    expect(checkpointDue({ dirty: true, saving: false, lastChange: t0 + MAX_MS - 300, dirtySince: t0 }, t0 + MAX_MS)).toBe(true);
    expect(checkpointDue({ dirty: true, saving: true, lastChange: t0, dirtySince: t0 }, t0 + MAX_MS)).toBe(false);
  });
  test("not again within MIN_GAP_MS of the last save, pause or not", () => {
    const t0 = 1_000_000;
    const s = { dirty: true, saving: false, lastChange: t0, dirtySince: t0, lastSave: t0 - 1_000 };
    expect(checkpointDue(s, t0 + IDLE_MS)).toBe(false); // a pause, but saved 2.5 s ago
    expect(checkpointDue(s, t0 - 1_000 + MIN_GAP_MS)).toBe(true);
    expect(checkpointDue({ ...s, lastSave: 0 }, t0 + IDLE_MS)).toBe(true); // never saved
  });
});

describe("seeding and merging into Yjs", () => {
  test("two copies seeded from the same saved text converge without doubling it", () => {
    const a = new Y.Doc(), b = new Y.Doc();
    Y.applyUpdate(a, seedDoc("Title", "Hello world", "lin-1"));
    Y.applyUpdate(b, seedDoc("Title", "Hello world", "lin-1"));
    a.getText("markdown").insert(5, ",");
    b.getText("markdown").insert(11, "!");
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(a.getText("markdown").toString()).toBe("Hello, world!");
    expect(b.getText("markdown").toString()).toBe("Hello, world!");
    expect(a.getMap("meta").get("title")).toBe("Title");
  });
  test("an outside change merged by one editor reaches the others without losing their typing", () => {
    const a = new Y.Doc(), b = new Y.Doc();
    Y.applyUpdate(a, seedDoc("T", "line one\nline two\n", "lin-2"));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    b.getText("markdown").insert(8, " (b typing)");
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    // An agent saved "line one\nline 2\n" over the base; a (the leader) merges it.
    applyToText(a.getText("markdown"), threeWay("line one\nline two\n", a.getText("markdown").toString(), "line one\nline 2\nline three\n"));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(b.getText("markdown").toString()).toBe("line one (b typing)\nline 2\nline three\n");
    expect(a.getText("markdown").toString()).toBe(b.getText("markdown").toString());
  });
});

test("offline recovery keeps a shared paste once, including adjacent independent changes", () => {
  const base = "| Q1 | A |\n| Q2 |  | Scribe |\n\nClosing";
  const shared = "| Q1 updated | A |\n| Quarter 2 | Task A | Scribe |\n| Q3 | Task B |  |\n\nClosing";
  const restored = shared.replace("Scribe","Backup scribe");
  expect(merge3(base, shared + " report", restored)).toBe(restored + " report");
  expect(merge3("a b","a X b","a b X ")).toBe("a X b X ");
});

test("mergeStructuredFields preserves unsaved prose and scalar edits across server lineage reset", () => {
  const makeData = (summary: string, status: string): StructuredData => ({
    form: "wg-minutes",
    qr: {
      resourceType: "QuestionnaireResponse",
      id: "page-answers",
      status: "in-progress",
      questionnaire: "http://example.org/Questionnaire/wg-minutes",
      item: [
        {
          linkId: "summary",
          text: "Summary",
          extension: [{ url: richFieldUrl, valueBoolean: true }],
          answer: [{ valueString: summary }],
        },
        {
          linkId: "status",
          text: "Status",
          answer: [{ valueString: status }],
        },
      ],
    },
  });

  const baseDoc = new Y.Doc();
  Y.applyUpdate(baseDoc, seedDoc("Minutes", "", "lin-1", makeData("Line 1\nLine 2", "draft")));
  const baseSnap = snapshotStructuredFields(baseDoc)!;

  // Local browser edited summary line 1 and status while server crashed
  const localDoc = new Y.Doc();
  Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(baseDoc));
  (localDoc.getMap("fields").get("summary") as Y.Text).insert(6, " LOCAL");
  localDoc.getMap("fields").set("status", [{ valueString: "reviewed" }]);
  const localSnap = snapshotStructuredFields(localDoc)!;

  // Fresh server lineage already has peer's edit on line 2
  const serverDoc = new Y.Doc();
  Y.applyUpdate(serverDoc, seedDoc("Minutes", "", "lin-2", makeData("Line 1\nLine 2 PEER", "draft")));
  const serverSnap = snapshotStructuredFields(serverDoc)!;

  const changed = mergeStructuredFields(serverDoc, baseSnap, serverSnap, localSnap);
  expect(changed).toBe(true);
  expect((serverDoc.getMap("fields").get("summary") as Y.Text).toString()).toBe("Line 1 LOCAL\nLine 2 PEER");
  expect(fieldAnswers(serverDoc, "status")).toEqual([{ valueString: "reviewed" }]);
});

test("H9: mergeStructuredFields preserves concurrent additions to a repeating typed field", () => {
  const makeTags = (tags: string[]) => ({
    form: "wg-minutes",
    qr: {
      resourceType: "QuestionnaireResponse" as const,
      id: "page-answers",
      status: "in-progress" as const,
      questionnaire: "http://example.org/Questionnaire/wg-minutes",
      item: [
        {
          linkId: "tags",
          text: "Tags",
          answer: tags.map((valueString) => ({ valueString })),
        },
      ],
    },
  });
  const baseDoc = new Y.Doc();
  Y.applyUpdate(baseDoc, seedDoc("Minutes", "", "lin-1", makeTags(["alpha"])));
  const baseSnap = snapshotStructuredFields(baseDoc)!;

  const localDoc = new Y.Doc();
  Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(baseDoc));
  localDoc.getMap("fields").set("tags", [{ valueString: "alpha" }, { valueString: "local-tag" }]);
  const localSnap = snapshotStructuredFields(localDoc)!;

  const serverDoc = new Y.Doc();
  Y.applyUpdate(serverDoc, seedDoc("Minutes", "", "lin-2", makeTags(["alpha", "peer-tag"])));
  const serverSnap = snapshotStructuredFields(serverDoc)!;

  expect(mergeStructuredFields(serverDoc, baseSnap, serverSnap, localSnap)).toBe(true);
  expect(fieldAnswers(serverDoc, "tags")).toEqual([
    { valueString: "alpha" },
    { valueString: "peer-tag" },
    { valueString: "local-tag" },
  ]);
});

describe("mergeAnswers", () => {
  const v = (...xs: string[]) => xs.map((valueString) => ({ valueString }));
  test.each([
    ["first additions to an empty field", [], ["A"], ["B"], ["A", "B"]],
    ["the same first addition", [], ["A"], ["A"], ["A"]],
    ["additions to an existing answer", ["x"], ["x", "A"], ["x", "B"], ["x", "A", "B"]],
    ["a removal and an addition", ["x", "y"], ["y"], ["x", "y", "B"], ["y", "B"]],
    ["both remove the same answer", ["x", "y"], ["y"], ["y"], ["y"]],
    ["duplicates one side added", ["x"], ["x", "x"], ["x", "B"], ["x", "x", "B"]],
    ["only the first changed", ["x"], [], ["x"], []],
    ["only the second changed", ["x"], ["x"], ["B"], ["B"]],
  ])("repeating: %s", (_name, base, first, second, merged) => {
    expect(mergeAnswers(v(...base), v(...first), v(...second), true)).toEqual(v(...merged));
  });
  test("a scalar field never ends up with two answers", () => {
    expect(mergeAnswers([], v("A"), v("B"), false)).toEqual(v("B"));
    expect(mergeAnswers(v("x"), v("A"), v("B"), false)).toEqual(v("B"));
    expect(mergeAnswers(v("x"), v("A"), v("x"), false)).toEqual(v("A"));
    expect(mergeAnswers([], [{ valueBoolean: true }], [{ valueBoolean: false }])).toEqual([{ valueBoolean: false }]);
  });
});

test("C2 H4: concurrent first additions to an empty field are both kept, unless the form says it is scalar", () => {
  const data = (tags: string[]): StructuredData => ({
    form: "f",
    qr: { resourceType: "QuestionnaireResponse", questionnaire: "http://example.org/f", item: [{ linkId: "tags", text: "Tags", answer: tags.map((valueString) => ({ valueString })) }] },
  });
  const snap = (tags: string[]) => {
    const d = new Y.Doc();
    Y.applyUpdate(d, seedDoc("T", "", "lin-1", data(tags)));
    return snapshotStructuredFields(d)!;
  };
  for (const [repeats, merged] of [[undefined, ["A", "B"]], [true, ["A", "B"]], [false, ["B"]]] as const) {
    const server = new Y.Doc();
    seedStructuredDoc(server, data(["A"]), {}, repeats === undefined ? {} : { tags: repeats });
    expect(mergeStructuredFields(server, snap([]), snapshotStructuredFields(server)!, snap(["B"]))).toBe(true);
    expect(fieldAnswers(server, "tags")).toEqual(merged.map((valueString) => ({ valueString })));
  }
});

test("C3 H3: a snapshot keeps another save's changes only if none was undone or is missing", () => {
  expect(keepsChanges("a", "a hello", "a hello there")).toBe(true);
  expect(keepsChanges("a", "a hello", "a")).toBe(false);
  expect(keepsChanges("a", "a hello", "a help")).toBe(false);
  expect(keepsChanges("a b c", "a c", "a b c")).toBe(false);
  expect(keepsChanges("a b c", "a c", "a c d")).toBe(true);
  expect(keepsChanges("- [ ] x", "- [x] x", "- [ ] x y")).toBe(false);
  expect(keepsChanges("a", "a", "anything")).toBe(true);
  const v = (...xs: string[]) => xs.map((valueString) => ({ valueString }));
  expect(keepsAnswers(v("a"), v("a", "b"), v("b", "c"))).toBe(true);
  expect(keepsAnswers(v("a"), v("a", "b"), v("a"))).toBe(false);
  expect(keepsAnswers(v("a", "b"), v("a"), v("a", "b"))).toBe(false);
});

test("C4 H3: two copies of one document merge from what they share, so shared typing isn't repeated", () => {
  for (const [base, a, b, want] of [
    ["Intro", "Intro typed", "Intro typed more", "Intro typed more"],
    ["Intro", "Intro typed", "Intro", "Intro typed"],
    ["", "typed", "typed more", "typed more"],
    ["Intro\n\nold", "Intro typed\n\nold", "Intro typed more", "Intro typed more"],
    ["First part.\n\nSecond part", "Title\n\nFirst part.\n\nSecond part typed", "Second part typed more", "Title\n\nSecond part typed more"],
    ["one two three", "one three", "one two three four", "one three four"],
    ["- [ ] a\n- [ ] b", "- [ ] a!\n- [ ] b", "- [x] a\n- [ ] b", "- [x] a!\n- [ ] b"],
  ]) {
    expect([base, a, b, mergeCopies(base, a, b)]).toEqual([base, a, b, want]);
    expect([base, b, a, mergeCopies(base, b, a)]).toEqual([base, b, a, want]);
  }
});
