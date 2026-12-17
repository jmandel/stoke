import { expect, test } from "bun:test";
import { matchDependents, localEdit, omittedVotes } from "./community-dependents";
import { ambiguousCutoff, suffixFacts } from "../src/port/jiraRefresh";
import { Planner, factsOf, planIssue, taskIdOf } from "../src/workflow/replay";
import { jiraTemplates } from "../src/workflow/jira-projects";

const parent = "Task/jira-fhir-1";
const comment = (id: string, owner = parent) => ({
  resourceType: "Communication",
  id,
  partOf: [{ reference: owner }],
});
const record = (id: string) => ({
  resourceType: "QuestionnaireResponse",
  id,
  subject: { reference: parent },
});

test("ordinary Jira refresh can replay an existing comment after a truncated source timestamp", () => {
  const original = {
    key: "FHIR-1",
    project: "FHIR",
    issue_type: "Change Request",
    status: "Submitted",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T12:00:00Z",
    comments: [{ created_at: "2026-01-02T12:00:00.801Z", body: "Before", author: { username: "one" } }],
  };
  const next = {
    ...original,
    updated_at: "2026-01-03T12:00:00Z",
    comments: [
      ...original.comments,
      { created_at: "2026-01-03T12:00:00Z", body: "After", author: { username: "one" } },
    ],
  };
  const people = { fallback: "unknown", id: () => "one", handle: () => "one" };
  const before = factsOf(original, people, (x) => x ?? ""),
    after = factsOf(next, people, (x) => x ?? "");
  expect(taskIdOf(original.key)).toBe("jira-fhir-1");
  const planner = new Planner(jiraTemplates.FHIR, "tracker-fhir", "FHIR");
  const ordinary = planIssue(planner, after, { since: before.updated });
  const writes = ordinary.steps.flatMap((step) => (step.comment ? [comment(step.comment.id)] : []));
  expect(ambiguousCutoff(before.updated, after)).toBe(true);
  expect(ambiguousCutoff(before.comments[0].time, after)).toBe(false);
  const narrow = planIssue(planner, suffixFacts(before, after, before.updated));
  expect(() => suffixFacts(before, after, after.updated)).toThrow();
  const changed = structuredClone(after);
  changed.comments[0].body = "revised";
  expect(() => suffixFacts(before, changed, before.updated)).toThrow();
  const concurrent = structuredClone(after);
  concurrent.comments[1].time = before.updated;
  expect(suffixFacts(before, concurrent, before.updated).comments).toEqual([concurrent.comments[1]]);
  expect(narrow.steps.filter((s) => s.comment).map((s) => s.comment!.id)).toEqual([after.comments[1].id]);
  expect(() => suffixFacts(before, { ...after, comments: [...after.comments].reverse() }, before.updated)).toThrow();
  const id = before.comments[0].id;
  const existing = new Map([["Communication/" + id, comment(id)]]);
  expect(matchDependents(writes, existing, new Set(existing.keys()))).toMatchObject({
    oldComments: 1,
    newComments: 1,
    otherOwner: 0,
  });
});

test("a dependent identifier match alone does not establish ownership or prove a new write", () => {
  const plan = [
    record("existing"),
    record("new"),
    comment("old"),
    comment("collision"),
    comment("collision"),
    { resourceType: "Provenance" },
  ];
  const existing = new Map<string, any>([
    ["QuestionnaireResponse/existing", record("existing")],
    ["Communication/collision", comment("collision", "Task/other")],
  ]);
  expect(matchDependents(plan, existing, new Set(["Communication/old"]))).toEqual({
    newComments: 1,
    oldComments: 2,
    newRecords: 1,
    oldRecords: 1,
    otherOwner: 2,
    missingPrevious: 1,
    proofs: 1,
    duplicateIds: 1,
  });
});

test("local edits on versioned targets hold a refresh, imported events and unrelated records do not", () => {
  const stamp = "2026-02-03T01:02:03.000Z";
  const targets = new Map([[parent, stamp]]);
  const row = {
    resourceType: "Provenance",
    recorded: "2026-02-03T01:02:03.500Z",
    target: [{ reference: parent + "/_history/1" }],
    agent: [{ who: { reference: "Practitioner/local" } }],
  };
  expect(localEdit(row, targets)).toBe(true);
  expect(localEdit({ ...row, recorded: stamp }, targets)).toBe(false);
  expect(localEdit({ ...row, target: [{ reference: parent + "0" }] }, targets)).toBe(false);
  expect(
    localEdit(
      { ...row, agent: [{ ...row.agent[0], extension: [{ valueCoding: { code: "import" } }] }] },
      targets
    )
  ).toBe(false);
});

test("report voter changes lost before ordinary end-state comparison", () => {
  const prior = { project: "UP", positive_votes: 1, osg_voter_requirement_met: "N" };
  expect(omittedVotes(prior, { ...prior, positive_votes: 2 })).toBe(true);
  expect(omittedVotes(prior, { ...prior, osg_voter_requirement_met: "Y" })).toBe(false);
  expect(omittedVotes(prior, { ...prior, project: "FHIR", positive_votes: 2 })).toBe(false);
});
