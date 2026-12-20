import { test, expect } from "bun:test";
import { basicToWorkflow, workflowToBasic, appliesToType } from "../model";
import { BALDEF, BALLOT } from "./jira-ballots";
import {
  Planner,
  planIssue,
  factsOf,
  simulate,
  taskIdOf,
  endDiff,
} from "./replay";
import { jiraTemplates } from "./jira-projects";
import diagrams from "./jira-diagrams.json";
import { restriction } from "./access";

const slug = (s: string) => s.toLowerCase().replace(/ /g, "-");
const ctx = {
  trackerId: "tracker-ballot",
  spaceId: "jira-other",
  names: () => "",
  issueIdOf: taskIdOf,
};
const base = {
  project: "BALLOT",
  key: "BALLOT-2",
  summary: "Vote",
  issue_type: "Ballot Vote",
  created_at: "2026-01-01T00:00:00Z",
  status: "Balloted",
};
function run(d: any) {
  const p = new Planner(
    jiraTemplates[d.project],
    "tracker-" + d.project.toLowerCase(),
    d.project
  );
  const f = factsOf(
    d,
    { id: () => undefined, handle: () => "", fallback: "author" },
    (s) => s ?? ""
  );
  const sim = simulate(p, planIssue(p, f), ctx, "2026-01-02");
  expect(endDiff(sim.result, f)).toEqual([]);
  return sim;
}
test("published ballot graphs survive FHIR round trip, including loops and repeated action IDs", () => {
  for (const tpl of [BALDEF, BALLOT]) {
    const wf = basicToWorkflow(workflowToBasic(tpl.workflow));
    expect(new Set(wf.transitions.map((t) => t.code)).size).toBe(
      wf.transitions.length
    );
    expect(new Set(tpl.forms.map((q) => q.url)).size).toBe(
      wf.transitions.length
    );
    for (const type of wf.types) {
      const graph = diagrams.find((d) => d.types.includes(type.name))!;
      const rows = wf.transitions.filter((t) => appliesToType(t, type.code));
      expect(rows.length).toBe(graph.edges.length);
      for (const e of graph.edges) {
        const t = rows.find(
          (t) =>
            t.code ===
            type.code + "-" + e.id + (e.from ? "-" + slug(e.from) : "")
        )!;
        expect(t.from).toEqual(e.from ? [slug(e.from)] : []);
        expect(t.to).toBe(slug(e.to));
        expect(tpl.forms.some((q) => q.url === t.form)).toBe(true);
      }
    }
  }
});
test("submission and vote have different starting states and legal moves", () => {
  const p = new Planner(BALLOT, ctx.trackerId, "BALLOT");
  expect(p.create("ballot-submission").to).toBe("draft");
  expect(p.create("ballot-vote").to).toBe("balloted");
  expect(
    p.path("balloted", "retracted", undefined, undefined, "ballot-submission")
  ).toBeUndefined();
  expect(
    p.path("balloted", "retracted", undefined, undefined, "ballot-vote")?.[0]
      .name
  ).toBe("Retract");
  expect(
    restriction(
      p.create("ballot-vote"),
      { id: "a", name: "space" } as any,
      "user",
      "BALLOT"
    )
  ).toBeTruthy();
});
test("a vote keeps a native submission parent and separate feedback and ballot links", () => {
  const sim = run({
    ...base,
    submissionKey: "BALLOT-1",
    definitionKey: "BALDEF-1",
    links: [{ key: "CDA-1", direction: "out", relation: "Vote" }],
    unmapped_custom_fields: { customfield_10521: "Negative" },
  });
  expect(sim.task.partOf).toEqual([{ reference: "Task/jira-ballot-1" }]);
  expect(sim.result?.links).toContainEqual({
    type: "votes on",
    target: "jira-cda-1",
  });
  expect(sim.result?.links).toContainEqual({
    type: "ballot definition",
    target: "jira-baldef-1",
  });
  expect(sim.result?.fields.itemvote).toEqual(["Negative"]);
});
test("a same-state entry keeps its own source provenance without inventing an action", () => {
  const sim = run({
    ...base,
    project: "BALDEF",
    key: "BALDEF-1",
    issue_type: "Ballot Definition",
    changelog: {
      histories: [
        {
          id: "123",
          created: "2026-01-02T00:00:00Z",
          items: [
            { field: "status", fromString: "Balloted", toString: "Balloted" },
          ],
        },
      ],
    },
  });
  expect(sim.resources.filter((x) => x.id === "jira-same-123")).toHaveLength(1);
  expect(
    sim.resources.some((x) => x.questionnaire?.includes("definition-801"))
  ).toBe(false);
});
test("CDA uses the shared specification workflow and governed decision policy", () => {
  expect(jiraTemplates.CDA).toBe(jiraTemplates.FHIR);
  expect(
    restriction(
      jiraTemplates.CDA.workflow.transitions.find((t) => t.code === "triage")!,
      { name: "group", authority: { terms: [], administrators: [], verifiedByTracker: {} } } as any,
      "user",
      "CDA",
      { status: "submitted", placement: { responsibleUnit: "u1" } } as any
    )
  ).toContain("co-chair");
});

test("copied vote resolutions don't imply Not Related", () => {
  const sim = run({
    ...base,
    resolution: "Persuasive",
    changelog: {
      histories: [
        {
          id: "125",
          created: "2026-01-02T00:00:00Z",
          items: [{ field: "resolution", toString: "Persuasive" }],
        },
      ],
    },
  });
  expect(sim.result?.resolution).toBe("persuasive");
  expect(
    sim.resources.filter((x) => x.resourceType === "QuestionnaireResponse")
  ).toHaveLength(1);
  expect(sim.resources.some((x) => x.id === "jira-same-125")).toBe(true);
});
test("close is preserved even when followed by a self-loop in one changelog", () => {
  const sim = run({
    ...base,
    issue_type: "Ballot Submission",
    resolution: "Done",
    changelog: {
      histories: [
        {
          id: "126",
          created: "2026-01-02T00:00:00Z",
          items: [
            {
              field: "status",
              fromString: "In Progress",
              toString: "Balloted",
            },
            { field: "status", fromString: "Balloted", toString: "Balloted" },
            { field: "resolution", toString: "Done" },
          ],
        },
      ],
    },
  });
  expect(
    sim.resources.some((x) => x.questionnaire?.includes("submission-511"))
  ).toBe(true);
  expect(sim.resources.some((x) => x.id === "jira-same-126")).toBe(false);
});
