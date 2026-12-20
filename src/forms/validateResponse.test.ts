import { expect, test } from "bun:test";
import {
  answerMoves, applyCalculated, buildItems, calculate, emptyState, isEnabled, optionsOf, populateState, prefillState, sameAnswer, stateFromResponse,
  validateState, type Answer, type QItem, type QRItem, type Questionnaire, type QuestionnaireResponse,
} from "./model";
import { SDC, type ExprKind } from "./sdc";
import { checkForm } from "./tree";
import { compileExpression } from "./compiler";
import { answersFit, responseProblems, validateResponse } from "./validateResponse";

const form = (...item: QItem[]): Questionnaire => ({ resourceType: "Questionnaire", status: "active", title: "Test", item });
const response = (...item: QRItem[]): QuestionnaireResponse => ({ resourceType: "QuestionnaireResponse", status: "completed", item });
const expr = (kind: ExprKind, expression: string) => [{ url: SDC[kind], valueExpression: { expression } }];
const calc = (linkId: string, formula: string): QItem => ({ linkId, type: "integer", extension: expr("calculatedExpression", formula) });
const value = (id: string) => `item.where(linkId='${id}').answer.value`;

test("C4 checks the submitted hierarchy, cardinality, types and visibility before rebuilding", () => {
  const q = form({ linkId: "date", type: "date", text: "Date", required: true },
    { linkId: "group", type: "group", item: [{ linkId: "nested", type: "string" }] },
    { linkId: "hidden", type: "string", extension: expr("enableWhenExpression", "false") },
    calc("total", "2 + 3"));
  const date = { linkId: "date", text: "forged", answer: [{ valueDate: "2025-03-09" }] };
  const validate = (...items: QRItem[]) => validateResponse(q, response(...items), {});
  expect(() => validate()).toThrow(/required/);
  expect(validateResponse(q, response(), {}, true)).toEqual([{ linkId: "total", answer: [{ valueInteger: 5 }] }]);
  for (const id of ["unknown", "nested", "hidden"]) {
    expect(() => validate(date, { linkId: id, answer: [{ valueString: "x" }] })).toThrow(id);
  }
  expect(() => validate(date, date)).toThrow(/Duplicate/);
  expect(() => validate({ ...date, answer: [...date.answer, ...date.answer] })).toThrow(/count/);
  for (const a of [{ valueString: "2025-03-09" }, { valueDate: 1 }, { valueDate: "2025-02-30" }, { ...date.answer[0], valueString: "x" }]) {
    expect(() => validate({ ...date, answer: [a] })).toThrow(/answer/);
  }
  const wrongCalculation = form({ linkId: "x", type: "string" }, calc("number", "item.first().answer"));
  expect(() => validateResponse(wrongCalculation, response({ linkId: "x", answer: [{ valueString: "bad" }] }), {})).toThrow();
  expect(validate(date, { linkId: "total", answer: [{ valueInteger: 99 }] })).toEqual([
    { ...date, text: "Date" }, { linkId: "total", answer: [{ valueInteger: 5 }] },
  ]);
});

test("C4 checks nested placement, group cardinality and hidden ancestors", () => {
  const child: QItem = { linkId: "child", type: "boolean" };
  const group: QItem = { linkId: "section", type: "group", item: [child] };
  const row = { linkId: "section", item: [{ linkId: "child", answer: [{ valueBoolean: false }] }] };
  const repeated = response(row, row);
  expect(() => validateResponse(form(group), repeated, {})).toThrow(/Duplicate/);
  expect(validateResponse(form({ ...group, repeats: true }), repeated, {})).toEqual(repeated.item);
  const hidden = { ...group, extension: expr("enableWhenExpression", "false") };
  expect(() => validateResponse(form(hidden), response(row), {})).toThrow(/hidden/);
  expect(() => validateResponse(form(group), response(...row.item), {})).toThrow(/child/);
  const malformed = { linkId: "section", item: [{ linkId: "child", answer: [{ valueBoolean: "false" }] }] };
  expect(() => validateResponse(form(group), response(malformed), {}, true)).toThrow(/child/);
});

test("C4 coded choices use the canonical display and reject unknown codes", () => {
  const valueCoding = { system: "urn:test", code: "one", display: "One" };
  const q = form({ linkId: "c", type: "choice", answerOption: [{ valueCoding }] });
  const submit = (code: string) => validateResponse(q, response({
    linkId: "c", answer: [{ valueCoding: { code, display: "forged" } }],
  }), {});
  expect(submit("one")).toEqual([{ linkId: "c", answer: [{ valueCoding }] }]);
  expect(() => submit("unknown")).toThrow(/choices/);
});

const nested = form({ linkId: "parent", type: "string", repeats: true, item: [{ linkId: "note", type: "integer", required: true }] });
test("C8 refuses to discard a child without a parent", () => {
  const state = emptyState();
  state.answers["parent#0/note"] = [{ valueInteger: 1 }];
  expect(() => buildItems(nested, state)).toThrow(/parent/);
  state.answers.parent = [{ valueString: "first" }];
  state.answers["parent#1/note"] = [{ valueInteger: 2 }];
  expect(() => buildItems(nested, state)).toThrow(/parent/);
});
test("C9 children round-trip and required validation runs for each repeated answer", () => {
  const qr = response({ linkId: "parent", answer: ["x", "y"].map((valueString, i) =>
    ({ valueString, item: [{ linkId: "note", answer: [{ valueInteger: i + 1 }] }] })) });
  const state = stateFromResponse(nested, qr);
  expect(state.answers["parent#1/note"]).toEqual([{ valueInteger: 2 }]);
  expect(validateResponse(nested, qr, {})).toEqual(qr.item);
  delete state.answers["parent#1/note"];
  expect(validateState(nested, state)[0].key).toBe("parent#1/note");
});
test("C10 calculates through long chains and detects oscillation", () => {
  const q = form({ linkId: "a", type: "integer" }, calc("d", value("c")+" + 1"), calc("c", value("b")+" + 1"), calc("b", value("a")+" + 1"));
  expect(applyCalculated(q, prefillState(q, { a: 7, d: 0 })).answers.d).toEqual([{ valueInteger: 10 }]);
  expect(() => calculate(form(calc("x", `iif(${value("x")}.exists(), {}, 1)`)), emptyState())).toThrow(/cycle/);
});
test("C11 initial and calculated expressions use each row with access to the full resource", () => {
  const q = form({ linkId: "fee", type: "integer" }, { linkId: "lines", type: "group", repeats: true,
    extension: [{ url: SDC.variable, valueExpression: { name: "units", expression: value("qty") } }], item: [
    { linkId: "qty", type: "integer" },
    { linkId: "price", type: "integer", extension: expr("initialExpression", "%context."+value("qty")+" + 2") },
    calc("total", "%units * "+value("price")+" + %resource."+value("fee")),
  ] });
  const state = populateState(q, {}, prefillState(q, { fee: 1, lines: [{qty: 2}, {qty: 4}] }));
  expect(state.answers["lines#0/total"]).toEqual([{ valueInteger: 9 }]);
  expect(state.answers["lines#1/price"]).toEqual([{ valueInteger: 6 }]);
  expect(state.answers["lines#1/total"]).toEqual([{ valueInteger: 25 }]);
  const items = buildItems(q, state);
  expect(validateResponse(q, response(...items), {})).toEqual(items);
});
test("H8 fails closed on broken visibility, choices, calculations and empty dynamic options", () => {
  for (const kind of ["enableWhenExpression", "answerExpression"] as const) {
    const q = form({ linkId: "x", type: "choice", extension: expr(kind, "%missing.exists()") });
    expect(validateState(q, emptyState())[0].message).toMatch(/FHIRPath/);
    expect(() => validateResponse(q, response(), {})).toThrow(/FHIRPath/);
  }
  expect(() => validateResponse(form(calc("x", "%missing.id")), response(), {})).toThrow(/FHIRPath/);
  const q = form({ linkId: "x", type: "choice", extension: expr("answerExpression", "%user.id") });
  const qr = response({ linkId: "x", answer: [{ valueString: "me" }] });
  expect(() => validateResponse(q, qr, { user: [] })).toThrow(/choices/);
  expect(validateResponse(q, qr, { user: { id: "me" } })).toEqual(qr.item);
});
test("H9 switching off a field removes it from calculations while retaining raw state", () => {
  const q = form({ linkId: "need", type: "boolean" }, { linkId: "cost", type: "integer",
    enableWhen: [{ question: "need", operator: "=", answerBoolean: true }] }, calc("total", value("cost")));
  const state = applyCalculated(q, prefillState(q, { need: true, cost: 500 }));
  expect(state.answers.total).toEqual(state.answers.cost);
  state.answers.need = [{ valueBoolean: false }];
  const next = applyCalculated(q, state);
  expect(next.answers.cost).toEqual([{ valueInteger: 500 }]);
  expect(next.answers.total).toBeUndefined();
});
test("H12 builder accepts dynamic options and still rejects missing options", () => {
  const item: QItem = { linkId: "x", text: "X", type: "choice" };
  expect(checkForm(form(item))).toHaveLength(1);
  expect(checkForm(form({ ...item, extension: expr("answerExpression", "%user.id") }))).toEqual([]);
});

const ofLines = "%resource.item.where(linkId='line').item.where(linkId='qty').answer.value";
const lines = (count: number) => Array.from({ length: count }, (_, i): QRItem =>
  ({ linkId: "line", item: [{ linkId: "qty", answer: [{ valueInteger: i % 7 }] }] }));
const perLine = (formula: string, extension?: any[]) => ({
  ...form({ linkId: "line", type: "group", repeats: true, item: [{ linkId: "qty", type: "integer" }, calc("result", formula)] }),
  ...(extension ? { extension } : {}),
});
function timed<T>(run: () => T) {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}
// These took 18 seconds and more. The bound leaves room for a slow, busy machine.
const prompt = 1500;

test("a calculation repeated on every row of a 100 KB response runs once, with the right answers", () => {
  const items = lines(1300);
  const total = items.reduce((sum, i) => sum + i.item![0].answer![0].valueInteger!, 0);
  expect(JSON.stringify(items).length).toBeGreaterThan(90_000);
  const { value, ms } = timed(() => validateResponse(perLine(ofLines + ".sum()"), response(...items), {})!);
  expect(ms).toBeLessThan(prompt);
  expect(value).toHaveLength(1300);
  expect(value.every(i => i.item![1].answer![0].valueInteger === total)).toBeTrue();
});

test("expressions that read their own row are never shared between rows", () => {
  const own = "item.where(linkId='qty').answer.value";
  const results = (q: Questionnaire, count: number) =>
    validateResponse(q, response(...lines(count)), {})!.map(i => i.item![1].answer![0].valueInteger);
  const { value, ms } = timed(() => results(perLine(own + " * 2"), 1300));
  expect(ms).toBeLessThan(prompt);
  expect(value).toEqual(Array.from({ length: 1300 }, (_, i) => (i % 7) * 2));
  const count = [{ url: SDC.variable, valueExpression: { name: "count", expression: ofLines + ".count()" } }];
  expect(results(perLine("%count + " + own, count), 50)).toEqual(Array.from({ length: 50 }, (_, i) => 50 + (i % 7)));
  expect(results(perLine(`${ofLines}.sum() - ${own}`), 20)).toEqual(
    Array.from({ length: 20 }, (_, i) => 57 - (i % 7)));
});

test("calculations that are quadratic or never settle are refused promptly", () => {
  for (const formula of [
    `${ofLines}.sum() - item.where(linkId='qty').answer.value`,
    "%resource.item.where(%resource.item.count() > 1).count()",
    `iif(${ofLines}.count() > 0 and item.where(linkId='result').exists(), {}, 1)`,
  ]) {
    const { ms } = timed(() => expect(() => validateResponse(perLine(formula), response(...lines(1300)), {})).toThrow(/costly|converge/));
    expect(ms).toBeLessThan(prompt);
  }
  // A small oscillating form is affordable but still has no answer.
  const swap = form(calc("a", "iif(%resource.item.where(linkId='a').exists(), {}, 1)"));
  expect(() => validateResponse(swap, response(), {})).toThrow("converge");
});

test("branching visibility conditions are evaluated once per question", () => {
  const q = form(...Array.from({ length: 400 }, (_, i): QItem => ({
    linkId: "q" + i, type: "string",
    ...(i ? { enableBehavior: "any", enableWhen: [1, 2].map(k => ({ question: "q" + (i - 1), operator: "=", answerString: "v" + k })) } : {}),
  }) as QItem));
  const all = response(...Array.from({ length: 400 }, (_, i): QRItem => ({ linkId: "q" + i, answer: [{ valueString: "v2" }] })));
  const { value, ms } = timed(() => validateResponse(q, all, {}));
  expect(value).toHaveLength(400);
  expect(ms).toBeLessThan(prompt);
  const broken = response(...all.item!.map((i, n) => (n === 0 ? { ...i, answer: [{ valueString: "no" }] } : i)));
  expect(() => validateResponse(q, broken, {})).toThrow("hidden");
});

test("responseProblems reports every rule validateResponse enforces, with the question at fault", () => {
  const q = form({ linkId: "one", type: "string", text: "One", required: true }, { linkId: "two", type: "string", text: "Two", required: true });
  const answered = { linkId: "one", answer: [{ valueString: "x" }] };
  expect(responseProblems(q, response(), {}).map(p => p.linkId)).toEqual(["one", "two"]);
  expect(responseProblems(q, response(), {}, true)).toEqual([]);
  for (const bad of [[{ linkId: "unknown" }], [answered, answered], [{ linkId: "one", answer: [{ valueInteger: 1 }] }]] as QRItem[][]) {
    const [problem] = responseProblems(q, response(...bad), {});
    expect(problem.linkId).toBe(bad[0].linkId);
    expect(() => validateResponse(q, response(...bad), {})).toThrow(problem.message);
  }
});

test("expressions are charged for the loops and literals they run, not only for the response", () => {
  const ten = "(1|2|3|4|5|6|7|8|9|10)";
  const nest = (depth: number, inner: string): string => (depth ? `${ten}.select(${nest(depth - 1, inner)})` : inner);
  for (const formula of [
    "(1).repeat($this+1).count()",
    "(1).`repeat`($this+1).count()",
    "(1|2).select((1).repeat($this+1)).count()",
    nest(6, "1") + ".count()",
    nest(6, "1 + 1") + ".sum()",
    nest(3, "$this") + ".aggregate($total.combine($total.last() + 1), 1).distinct().count()",
    ten + ".aggregate($total & $total & $total & $total & $total & $total & $total & $total, 'abcdefgh').length()",
    nest(2, "1") + ".aggregate($total * $total, 99999999999L).toString().length()",
    nest(5, "%questionnaire"),
    `(${nest(3, "$this")} | ${nest(5, "$this")}).count()`,
  ]) {
    const { ms } = timed(() => expect(() => validateResponse(form(calc("x", formula)), response(), {})).toThrow(/costly/));
    expect(ms).toBeLessThan(prompt);
  }
  // Ordinary loops over a form's own answers are unaffected.
  const q = form({ linkId: "g", type: "group", item: [{ linkId: "n", type: "integer" }] },
    calc("found", "%resource.repeat(item).where(linkId='n').answer.value"), calc("sum", "(1|2|3).select($this * 2).sum()"));
  const answered = response({ linkId: "g", item: [{ linkId: "n", answer: [{ valueInteger: 4 }] }] });
  expect(validateResponse(q, answered, {})!.slice(1)).toEqual([
    { linkId: "found", answer: [{ valueInteger: 4 }] }, { linkId: "sum", answer: [{ valueInteger: 12 }] },
  ]);
});

test("a failed calculation is reported by the form instead of thrown while opening or editing it", () => {
  const cyclic = `iif(${value("go")} = 1 and ${value("x")}.empty(), 1, {})`;
  const q = form({ linkId: "go", type: "integer" }, { ...calc("x", cyclic), text: "Total" }, calc("double", value("go") + " * 2"));
  const opened = populateState(q, {});
  expect(opened.calculationError).toBeUndefined();
  const edited = applyCalculated(q, { ...opened, answers: { go: [{ valueInteger: 1 }] } });
  // The edit stays, nothing is half calculated, and the form cannot be submitted.
  expect(edited.answers).toEqual({ go: [{ valueInteger: 1 }] });
  expect(validateState(q, edited)).toEqual([{ key: "x", linkId: "x", label: "Total", message: expect.stringMatching(/cycle/) }]);
  expect(validateState(q, edited, undefined, { partial: true })).toHaveLength(1);
  // A later edit that settles clears the error.
  const fixed = applyCalculated(q, { ...edited, answers: { go: [{ valueInteger: 2 }] } });
  expect(fixed.calculationError).toBeUndefined();
  expect(fixed.answers.double).toEqual([{ valueInteger: 4 }]);
  expect(validateState(q, fixed)).toEqual([]);

  for (const formula of ["(1).repeat($this+1).count()", "%missing.id", "1 + * 2"]) {
    const broken = form(calc("x", formula));
    expect(populateState(broken, {}).calculationError!.linkId).toBe("x");
    expect(() => validateResponse(broken, response(), {})).toThrow();
    const initial = form({ linkId: "x", type: "integer", extension: expr("initialExpression", formula) });
    expect(populateState(initial, {})).toEqual(emptyState());
    const item: QItem = { linkId: "c", type: "choice", extension: [...expr("enableWhenExpression", formula), ...expr("answerExpression", formula)] };
    const conditional = form(item);
    expect(isEnabled(conditional, item, "c", emptyState())).toBeFalse();
    expect(optionsOf(conditional, item)).toEqual([]);
    expect(validateState(conditional, emptyState())).toHaveLength(1);
  }
});

test("C4 H-1: no spelling of a regex function's name is accepted, at any place in a form", () => {
  const names = ["matches", "matchesFull", "`matches`", "`matchesFull`", "`m\\u0061tches`", "`m\\atches`", "`\\u006d\\u0061tchesFull`",
    "`matches` /* x */ ", "`matches`// x\n"];
  const calls = [...names.map((n) => `'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!'.${n}('^(a+)+$')`),
    ...["replaceMatches", "`replaceMatches`", "`replac\\u0065Matches`"].map((n) => `'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!'.${n}('^(a+)+$', 'x')`)];
  for (const call of calls) {
    for (const text of [call, `(1|2|3).select(${call})`]) {
      const { value: problems, ms } = timed(() => responseProblems(form(calc("x", text)), response(), {}));
      expect([text, problems[0]?.message]).toEqual([text, expect.stringContaining("not permitted")]);
      expect(ms).toBeLessThan(400);
    }
  }
  // Names and text that only look like it still work.
  const q = form({ linkId: "x", type: "string", extension: expr("calculatedExpression", "%resource.`status` + ' matches(x) `matches`('") });
  expect(validateResponse(q, response(), {})).toEqual([{ linkId: "x", answer: [{ valueString: "in-progress matches(x) `matches`(" }] }]);
});

test("C4 H-1: the evaluator itself refuses regex functions", () => {
  for (const name of ["matches", "matchesFull", "`m\\u0061tches`"]) {
    expect(() => compileExpression(`'a'.${name}('a')`)({}, {})).toThrow(/not permitted/);
    expect(() => compileExpression(`'a'.${name}('a', 'i')`)({}, {})).toThrow(/not permitted/);
  }
  expect(() => compileExpression("'a'.replaceMatches('a', 'b')")({}, {})).toThrow(/not permitted/);
  expect(compileExpression("'a'.replace('a', 'b')")({}, {})).toEqual(["b"]);
});

const text = (...xs: string[]) => xs.map((valueString) => ({ valueString }));
const source = value("source");
const parentOf = (...item: QItem[]): QItem => ({ linkId: "parent", type: "string", repeats: true, extension: expr("calculatedExpression", source), item });
const sent = (sources: string[], parents: [string, ...QRItem[]][]) => response(
  { linkId: "source", answer: text(...sources) },
  { linkId: "parent", answer: parents.map(([valueString, ...item]) => ({ valueString, ...(item.length ? { item } : {}) })) });
const child = (v: string, linkId = "child"): QRItem => ({ linkId, answer: text(v) });

test("C4 H2: children follow their calculated parent when it moves, and go when it does", () => {
  const q = form({ linkId: "source", type: "string", repeats: true }, parentOf({ linkId: "child", type: "string" }));
  const cases: [string[], [string, ...QRItem[]][], [string, ...QRItem[]][]][] = [
    [["B", "A"], [["A", child("of A")], ["B", child("of B")]], [["B", child("of B")], ["A", child("of A")]]],
    [["new", "A"], [["A", child("of A")], ["B", child("of B")]], [["new"], ["A", child("of A")]]],
    [["A", "A"], [["A", child("first")], ["x", child("gone")], ["A", child("second")]], [["A", child("first")], ["A", child("second")]]],
    [["A"], [["A", child("of A")]], [["A", child("of A")]]],
  ];
  for (const [sources, before, after] of cases) {
    const qr = sent(sources, before), want = sent(sources, after).item;
    expect(validateResponse(q, qr, {})).toEqual(want);
    // The same from a fill state (batches, transitions), and once settled nothing moves again.
    const state = applyCalculated(q, stateFromResponse(q, qr));
    expect(buildItems(q, state)).toEqual(want!);
    expect(applyCalculated(q, state)).toEqual(state);
  }
  expect(validateResponse(q, sent([], [["A", child("of A")]]), {})).toBeUndefined();
});

test("C4 H2: groups, nested calculated parents and calculated children move too", () => {
  const q = form({ linkId: "source", type: "string", repeats: true }, parentOf(
    { linkId: "row", type: "group", repeats: true, item: [{ linkId: "note", type: "string" }] },
    { linkId: "inner-source", type: "string", repeats: true },
    { linkId: "inner", type: "string", repeats: true, extension: expr("calculatedExpression", "%resource.item.where(linkId='source').answer.value"),
      item: [{ linkId: "deep", type: "string" }] }));
  const row = (v: string): QRItem => ({ linkId: "row", item: [{ linkId: "note", answer: text(v) }] });
  const inner = (...xs: [string, string][]): QRItem => ({ linkId: "inner", answer: xs.map(([valueString, d]) => ({ valueString, item: [child(d, "deep")] })) });
  expect(validateResponse(q, sent(["B", "A"], [
    ["A", row("A1"), inner(["A", "AA"], ["B", "AB"])],
    ["B", row("B1"), row("B2"), inner(["A", "BA"], ["B", "BB"])],
  ]), {})).toEqual(sent(["B", "A"], [
    ["B", row("B1"), row("B2"), inner(["B", "BB"], ["A", "BA"])],
    ["A", row("A1"), inner(["B", "AB"], ["A", "AA"])],
  ]).item);
});

test("C4 H2: answers under a hidden calculated question are still refused", () => {
  const hidden = parentOf({ linkId: "child", type: "string" });
  hidden.extension!.push(...expr("enableWhenExpression", "false"));
  expect(() => validateResponse(form({ linkId: "source", type: "string", repeats: true }, hidden), sent(["A"], [["A", child("of A")]]), {})).toThrow(/hidden/);
});

test("C4 M2: answers fit a question only within every limit it sets", () => {
  const fits = (d: Partial<QItem>, ...answers: any[]) => answersFit({ linkId: "x", type: "string", repeats: true, ...d }, answers);
  expect(fits({ maxLength: 3 }, ...text("old"))).toBe(true);
  expect(fits({ maxLength: 3 }, ...text("old", "older"))).toBe(false);
  expect(fits({ type: "url" }, { valueUri: "https://example.org" })).toBe(true);
  expect(fits({ type: "url" }, { valueUri: "example" })).toBe(false);
  const answerOption = [{ valueCoding: { code: "a" } }];
  expect(fits({ type: "choice", answerOption }, { valueCoding: { code: "a" } })).toBe(true);
  expect(fits({ type: "choice", answerOption }, { valueCoding: { code: "a" } }, { valueCoding: { code: "b" } })).toBe(false);
  expect(fits({ type: "open-choice", answerOption }, ...text("other"))).toBe(true);
  expect(fits({ type: "choice", extension: expr("answerExpression", "%user.name") }, ...text("Ann"))).toBe(true);
  // Conditions on the rest of the form don't matter here.
  expect(fits({ required: true, enableWhen: [{ question: "y", operator: "exists", answerBoolean: true }] }, ...text("a"))).toBe(true);
});

test("C5 H-1: thousands of calculated answers are matched to thousands of others in linear time", () => {
  const q = form({ linkId: "s", type: "string", repeats: true }, {
    linkId: "p", type: "string", repeats: true, item: [{ linkId: "c", type: "string" }],
    extension: expr("calculatedExpression", "%resource.item.where(linkId='s').answer.value"),
  });
  const answers = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ valueString: prefix + i }));
  const qr = response({ linkId: "s", answer: answers("calculated", 2000) }, { linkId: "p", answer: answers("submitted", 8000) });
  responseProblems(q, qr, {}); // compile first
  // This took 3.6 s; now about 25 ms. The limit leaves room for a busy machine.
  const times = [1, 2, 3].map(() => {
    const start = performance.now();
    responseProblems(q, qr, {});
    return performance.now() - start;
  });
  expect(Math.min(...times)).toBeLessThan(200);
  // Matching alone, where the old cost was: every pair differs, or every answer is the same.
  for (const [was, now] of [[answers("a", 50_000), answers("b", 50_000)], [Array(50_000).fill({ valueString: "x" }), Array(50_000).fill({ valueString: "x" })]]) {
    const start = performance.now();
    expect(answerMoves(was, now).size).toBe(was[0] === was[1] ? 50_000 : 0);
    expect(performance.now() - start).toBeLessThan(1000);
  }
});

test("C5 H-1: answers are matched as sameAnswer compares them, each to its first unused equal", () => {
  let seed = 9;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const pool: Answer[] = [
    ...["a", "b"].flatMap((code) => [undefined, "", "x", "y"].map((system) => ({ valueCoding: { code, system, display: code + rnd(9) } }))),
    { valueString: "a" }, { valueString: "1" }, { valueInteger: 1 }, { valueUri: "a" }, { valueBoolean: false },
    { valueReference: { reference: "Group/a", display: "A" } }, { valueReference: { reference: "Group/a" } }, { valueReference: { reference: "Group/b" } },
  ];
  for (let round = 0; round < 500; round++) {
    const [was, now] = [0, 1].map(() => Array.from({ length: rnd(12) }, () => pool[rnd(pool.length)]));
    const want = new Map<number, number>();
    now.forEach((answer, index) => {
      const prior = was.findIndex((a, i) => !want.has(i) && sameAnswer(a, answer));
      if (prior >= 0) want.set(prior, index);
    });
    expect([...answerMoves(was, now)]).toEqual([...want]);
  }
});
