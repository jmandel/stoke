import { expect, test } from "bun:test";
import { EXT_FORM, pageSubmissionSystem } from "./model";
import { isPageDocumentTemplate } from "./pageEligibility";
import { lifecycleProblem } from "./responseLifecycle";

const identifier = { system: pageSubmissionSystem, value: "one" };
const statuses = ["in-progress", "completed", "amended", "stopped"];
const form = (status: string): any => ({
  resourceType: "Questionnaire", status, id: "notes", url: "https://example.org/Questionnaire/notes", version: "1",
  extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/owner" } }],
});

// What src/engine/service/pageResponse.ts accepts, with the form versions templateFor() finds for it.
function pageWriter(open: boolean, prior: string | null, next: string) {
  const document = next === "in-progress";
  if (!document && next !== (prior ? "amended" : "completed")) return false;
  if (!open && !(document && prior)) return false;
  return !prior || (document ? prior === "in-progress" : ["completed", "amended"].includes(prior));
}

test("C4 M1: the shared policy allows a page response exactly what its writer does", () => {
  for (const q of ["active", "retired"]) for (const prior of [null, ...statuses]) for (const status of statuses) {
    const problem = lifecycleProblem(form(q), { status, identifier } as any, prior && ({ status: prior, identifier } as any));
    expect([q, prior, status, !problem]).toEqual([q, prior, status, pageWriter(q === "active", prior, status)]);
  }
});

test("C4 M1: a page response that may not be read can't be submitted again, and no response changes kind", () => {
  const next = (status: string) => ({ status, identifier }) as any;
  expect(lifecycleProblem(form("active"), next("completed"), "unknown")?.at).toBe("status");
  expect(lifecycleProblem(form("active"), next("amended"), "unknown")).toBeUndefined();
  expect(lifecycleProblem(form("retired"), next("in-progress"), "unknown")).toBeUndefined();
  expect(lifecycleProblem(form("active"), { status: "completed" }, { status: "in-progress", identifier } as any)?.at).toBe("status");
  expect(lifecycleProblem(form("active"), next("in-progress"), { status: "in-progress" })?.at).toBe("status");
  // An ordinary draft is still submitted.
  expect(lifecycleProblem(form("active"), { status: "completed" }, { status: "in-progress" })).toBeUndefined();
});

test("C5 M-01: a page document is kept only while its form could have one, as the page writer decides", () => {
  const document = { status: "in-progress", identifier } as any;
  const forms = [
    ...["active", "retired", "draft", "unknown"].map(form),
    { ...form("active"), version: undefined },
    { ...form("active"), extension: [...form("active").extension, { url: EXT_FORM.workflow, valueBoolean: true }] },
  ];
  expect(forms.map(isPageDocumentTemplate)).toEqual([true, true, false, false, false, false]);
  for (const q of forms) for (const prior of [document, "unknown"] as const) {
    expect(lifecycleProblem(q, document, prior)?.at).toBe(isPageDocumentTemplate(q) ? undefined : "questionnaire");
  }
  expect(lifecycleProblem(undefined, document, document)?.at).toBe("questionnaire");
  // A person's own draft may still be edited whatever became of its form.
  expect(lifecycleProblem(form("draft"), { status: "in-progress" }, { status: "in-progress" })).toBeUndefined();
});
