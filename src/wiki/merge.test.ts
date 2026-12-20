import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { IDLE_MS, MAX_MS, MIN_GAP_MS, applyEdits, checkpointDue, keepsAnswers, keepsChanges, leaderOf, merge3, mergeAnswers, threeWay, mergeCopies, textDiff } from "./merge";
import { seedDoc } from "./coedit";
import { richFieldUrl, type StructuredData } from "./structured";
import { applyToText, fieldAnswers, mergeFields, seedStructuredDoc, snapshotFields } from "./structuredDoc";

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
  const baseSnap = snapshotFields(baseDoc)!;

  // Local browser edited summary line 1 and status while server crashed
  const localDoc = new Y.Doc();
  Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(baseDoc));
  (localDoc.getMap("fields").get("summary") as Y.Text).insert(6, " LOCAL");
  localDoc.getMap("fields").set("status", [{ valueString: "reviewed" }]);
  const localSnap = snapshotFields(localDoc)!;

  // Fresh server lineage already has peer's edit on line 2
  const serverDoc = new Y.Doc();
  Y.applyUpdate(serverDoc, seedDoc("Minutes", "", "lin-2", makeData("Line 1\nLine 2 PEER", "draft")));

  const changed = mergeFields(serverDoc, baseSnap, localSnap);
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
  const baseSnap = snapshotFields(baseDoc)!;

  const localDoc = new Y.Doc();
  Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(baseDoc));
  localDoc.getMap("fields").set("tags", [{ valueString: "alpha" }, { valueString: "local-tag" }]);
  const localSnap = snapshotFields(localDoc)!;

  const serverDoc = new Y.Doc();
  Y.applyUpdate(serverDoc, seedDoc("Minutes", "", "lin-2", makeTags(["alpha", "peer-tag"])));

  expect(mergeFields(serverDoc, baseSnap, localSnap)).toBe(true);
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
    return snapshotFields(d)!;
  };
  for (const [repeats, merged] of [[undefined, ["A", "B"]], [true, ["A", "B"]], [false, ["B"]]] as const) {
    const server = new Y.Doc();
    seedStructuredDoc(server, data(["A"]), {}, repeats === undefined ? {} : { tags: repeats });
    expect(mergeFields(server, snap([]), snap(["B"]))).toBe(true);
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

// Texts with nothing in common, as a page replaced whole on two sides.
function unrelated(size: number, mark: string): string {
  let out = "", seed = mark.charCodeAt(0);
  while (out.length < size) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out += mark + (seed % 99991).toString(36) + ((seed >> 9) % 12 ? " " : "\n");
  }
  return out + mark; // nothing in common at the end either
}

test("C5 H-2: merging large unrelated texts takes bounded time and loses neither side", () => {
  // These took 16 s at 23 KB, and grew with the square of the size. Now about 10 to 70 ms: the limit leaves room for a busy machine.
  for (const size of [23_000, 100_000]) {
    const [base, a, b] = ["X", "A", "B"].map((mark) => unrelated(size, mark));
    for (const merge of [merge3, mergeCopies]) {
      const start = performance.now();
      const merged = merge(base, a, b);
      expect(performance.now() - start).toBeLessThan(500);
      const words = (text: string) => text.match(/[XAB][a-z0-9]+/g)!;
      const kept = new Set(words(merged));
      expect([...words(a), ...words(b)].filter((w) => !kept.has(w))).toEqual([]);
      expect([...kept].filter((w) => w.startsWith("X"))).toEqual([]);
    }
  }
});

test("C5 H-2: edits spread over a long page still merge exactly, with large pastes on both sides", () => {
  const page = Array.from({ length: 330 }, (_, i) => `Paragraph ${i} has some ordinary words about topic ${i * 7} and people.\n\n`);
  const ours = [...page], theirs = [...page], want = [...page];
  for (let i = 0; i < page.length; i += 10) {
    want[i] = ours[i] = page[i].replace("ordinary", "OURS");
    want[i + 5] = theirs[i + 5] = page[i + 5].replace("people", "THEIRS 😀");
  }
  want[100] = ours[100] += "Pasted by us. ".repeat(100) + "\n\n";
  want[303] = theirs[303] = "Pasted by them. ".repeat(100) + "\n\n" + theirs[303];
  for (const merge of [merge3, mergeCopies]) expect(merge(page.join(""), ours.join(""), theirs.join(""))).toBe(want.join(""));
});

test("C5 H-2: a bounded diff always gives back both texts, whole characters only", () => {
  let seed = 3;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const text = (n: number) => Array.from({ length: n }, () => ["a", "b", " ", "\n", "😀", "😁"][rnd(6)]).join("");
  for (let round = 0; round < 200; round++) {
    const a = text(rnd(3000)), parts = Array.from(a);
    for (let n = rnd(round % 2 ? 8 : 600); n > 0; n--) parts.splice(rnd(parts.length + 1), rnd(3), text(rnd(5)));
    const b = parts.join("");
    const d = textDiff(a, b);
    expect(d.filter(([op]) => op !== 1).map(([, s]) => s).join("")).toBe(a);
    expect(d.filter(([op]) => op !== -1).map(([, s]) => s).join("")).toBe(b);
    expect(d.every(([, s]) => s.isWellFormed())).toBe(true);
  }
});

test("C5 M-02: concurrent emoji edits never leave half a character", () => {
  expect(mergeCopies("Plan", "Plan 😀", "Plan 😁")).toBe("Plan 😀😁");
  const ends = ["", " 😀", " 😁", " 👩‍💻", " 👩‍🔬", " e\u0301", " 𝒳", "😀😁"];
  for (const base of ["", "Plan", "Plan 😂", "😀 Plan 😁"]) for (const a of ends) for (const b of ends) for (const merge of [merge3, mergeCopies]) {
    for (const [x, y] of [[base + a, base + b], [a + base, b + base], [a, base + b]]) {
      const merged = merge(base, x, y);
      expect([base, x, y, merged, merged.isWellFormed()]).toEqual([base, x, y, merged, true]);
    }
  }
});

test("C5 H-02: a reorder that a snapshot lacks is not taken for one it has, and merging keeps it", () => {
  const v = (s: string) => [...s].map((valueString) => ({ valueString }));
  for (const [base, later, now, kept] of [
    ["AB", "BA", "AB", false],
    ["AB", "BA", "BA", true],
    ["AB", "BA", "BCA", true],   // the reorder, and a later addition
    ["AB", "BA", "ABC", false],  // an independent addition only
    ["AB", "BA", "B", true],     // the reorder, and a later removal
    ["AAB", "ABA", "AAB", false],
    ["AAB", "ABA", "ABA", true],
    ["AB", "ABC", "BAC", true],  // the room's own reorder; the save only added C
    ["AB", "AB", "BA", true],
  ] as const) expect([base, later, now, keepsAnswers(v(base), v(later), v(now))]).toEqual([base, later, now, kept]);
  expect(mergeAnswers(v("AB"), v("AB"), v("BA"), true)).toEqual(v("BA"));
  expect(mergeAnswers(v("AB"), v("ABC"), v("BA"), true)).toEqual(v("BAC"));
  expect(mergeAnswers(v("AB"), v("BA"), v("ABC"), true)).toEqual(v("BAC"));
});

test("C6 R-01: independent edits merge exactly on one long line, whatever its length", () => {
  const separator = " distinct middle passage ";
  for (const entries of [40, 100, 180, 240, 3000]) {
    const text = (marks: string) => [...marks].map((mark) => Array.from({ length: entries }, (_, i) => mark + i).join(" ")).join(separator);
    for (const merge of [merge3, mergeCopies]) {
      expect(merge(text("abc"), text("dbe"), text("afc"))).toBe(text("dfe"));
      expect(merge(text("abc"), text("afc"), text("dbe"))).toBe(text("dfe"));
    }
  }
});

test("C6 R-01: large texts of few characters still diff in bounded time", () => {
  let seed = 5;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  for (const letters of ["ab", "u \n", "a"]) {
    const [base, a, b] = [1, 2, 3].map((n) => Array.from({ length: 50_000 + n }, () => letters[rnd(letters.length)]).join(""));
    const start = performance.now();
    merge3(base, a, b);
    mergeCopies(base, a, b);
    expect(performance.now() - start).toBeLessThan(1500);
  }
});

test("C6 M-02: words added at the same place stay separate words", () => {
  for (const [base, a, b, want] of [
    ["Plan", "Plan alpha", "Plan beta", "Plan alpha beta"],
    ["", "hello", "world", "hello world"],
    ["Plan", "Plan red team", "Plan blue team", "Plan red blue team"],
    ["team", "red team", "blue team", "red blue team"],
    ["Plan", "Plan été", "Plan beta", "Plan été beta"],
    ["Plan", "Plan.", "Plan!", "Plan.!"],
    ["Plan", "Plan 😀", "Plan ok", "Plan 😀ok"],
    ["a b", "a", "a bc", "a bc"],
    ["Plan", "Plan caf", "Plan café", "Plan café"],
  ]) expect([base, a, b, mergeCopies(base, a, b)]).toEqual([base, a, b, want]);
});

test("C6 H-02: independent reorders are both kept", () => {
  const v = (s: string) => [...s].map((valueString) => ({ valueString }));
  for (const [base, first, second, want] of [
    ["ABCD", "ABDC", "BACD", "BADC"],
    ["ABCD", "BACD", "ABDC", "BADC"],
    ["ABCDEF", "FABCDE", "ABDCEF", "FABDCE"],    // a long move past the other side's
    ["ABCD", "BADC", "BACD", "BADC"],            // one side already has the other's reorder
    ["ABCD", "ABDCX", "BACDY", "BADCXY"],        // with additions
    ["ABCDE", "ABDC", "BACDE", "BADC"],          // with a removal
  ] as const) {
    const merged = mergeAnswers(v(base), v(first), v(second), true).map((x) => x.valueString).join("");
    expect([base, first, second, merged]).toEqual([base, first, second, want]);
  }
});

test("C6 M-1: merging 60,000 answers does not block", () => {
  const answers = Array.from({ length: 60_000 }, (_, i) => ({ valueString: "answer " + i }));
  const [x, y, ...rest] = answers;
  const start = performance.now();
  const merged = mergeAnswers(answers, [...answers, { valueString: "room" }], [y, x, ...rest, { valueString: "saved" }], true);
  expect(performance.now() - start).toBeLessThan(1000); // about 80 ms; was 15.9 s
  expect(merged).toEqual([y, x, ...rest, { valueString: "room" }, { valueString: "saved" }]);
});

test("C7-01 & C7-02: repetitive long single lines, contiguous runs, and Unicode/CJK/punctuation words merge cleanly", () => {
  for (const sep of [" distinct middle passage ", " middle "]) {
    for (const n of [240, 249, 499, 500, 999, 1000, 3000, 6000]) {
      const text = (marks: string) => [...marks].map((m) => Array.from({ length: n }, (_, i) => m + (i % 10)).join(" ")).join(sep);
      const want = text("dfe");
      for (const merge of [merge3, mergeCopies]) {
        expect(merge(text("abc"), text("dbe"), text("afc"))).toBe(want);
        expect(merge(text("abc"), text("afc"), text("dbe"))).toBe(want);
      }
    }
  }
  for (const tail of ["", "\n", " ", "."]) {
    for (const n of [217, 241, 529, 1000, 6000, 6001]) {
      const rep = (ch: string) => ch.repeat(n);
      const base = rep("a") + rep("b") + rep("c") + tail;
      const outer = rep("d") + rep("b") + rep("e") + tail;
      const mid = rep("a") + rep("f") + rep("c") + tail;
      const wantR = rep("d") + rep("f") + rep("e") + tail;
      for (const merge of [merge3, mergeCopies]) {
        expect(merge(base, outer, mid)).toBe(wantR);
        expect(merge(base, mid, outer)).toBe(wantR);
      }
    }
  }
  const longWord = "abcdefghij".repeat(10);
  expect(mergeCopies(longWord, "X" + longWord.slice(1), longWord.slice(0, -1) + "Y")).toBe("X" + longWord.slice(1, -1) + "Y");
  expect(mergeCopies(longWord, longWord.slice(0, -1) + "Y", "X" + longWord.slice(1))).toBe("X" + longWord.slice(1, -1) + "Y");
  for (const len of [48, 49, 50, 100]) {
    const w = "abcdefghij".repeat(10).slice(0, len);
    const wa = "X" + w.slice(1), wb = "Y" + w.slice(1);
    expect(mergeCopies(w, wa, wb)).toBe(`${wa} ${wb}`);
    expect(mergeCopies(w, wb, wa)).toBe(`${wb} ${wa}`);
  }
  expect(mergeCopies("red blue green", "black gold green", "red pink white")).toBe("black gold pink white");
  expect(mergeCopies("red blue green", "red pink white", "black gold green")).toBe("black pink gold white");
  expect(mergeCopies("Plan ", "Plan 1000", "Plan 1111")).toBe("Plan 1000 1111");
  expect(mergeCopies("A你好世界", "A您好世界", "A你好地球")).toBe("A您好地球");
  expect(mergeCopies("A你好世界", "A你好地球", "A您好世界")).toBe("A您好地球");
  const b64 = "a".repeat(64) + " ";
  expect(mergeCopies(b64, b64 + "common red", b64 + "common blue")).toBe(b64 + "common red blue");
  expect(mergeCopies(b64, b64 + "café", b64 + "côté")).toBe(b64 + "café côté");
  expect(mergeCopies("你好世界", "您好世界", "你好地球")).toBe("您好地球");
  expect(mergeCopies("你好世界", "你好地球", "您好世界")).toBe("您好地球");
  expect(mergeCopies("東京タワー", "大阪タワー", "東京スカイツリー")).toBe("大阪スカイツリー");
  expect(mergeCopies("red.blue", "green.blue", "red.gold")).toBe("green.gold");
  expect(mergeCopies("red.blue", "red.gold", "green.blue")).toBe("green.gold");
  expect(mergeCopies("red:blue", "green:blue", "red:gold")).toBe("green:gold");
  expect(mergeCopies("Plan ", "Plan café", "Plan côté")).toBe("Plan café côté");
  expect(mergeCopies("Plan ", "Plan été", "Plan école")).toBe("Plan été école");
  expect(mergeCopies("Plan ", "Plan e\u0301", "Plan beta")).toBe("Plan e\u0301 beta");
  expect(mergeCopies("你好世界 red blue", "你好世界 green blue", "你好世界 red gold")).toBe("你好世界 green gold");
  expect(mergeCopies("東京タワー red blue", "東京タワー green blue", "東京タワー red gold")).toBe("東京タワー green gold");
  expect(mergeCopies("สวัสดีครับ red blue", "สวัสดีครับ green blue", "สวัสดีครับ red gold")).toBe("สวัสดีครับ green gold");
  const zwj = mergeCopies("Plan ", "Plan 👩‍💻", "Plan 👩‍🔬");
  expect(zwj.isWellFormed()).toBe(true);
  expect(zwj).toContain("👩‍💻");
  expect(zwj).toContain("👩‍🔬");
});
