import { filingLink, fmgReviewLink, fmgUnavailable } from "./filing";
import { expect, test } from "bun:test";
import type { Questionnaire, QuestionnaireResponse } from "../../src/forms/model";
import { EXT, SYS_ISSUE_KEY, joinTracker } from "../../src/model";
import { FHIR_FEEDBACK } from "../../src/workflow/hl7";
import { ApiError } from "../api";
import { beginCreate, trackerForm, trackerLaunch } from "./trackerCreate";

const { workflow, fieldSet } = FHIR_FEEDBACK;
const tracker = joinTracker({
  id: "feedback", key: "FHIR", name: "Feedback", workflow: workflow.id, fieldSet: fieldSet.id, counter: 1,
}, workflow, fieldSet);
const other = { ...tracker, id: "other", key: "OTHER" };
const launch = (query = "") => trackerLaunch([tracker, other], new URLSearchParams(query));

test("FMG review keeps its published revision or explains why it cannot be filed", () => {
  expect(fmgReviewLink(true, "proposal", "17")).toBeUndefined();
  const supported = fmgReviewLink(false, "proposal", "17");
  expect(supported).toBe("/issues/new?tracker=FMG&space=FMG&type=ig-proposal&page=proposal&version=17");
  expect(launch(supported!.split("?")[1])).toEqual({ error: fmgUnavailable });
});

test("tracker launch never falls back to a different tracker or a legacy space", () => {
  expect(launch().target).toBeUndefined();
  expect(launch("tracker=OTHER").target?.tracker).toBe(other);
  expect(launch("tracker=missing").invalid).toBeTrue();
  expect(launch("tracker=missing").target).toBeUndefined();
  for (const part of ["space=OO", "page=1", "version=3", "parent=FHIR-1", "workgroup=OO", "tracker=OTHER"])
    expect(launch("tracker=FHIR&" + part).error).toBeTruthy();
  const { transition } = launch("tracker=FHIR").target!;
  for (const candidate of [
    { ...tracker, requiresPage: true },
    { ...tracker, transitions: [{ ...transition, who: "leads" as const }] },
    { ...tracker, transitions: [{ ...transition, code: "create-review" }] },
  ]) expect(trackerLaunch([candidate], new URLSearchParams()).options).toEqual([]);
  const types = tracker.types.filter(t => t.pickable).slice(0, 1);
  const typed = { ...other, transitions: [{ ...transition, issueTypes: types.map(t => t.code) }] };
  expect(trackerLaunch([typed], new URLSearchParams()).target?.types).toEqual(types);
});

const target = launch("tracker=FHIR").target!;
const url = target.transition.form + "/tracker/feedback/community-create";
const q: Questionnaire = { resourceType: "Questionnaire", status: "active", url, version: "1", item: [{ linkId: "summary", type: "string" }] };
const qr = { resourceType: "QuestionnaireResponse", status: "in-progress", questionnaire: url + "|1" } as const;
const form = (questionnaire: any, response: any) => trackerForm(target, {
  resourceType: "Parameters", parameter: [{ name: "questionnaire", resource: questionnaire }, { name: "response", resource: response }],
});

test("only a matching versioned creation form opens", () => {
  expect(form(q, qr)).toEqual({ q, qr });
  expect(() => form({ ...q, url: target.transition.form }, { ...qr, questionnaire: target.transition.form + "|1" })).toThrow();
  for (const stale of [target.transition.form + "/community-create", url.replace("/feedback/", "/other/")])
    expect(() => form({ ...q, url: stale }, { ...qr, questionnaire: stale + "|1" })).toThrow();
  expect(() => form({ ...q, version: "2" }, qr)).toThrow();
  expect(() => form(q, { ...qr, subject: { reference: "Task/existing" } })).toThrow();
});

const task = {
  resourceType: "Task", id: "new", identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-2" }],
  extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/feedback" } }],
};
const bundle = (resource: unknown) => ({ resourceType: "Bundle", type: "transaction-response", entry: [{ resource }] });
const response = { ...qr, status: "completed", authored: "2026-12-15T20:05:00Z" } as const;

test("one scoped create retains the exact authored response and key after a lost reply", async () => {
  const answer: QuestionnaireResponse = { ...response };
  const send = beginCreate(tracker, undefined, answer);
  let original: string | undefined;
  expect(await send(async (...args) => {
    original = JSON.stringify(args);
    throw new ApiError(502, null);
  })).toBeUndefined();
  answer.authored = "2026-12-15T20:06:00Z";
  const issue = await send(async (...args) => {
    expect(JSON.stringify(args)).toBe(original!);
    return bundle(task);
  });
  expect(issue?.key).toBe("FHIR-2");
  const [method, path, body, headers] = JSON.parse(original!);
  expect([method, path]).toEqual(["POST", "Task/$create"]);
  expect(body).toEqual({ resourceType: "Parameters", parameter: [
    { name: "tracker", valueString: "FHIR" }, { name: "transition", valueCode: "create" },
    { name: "questionnaireResponse", resource: response },
  ] });
  expect(headers["Idempotency-Key"]).toBeTruthy();
  let next;
  await beginCreate(other, "change-request", response)(async (...args) => { next = args; });
  expect(next![2].parameter[2]).toEqual({ name: "issueType", valueCode: "change-request" });
  expect(next![3]["Idempotency-Key"]).not.toBe(headers["Idempotency-Key"]);
});

test("denials surface and an unexpected result never redirects the filer", async () => {
  const send = beginCreate(tracker, undefined, response);
  await expect(send(async () => { throw new ApiError(403, null); })).rejects.toThrow("403");
  for (const result of [
    task, bundle(null), bundle({ ...task, identifier: [] }),
    bundle({ ...task, extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/other" } }] }),
    bundle({ ...task, extension: [...task.extension, { url: EXT.issueSpace, valueReference: { reference: "Group/space" } }] }),
  ]) expect(await send(async () => result)).toBeUndefined();
});

test("filing links agree with the picker and never preselect a closed or page-only workflow", () => {
  const transition = launch("tracker=FHIR").target!.transition;
  const done = tracker.states.find(s => s.category === "done")!;
  for (const candidate of [
    { ...other, requiresPage: true },
    { ...other, transitions: [] },
    { ...other, transitions: [{ ...transition, to: done.code }] },
    { ...other, transitions: [{ ...transition, to: "missing" }] },
  ]) {
    expect(filingLink([candidate])).toBeUndefined();
    expect(filingLink([tracker, candidate], candidate.key)).toBeUndefined();
    expect(filingLink([tracker, candidate])).toBe("/issues/new");
    expect(trackerLaunch([candidate], new URLSearchParams()).options).toEqual([]);
  }
  expect(filingLink([tracker], tracker.key)).toBe("/issues/new?tracker=FHIR");
  expect(filingLink([tracker, { ...tracker, id: "second" }], tracker.key)).toBeUndefined();
});
