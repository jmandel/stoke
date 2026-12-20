import { decisionDenial, workflowRestriction } from "./issueAccess";
import { expect, test } from "bun:test";
import { SDC } from "../../src/forms/sdc";
import { transitionsFrom, joinTracker, type Issue, type Space } from "../../src/model";
import { responseFrom, stateFromResponse, type QItem, type Questionnaire } from "../../src/forms/model";
import { FHIR_FEEDBACK } from "../../src/workflow/hl7";
import { ApiError } from "../api";
import { transitionRequest } from "./transition";
import {
  batchAction,
  loadBatchForm,
  batchPlan,
  effectiveAnswers,
  failure,
  pending,
  receipt,
  revisionChanges,
  rowNeedsInput,
  rowOverrides,
  sharedQuestionnaire,
  stageUnchanged,
} from "./batchModel";

const { workflow, fieldSet, forms } = FHIR_FEEDBACK;
const tracker = joinTracker(
  { id: "t", key: "FHIR", name: "Feedback", workflow: workflow.id, fieldSet: fieldSet.id, counter: 1 },
  workflow,
  fieldSet,
);
const issue = { id: "abc", versionId: "1", status: "triaged", type: "change-request", resolution: "persuasive", fields: {} } as Issue;
const cases = [
  ["change-request", "persuasive", "resolve-change"],
  ["change-request", "not-persuasive", "resolve-no-change"],
  ["technical-correction", "persuasive", "will-fix"],
  ["question", "considered-question-answered", "answer-question"],
  ["comment", "considered-no-action-required", "acknowledge-comment"],
];
const qs = cases.map(([, , code]) => forms.find((q) => q.id === "wf-fhir-feedback-" + code)!);
test("each proposal follows its own type and resolution and absent proposals skip", () => {
  for (const [type, resolution, code] of cases) expect(batchAction(tracker, { ...issue, type, resolution })?.code).toBe(code);
  expect(batchAction(tracker, { ...issue, resolution: undefined })).toBeUndefined();
  const selected = batchAction(tracker, issue)!;
  expect(batchAction(tracker, { ...issue, resolution: undefined }, selected)).toBe(selected);
  expect(batchAction(tracker, { ...issue, type: "comment" }, selected)).toBeUndefined();
});
const item: QItem = { linkId: "note", definition: "x", type: "text", text: "Same label" };
const q = (...item: QItem[]): Questionnaire => ({ resourceType: "Questionnaire", status: "active", item });
test("matches definition, link, type, cardinality and options, excluding private fields", () => {
  for (const diff of [
    { linkId: "other" },
    { definition: "y" },
    { type: "string" as const },
    { repeats: true },
    { required: true },
    { readOnly: true },
    { answerOption: [{ valueString: "a" }] },
    { extension: [{ url: "questionnaire-hidden", valueBoolean: true }] },
    { extension: [{ url: "calculatedExpression" }] },
  ])
    expect(sharedQuestionnaire([q(item), q({ ...item, ...diff })]).item).toEqual([]);
  expect(sharedQuestionnaire([q(item), q({ ...item, text: "Another label" })]).item).toHaveLength(1);
});
test("shared notes fan out, motion fields and versions reach compatible actions only", () => {
  const common = sharedQuestionnaire(qs);
  expect(common.item?.map((i) => i.linkId)).toEqual(expect.arrayContaining(["appliedforversion", "vote", "note"]));
  expect(common.item?.find((i) => i.linkId === "vote")?.item?.some((i) => i.linkId === "resolutionvote")).toBeTrue();
  const vote = { votemover: "Chair", voteseconder: "Member", votefor: 4, voteagainst: 0, voteabstain: 1 };
  const shared = { q: common, qr: responseFrom(common, { vote, note: "Minutes", appliedforversion: "R6" }) };
  qs.forEach((q, n) => {
    const subject = { reference: "Task/" + n };
    const qr = responseFrom(
      q,
      { resolution: cases[n][1], resolutiondescription: "Reason " + n, "resolutiondescription-required": "Reason " + n },
      { subject },
    );
    const merged = effectiveAnswers({ q, qr }, shared);
    expect(merged.subject).toEqual(subject);
    expect(merged.questionnaire).toBe(qr.questionnaire);
    const a = stateFromResponse(q, merged).answers;
    expect(a.note[0].valueString).toBe("Minutes");
    expect((a.resolutiondescription ?? a["resolutiondescription-required"])[0].valueString).toBe("Reason " + n);
    if (n < 3) expect(a.resolution[0].valueCoding.code).toBe(cases[n][1]);
    expect(a["vote#0/resolutionvote"]?.[0].valueString).toBe(n < 2 ? "Chair / Member: 4-0-1" : undefined);
    expect(!!a.appliedforversion).toBe(n === 0 || n === 2);
  });
});
test("shared values override defaults only for shareable questions and explicit row edits win", () => {
  const formQ = q(
    item,
    ...["resolution", "resolutiondescription", "private"].map((linkId) => ({ ...item, linkId, readOnly: linkId === "private" })),
  );
  const defaults = { note: "default", resolution: "yes", resolutiondescription: "reason", private: "hidden" };
  const form = { q: formQ, qr: responseFrom(formQ, defaults) };
  const shared = {
    q: formQ,
    qr: responseFrom(formQ, { note: "shared", resolution: "no", resolutiondescription: "", private: "different" }),
  };
  const merged = effectiveAnswers(form, shared);
  expect(merged.item).toEqual(responseFrom(formQ, { ...defaults, note: "shared" }).item);
  for (const note of ["row", ""]) {
    const edited = responseFrom(formQ, { ...defaults, note, resolution: "override" });
    const overrides = rowOverrides(formQ, merged, edited);
    expect(effectiveAnswers(form, shared, overrides).item).toEqual(edited.item);
  }
  expect(form.qr.item).toEqual(responseFrom(formQ, defaults).item);
});
test("conflicts require review, withdrawn and saved issues are excluded, preview cannot save", () => {
  for (const status of [409, 412]) expect(failure(new ApiError(status, {})).conflict).toBeTrue();
  expect(failure(new ApiError(403, {})).conflict).toBeFalse();
  expect(revisionChanges(issue, { ...issue, summary: "changed" }, tracker)).toContain("Summary");
  expect([{ withdrawn: true }, { saved: "2" }, { skipped: "No proposal" }, { checked: "OK" }].filter(pending)).toEqual([
    { checked: "OK" },
  ]);
  const qr = responseFrom(qs[0], {});
  const request = transitionRequest(issue, "resolve-change", qr, true);
  expect(request[1]).toBe("Task/abc/$validate-transition");
  expect(request[3]["If-Match"]).toBe('W/"1"');
  const outcome = { resourceType: "OperationOutcome", issue: [{ severity: "information", diagnostics: "OK" }] };
  expect(receipt(issue, outcome, true)).toEqual({ checked: "OK" });
  expect(() => receipt(issue, outcome, false)).toThrow();
  const saved = { resourceType: "Task", id: issue.id, meta: { versionId: "2" } };
  expect(() => receipt(issue, saved, true)).toThrow();
  expect(receipt(issue, saved, false)).toEqual({ saved: "2" });
});

test("preview is required for every pending draft and revisions invalidate approval", () => {
  const draft = responseFrom(q(item), { note: "note" });
  const checked = { draft, checked: "OK" };
  expect(batchPlan([checked, { withdrawn: true }, { saved: "3" }, { skipped: "No proposal" }]).checked).toBeTrue();
  expect(batchPlan([{ withdrawn: true }]).ready).toBeFalse();
  expect(batchPlan([checked, { draft }]).checked).toBeFalse();
  expect(batchPlan([checked, { draft, conflict: true }]).ready).toBeFalse();
  expect(batchPlan([checked, { error: "Forbidden" }]).ready).toBeFalse();
  const blankDraft = { resourceType: "QuestionnaireResponse" as const, status: "completed" as const };
  expect(batchPlan([{ draft: blankDraft, form: { q: q({ ...item, required: true }) } }]).ready).toBeFalse();
  expect(batchPlan([{ draft: blankDraft, form: { q: q() } }]).ready).toBeTrue();
});
test("nested answers merge by occurrence without copying private values or authority choices", () => {
  const routing: QItem = {
    type: "reference",
    linkId: "responsible-unit",
    answerOption: [{ valueReference: { reference: "Organization/a" } }],
  };
  const group: QItem = {
    linkId: "meeting",
    type: "group",
    repeats: true,
    item: [item, { ...item, linkId: "private", readOnly: true }],
  };
  const form = q(group, routing);
  const common = sharedQuestionnaire([form, form]);
  expect(common.item?.map((i) => i.linkId)).toEqual(["meeting"]);
  const qr = responseFrom(form, { meeting: [{ private: "first" }, { private: "second" }] });
  const shared = { q: common, qr: responseFrom(common, { meeting: [{ note: "a" }, { note: "b" }] }) };
  const merged = effectiveAnswers({ q: form, qr }, shared);
  expect(stateFromResponse(form, merged).answers).toEqual({
    "meeting#0/note": [{ valueString: "a" }],
    "meeting#1/note": [{ valueString: "b" }],
    "meeting#0/private": [{ valueString: "first" }],
    "meeting#1/private": [{ valueString: "second" }],
  });
});

test("blank shared answers leave populated defaults intact, including a zero vote count", () => {
  const questionnaire = q(item, { linkId: "against", type: "integer" });
  const form = { q: questionnaire, qr: responseFrom(questionnaire, { note: "original", against: 4 }) };
  const shared = { q: questionnaire, qr: responseFrom(questionnaire, { note: "x", against: 0 }) };
  shared.qr.item![0].answer![0].valueString = " ";
  expect(effectiveAnswers(form, shared).item).toEqual(responseFrom(questionnaire, { note: "original", against: 0 }).item);
});

test("batch checks enabled required answers and protects unapplied shared edits", () => {
  const required = { ...item, linkId: "reason", required: true };
  const draft = responseFrom(q(item), {});
  for (const form of [
    q(), q(item), q({ linkId: "info", type: "display" }),
    q(item, { ...required, enableWhen: [{ question: "note", operator: "exists", answerBoolean: true }] }),
  ]) {
    expect(batchPlan([{ draft, form: { q: form } }]).ready).toBeTrue();
  }
  const partial = responseFrom(q(item, required), { note: "only optional" });
  expect(batchPlan([{ draft: partial, form: { q: q(item, required) } }]).ready).toBeFalse();
  expect(batchPlan([{ draft, checked: "OK" }], undefined, true).checked).toBeFalse();
});

test("a delayed shared lookup cannot undo withdrawals or changes to eligible rows", async () => {
  const original: { id: number; note?: string }[] = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const lookup = Promise.withResolvers<string>();
  const result = lookup.promise.then((note) => stageUnchanged(original, (row) => ({ ...row, note })));
  const current = [{ ...original[0], withdrawn: true }, { ...original[1], revision: 2 }, original[2]];
  lookup.resolve("motion");
  expect((await result)(current)).toEqual([current[0], current[1], { id: 3, note: "motion" }]);
});


test("WorkflowBar and batch transitions check the responsible unit's official home", async () => {
  const mkHome = (verifiedByTracker: Record<string, { actions: string[] }>): Space => ({
    id: "home", homeUnit: "unit", name: "Group", key: "G", description: "", color: "", trackers: [], members: [],
    authority: { administrators: ["admin"], terms: [{ person: "chair", role: "cochair", start: "2020-01-01" }], verifiedByTracker },
  });
  const community = { ...issue, placement: { responsibleUnit: "unit" } };
  const move = batchAction(tracker, community)!;
  const readerHome = mkHome({});
  const chairHome = mkHome({ [tracker.key]: { actions: [move.code] } });
  expect(workflowRestriction([readerHome], community, move, "reader", tracker.key)).toContain("co-chair of Group");
  expect(workflowRestriction([chairHome], community, move, "chair", tracker.key)).toBe("");
  const blocked = await loadBatchForm(community, tracker, move, [readerHome], "reader", async () => {
    throw Error("should not fetch a blocked form");
  });
  expect("skipped" in blocked && blocked.skipped).toContain("co-chair of Group");
  const denied = await loadBatchForm(community, tracker, move, [chairHome], "chair", async () => {
    throw new ApiError(403, { error: "Restricted" });
  });
  expect("skipped" in denied && denied.skipped).toContain("Restricted");
  expect(batchPlan([denied, blocked]).missing.size).toBe(0);
});

test("denied forms are skipped while temporary failures remain retryable", () => {
  for (const error of [new ApiError(403, { error: "Restricted" }), Error("Permission denied")]) {
    const skipped = decisionDenial(error);
    expect(skipped).toContain("Permission denied");
    expect(pending({ skipped })).toBe(false);
  }
  expect(decisionDenial(new ApiError(503, {}))).toBeUndefined();
});

test("FHIR-60151 requires Financial Management decision authority for resolution and proposal edits", async () => {
  const mkHome = (verifiedByTracker: Record<string, { actions: string[] }>): Space => ({
    id: "home", homeUnit: "fm", name: "Financial Management", key: "FM", description: "", color: "", trackers: [], members: ["u-you"],
    raw: { member: [{ entity: { reference: "Practitioner/u-you" } }] },
    authority: {
      administrators: ["u-you", "preview-admin"],
      terms: [{ person: "fm-chair", role: "cochair", start: "2020-01-01" }],
      verifiedByTracker,
    },
  });
  const community = { ...issue, key: "FHIR-60151", placement: { responsibleUnit: "fm" } };
  const moves = transitionsFrom(tracker, community.status, community.type);
  const viewerHome = mkHome({});
  const chairHome = mkHome({ [tracker.key]: { actions: ["resolve-change", "propose"] } });
  for (const code of ["resolve-change", "propose"]) {
    const move = moves.find(m => m.code === code)!;
    expect(move.to === community.status).toBe(code === "propose");
    for (const actor of ["u-you", "preview-admin", "sim-ballot-c"]) {
      const reason = workflowRestriction([viewerHome], community, move, actor, tracker.key);
      expect(reason).toContain("co-chair of Financial Management");
      expect(reason).not.toContain("issue administrator");
      const row = await loadBatchForm(community, tracker, move, [viewerHome], actor, async () => {
        throw Error("Blocked actions should not populate");
      });
      expect(row).toMatchObject({ skipped: reason });
    }
    expect(workflowRestriction([chairHome], community, move, "fm-chair", tracker.key)).toBe("");
    // Unmanaged standalone space task (no placement, non-governed tracker) evaluates space roles.
    expect(workflowRestriction([viewerHome], { ...issue, space: viewerHome.id }, move, "u-you", tracker.key)).toBe("");
  }
});

const calculated = (expression: string) => [{ url: SDC.calculatedExpression, valueExpression: { expression } }];

test("batch calculations keep child answers with their parent after shared answers reorder it", () => {
  const source: QItem = { linkId: "source", type: "string", repeats: true };
  const form = q(source, {
    linkId: "parent", type: "string", repeats: true,
    extension: calculated("item.where(linkId='source').answer.value"),
    item: [{ linkId: "child", type: "string" }],
  });
  const parent = (valueString: string) => ({
    valueString, item: [{ linkId: "child", answer: [{ valueString: "of " + valueString }] }],
  });
  const qr = responseFrom(form, { source: ["A", "B"] });
  qr.item!.push({ linkId: "parent", answer: [parent("A"), parent("B")] });
  const shared = { q: q(source), qr: responseFrom(q(source), { source: ["B", "A"] }) };
  const draft = effectiveAnswers({ q: form, qr }, shared);
  expect(draft.item?.find(i => i.linkId === "parent")?.answer).toEqual([parent("B"), parent("A")]);
});

test("a non-converging optional calculation blocks preview and submission", () => {
  const form = q({ linkId: "x", type: "integer", extension: calculated("iif(item.where(linkId='x').answer.value.exists(), {}, 1)") });
  const result = effectiveAnswers({ q: form, qr: responseFrom(form, {}) });
  expect(result.calculationError?.message).toContain("converge");
  const { calculationError, ...draft } = result;
  for (const row of [{ draft: result, form: { q: form } }, { draft, calculationError, form: { q: form }, checked: "OK" }]) {
    expect(rowNeedsInput(row)).toBeTrue();
    const plan = batchPlan([row]);
    expect(plan.missing.has(row)).toBeTrue();
    expect(plan.ready).toBeFalse();
    expect(plan.checked).toBeFalse();
  }
});

test("unknown rejections remain retryable and structured denials retain their message", () => {
  for (const value of [null, undefined, "string", 42, false, Error("temporary")]) {
    expect(decisionDenial(value)).toBeUndefined();
    expect(failure(value).error).toBeTruthy();
  }
  expect(decisionDenial(Error("Permission denied by policy"))).toBe("Permission denied by policy");
  expect(decisionDenial({ status: 403 })).toBe("Permission denied.");
  expect(decisionDenial({ status: 403, message: "Restricted" })).toBe("Permission denied. Restricted");
});

test("C5 H-01: a row's edits stay with their calculated parent however shared answers reorder it", () => {
  const source: QItem = { linkId: "source", type: "string", repeats: true };
  const local: QItem = { linkId: "local", type: "string", repeats: true };
  const form = q(source, local, {
    linkId: "parent", type: "string", repeats: true,
    extension: calculated("item.where(linkId='source').answer.value | item.where(linkId='local').answer.value"),
    item: [
      { linkId: "child", type: "string" },
      { linkId: "rows", type: "group", repeats: true, item: [{ linkId: "cell", type: "string" }] },
    ],
  });
  type Parent = [name: string, child: string | undefined, ...cells: string[]];
  const parent = ([valueString, child, ...cells]: Parent) => ({
    valueString, item: [
      ...(child ? [{ linkId: "child", answer: [{ valueString: child }] }] : []),
      ...cells.map((c) => ({ linkId: "rows", item: [{ linkId: "cell", answer: [{ valueString: c }] }] })),
    ],
  });
  const parents = (...list: Parent[]) => list.map(parent);
  const qr = responseFrom(form, { source: ["A", "B", "C"] });
  qr.item!.push({ linkId: "parent", answer: parents(["A", "of A", "A1"], ["B", "of B", "B1"], ["C", "of C"]) });
  const share = (...values: string[]) => ({ q: q(source), qr: responseFrom(q(source), { source: values }) });
  const answers = (draft: any) => draft.item?.find((i: any) => i.linkId === "parent")?.answer;
  const edit = (draft: any, list: ReturnType<typeof parents>, own?: string) => ({
    ...draft, item: [
      ...draft.item.filter((i: any) => !["parent", "local"].includes(i.linkId)),
      ...(own ? [{ linkId: "local", answer: [{ valueString: own }] }] : []),
      { linkId: "parent", answer: list },
    ],
  });

  const first = effectiveAnswers({ q: form, qr }, share("B", "A", "C"));
  expect(answers(first)).toEqual(parents(["B", "of B", "B1"], ["A", "of A", "A1"], ["C", "of C"]));
  // Edit B, add a group to it, and clear C's answer.
  const edited = edit(first, parents(["B", "edited B", "B1", "B2"], ["A", "of A", "A1"], ["C", undefined]));
  const overrides = rowOverrides(form, first, edited);
  const staged = (...values: string[]) => answers(effectiveAnswers({ q: form, qr }, share(...values), overrides))
    // An empty group instance is not an answer.
    .map((a: any) => ({ ...a, item: a.item ?? [] }));
  const A: Parent = ["A", "of A", "A1"], B: Parent = ["B", "edited B", "B1", "B2"], C: Parent = ["C", undefined];
  expect(staged("B", "A", "C")).toEqual(parents(B, A, C));
  expect(staged("A", "B", "C")).toEqual(parents(A, B, C));
  expect(staged("C", "new", "B", "A")).toEqual(parents(C, ["new", undefined], B, A));
  // B is gone: its edits go with it, to no other parent. When it returns, so do they.
  expect(staged("A", "C")).toEqual(parents(A, C));
  expect(staged("C", "B")).toEqual(parents(C, B));

  // An edit that itself adds a parent.
  const base = effectiveAnswers({ q: form, qr }, share("A", "B"));
  const own = rowOverrides(form, base, edit(base, parents(["A", "of A", "A1"], ["B", "of B", "B1"], ["mine", "of mine"]), "mine"));
  expect(answers(effectiveAnswers({ q: form, qr }, share("B", "A"), own))).toEqual(parents(["B", "of B", "B1"], ["A", "of A", "A1"], ["mine", "of mine"]));
});

test("C5 H-01: edits follow equal parents in turn, and calculated parents within others", () => {
  const list = (linkId: string): QItem => ({ linkId, type: "string", repeats: true });
  const form = q(list("source"), list("inner"), {
    ...list("parent"), extension: calculated("%resource.item.where(linkId='source').answer.value"),
    item: [{ ...list("nested"), extension: calculated("%resource.item.where(linkId='inner').answer.value"), item: [{ linkId: "child", type: "string" }] }],
  });
  const tree = (outer: string, inner: string, child: (o: number, n: string) => string) => [...outer].map((valueString, o) => ({
    valueString, item: [{ linkId: "nested", answer: [...inner].map((n) => ({ valueString: n, item: [{ linkId: "child", answer: [{ valueString: child(o, n) }] }] })) }],
  }));
  const qr = responseFrom(form, { source: ["A", "A", "B"], inner: ["x", "y"] });
  qr.item!.push({ linkId: "parent", answer: tree("AAB", "xy", (o, n) => o + n) });
  const common = q(list("source"), list("inner"));
  const share = (source: string, inner: string) => ({ q: common, qr: responseFrom(common, { source: [...source], inner: [...inner] }) });
  const base = effectiveAnswers({ q: form, qr }, share("BAA", "yx"));
  const edited = structuredClone(base);
  // Under the second A, under y.
  (edited.item as any).find((i: any) => i.linkId === "parent").answer[2].item[0].answer[0].item[0].answer = [{ valueString: "edited" }];
  const overrides = rowOverrides(form, base, edited);
  const result = effectiveAnswers({ q: form, qr }, share("ABA", "xy"), overrides);
  expect(result.item?.find((i) => i.linkId === "parent")?.answer).toEqual(
    tree("ABA", "xy", (o, n) => (o === 2 && n === "y" ? "edited" : [0, 2, 1][o] + n)) as any,
  );
});
