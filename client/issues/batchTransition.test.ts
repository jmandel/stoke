import { decisionDenial, workflowRestriction } from "./issueAccess";
import { expect, test } from "bun:test";
import { joinTracker, type Issue, type Space } from "../../src/model";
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
  const home: Space = {
    id: "home", homeUnit: "unit", name: "Group", key: "G", description: "", color: "", trackers: [], members: [],
    authority: { administrators: ["admin"], terms: [] },
  };
  const community = { ...issue, placement: { responsibleUnit: "unit" } };
  const move = batchAction(tracker, community)!;
  expect(workflowRestriction([home], community, move, "reader", tracker.key)).toContain("co-chair of Group");
  expect(workflowRestriction([home], community, move, "admin", tracker.key)).toBe("");
  const blocked = await loadBatchForm(community, tracker, move, [home], "reader", async () => {
    throw Error("should not fetch a blocked form");
  });
  expect("skipped" in blocked && blocked.skipped).toContain("co-chair of Group");
  const denied = await loadBatchForm(community, tracker, move, [home], "admin", async () => {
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
