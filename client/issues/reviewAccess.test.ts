import { expect, test } from "bun:test";
import type { Issue, Space } from "../../src/model";
import { COMMUNITY, issueToTask, joinTracker, taskToIssue } from "../../src/model";
import { PSS } from "../../src/workflow/hl7";
import { reviewInputs } from "../../src/workflow/review";
import { reviewAccess, unknownRecipient } from "./reviewAccess";

const tracker = joinTracker(
  { id: "tracker-pss", key: "PSS", name: "PSS", counter: 0, workflow: PSS.workflow.id, fieldSet: PSS.fieldSet.id },
  PSS.workflow,
  PSS.fieldSet
);
const d = {
  trackers: [tracker],
  me: "member",
  spaces: [{ id: "team", name: "Team", lead: "member", homeUnit: "unit" } as Space],
};
const approval: Issue = {
  id: "a",
  key: "PSS-1",
  summary: "Team review",
  description: "",
  type: "pss-approval",
  status: "review",
  tracker: tracker.id,
  space: "team",
  assignee: d.me,
  reporter: d.me,
  done: false,
  priority: "urgent",
  labels: [],
  links: [],
  fields: {},
  created: "2026-01-01",
  updated: "2026-01-01",
};
const input = reviewInputs({
  id: "12345678-1234-4abc-8abc-123456789abc",
  scope: { id: "scope", version: "1", uri: "Task/scope/_history/1" },
  groups: [{ id: "team", name: "Team at review time" }],
  question: "Agree?",
});
test("a named assignee, sponsor, matching summary or responsible unit cannot supply a missing recipient", () => {
  const raw = { extension: [{ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/unit" } }] };
  const issue = { ...approval, raw, space: "", placement: { responsibleUnit: "unit" } };
  for (const i of [
    issue,
    { ...issue, space: "jira-other" },
    { ...issue, raw: { input } },
    { ...approval, raw: { input: input.slice(1) } },
  ]) {
    const review = reviewAccess(i, d)!;
    expect(review.recipient).toBe(unknownRecipient);
    expect(review.group).toBeUndefined();
    expect(review.canReply).toBe(false);
    expect(review.label).toBe("Read only");
  }
  expect(reviewAccess({ ...issue, type: "fill-form" }, d)).toBeUndefined();
});
test("full and projected requests agree on the original roster and respect account and workflow", () => {
  const raw = { ...issueToTask(approval, tracker), input };
  for (const task of [raw, { ...raw, meta: { tag: [{ code: "SUBSETTED" }] } }]) {
    const i = taskToIssue(task);
    const review = reviewAccess(i, d)!;
    expect(review.canReply).toBe(true);
    expect(review.recipient).toBe("Team at review time");
    expect(reviewAccess(i, { ...d, me: "visitor" })?.canReply).toBe(false);
    expect(reviewAccess(i, { ...d, me: "" })?.canReply).toBe(false);
    expect(reviewAccess(i, { ...d, spaces: [] })?.recipient).toBe(review.recipient);
    expect(reviewAccess(i, { ...d, spaces: [] })?.canReply).toBe(false);
    expect(reviewAccess({ ...i, done: true }, d)?.canReply).toBe(false);
    expect(reviewAccess({ ...i, space: "different" }, d)?.group).toBeUndefined();
  }
});
