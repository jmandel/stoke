import { expect, test } from "bun:test";
import { dispositionHeading, preferredActions } from "./preferred";
import { joinTracker, type Issue } from "../model";
import { FHIR_FEEDBACK } from "./hl7";

test("feedback recommendations follow the workflow and disposition regardless of space or group", () => {
  const { workflow, fieldSet } = FHIR_FEEDBACK;
  for (const key of ["FHIR", "CDA"]) {
    const tracker = joinTracker({ id: key, name: key, key, counter: 1, workflow: workflow.id, fieldSet: fieldSet.id }, workflow, fieldSet);
    for (const placement of [undefined, {}, {responsibleUnit: "pc"}]) {
      const issue: Issue = {
        id: "1", key: key + "-1", tracker: key, type: "change-request", status: "submitted",
        space: placement ? "" : "group", placement, summary: "Example", description: "", done: false, priority: "routine",
        labels: [], links: [], fields: {}, created: "2026-01-01", updated: "2026-01-01",
      };
      const actions = (status: string, resolution?: string) => preferredActions(tracker, { ...issue, status, resolution }).map(m => m.code);
      expect(actions("submitted")).toEqual(["triage"]);
      expect(actions("triaged")).toEqual(["propose"]);
      expect(actions("waiting-for-input")).toEqual(["provide-input"]);
      expect(actions("triaged","persuasive")).toEqual(["resolve-change"]);
      expect(actions("triaged","not-persuasive")).toEqual(["resolve-no-change"]);
      expect(actions("triaged","considered-for-future-use")).toEqual(["defer"]);
    }
  }
});

test("the group can settle a FHIR disposition before the implementation work is done", () => {
  const tracker = { key: "FHIR" };
  const issue = { resolution: "persuasive-with-modification", done: false };
  for (const status of ["resolved-change-required", "resolved-no-change", "applied", "published", "duplicate", "deferred"]) {
    expect(dispositionHeading(tracker, { ...issue, status })).toBe("Disposition");
  }
  for (const status of ["submitted", "triaged", "waiting-for-input"]) {
    expect(dispositionHeading(tracker, { ...issue, status })).toBe("Proposed disposition");
  }
  expect(dispositionHeading(tracker, { status: "triaged", resolution: undefined })).toBeUndefined();
  expect(dispositionHeading({ key: "PSS" }, { ...issue, status: "triaged" })).toBeUndefined();
});

test("a proposal belongs to its own issue types and the state it edits in place", () => {
  const { workflow } = FHIR_FEEDBACK;
  const move = workflow.transitions.find(t => t.code === "propose")!;
  const tracker = { ...workflow, transitions: [{ ...move, from: ["submitted", "triaged"], issueTypes: ["a"] }] };
  const issue = { type: "a", status: "triaged", resolution: "persuasive" };
  expect(dispositionHeading(tracker, issue)).toBe("Proposed disposition");
  expect(dispositionHeading(tracker, { ...issue, type: "b" })).toBeUndefined();
  expect(dispositionHeading(tracker, { ...issue, status: "submitted" })).toBe("Disposition");
});
