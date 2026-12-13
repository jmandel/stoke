import { expect, test } from "bun:test";
import { basicToWorkflow, workflowToBasic } from "../../src/model";
import { FHIR_FEEDBACK } from "../../src/workflow/hl7";
import { blankEdits, permitted, planWorkflow } from "./WorkflowEdit.model";

const basic = workflowToBasic({ ...FHIR_FEEDBACK.workflow, source: undefined });
basic.meta.versionId = "7";
basic.extension.push({ url: "urn:test:keep", valueString: "recorded" });
const workflow = basicToWorkflow(basic);
const impact = {
  workflow,
  trackers: ["TEST"],
  rows: workflow.states.map((s) => ({ ...s, counts: [], total: 2 })),
  total: workflow.states.length * 2,
};
test("a retirement redirects targets, removes outgoing-only actions and preserves opaque extensions", () => {
  const edits = blankEdits();
  edits.moves.set("waiting-for-input", "triaged");
  const plan = planWorkflow(impact, edits);
  expect(plan.moves).toBe(2);
  const mapping=plan.body.parameter[1];
  expect("part" in mapping && mapping.part).toContainEqual({ name: "expected", valueInteger: 2 });
  expect(plan.workflow.transitions.find((t) => t.code === "request-input")?.to).toBe("triaged");
  expect(plan.workflow.transitions.some((t) => t.code === "provide-input")).toBe(false);
  expect(plan.workflow.transitions.filter((t) => !t.from.length).length).toBe(
    workflow.transitions.filter((t) => !t.from.length).length,
  );
  expect(plan.workflow.raw.extension).toContainEqual({ url: "urn:test:keep", valueString: "recorded" });
  expect(workflow.states.some((s) => s.code === "waiting-for-input")).toBe(true);
});
test("reviews reject chained destinations, cycles and duplicate names", () => {
  const edits = blankEdits();
  edits.moves.set("triaged", "submitted");
  edits.moves.set("submitted", "triaged");
  expect(() => planWorkflow(impact, edits)).toThrow(/destination/);
  edits.moves.clear();
  edits.labels.set("submitted", " Triaged ");
  expect(() => planWorkflow(impact, edits)).toThrow(/distinct/);
});
test("role preview models the three levels without changing the selected role", () => {
  expect(permitted("members", "leads")).toBe(false);
  expect(permitted("leads", "members")).toBe(true);
  expect(permitted("anyone", "members")).toBe(false);
  expect(permitted("anyone", "anyone")).toBe(true);
});
