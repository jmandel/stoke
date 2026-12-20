import { expect, test } from "bun:test";
import { pageSubmissionSystem } from "./model";
import { lifecycleProblem } from "./responseLifecycle";

const identifier = { system: pageSubmissionSystem, value: "one" };
const statuses = ["in-progress", "completed", "amended", "stopped"];
const form = (status: string): any => ({ resourceType: "Questionnaire", status });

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
