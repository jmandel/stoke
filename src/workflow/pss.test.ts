import { describe, expect, test } from "bun:test";
import {
  basicToWorkflow,
  createTransitions,
  fieldSetToBasic,
  issueToTask,
  joinTracker,
  spaceToGroup,
  taskToIssue,
  trackerToBasic,
  transitionsFrom,
  workflowToBasic,
  type Issue,
} from "../model";
import { responseFrom } from "../forms/model";
import { PSS, FHIR_FEEDBACK } from "./hl7";
import { workflowServer } from "./server";
import { preferredActions } from "./preferred";
import { applyTransition } from "./engine";
import { Planner, planIssue, simulate, factsOf, endDiff } from "./replay";

const tr = joinTracker(
  { id: "tracker-pss", key: "PSS", name: "PSS", counter: 0, workflow: PSS.workflow.id, fieldSet: PSS.fieldSet.id },
  PSS.workflow,
  PSS.fieldSet,
);
const makeIssue = (type: string, status: string): Issue => ({
  id: "review",
  key: "PSS-1",
  summary: "Review",
  description: "",
  type,
  status,
  tracker: tr.id,
  space: "team",
  done: false,
  priority: "urgent",
  labels: [],
  links: [],
  fields: {},
  created: "2026-01-01",
  updated: "2026-01-01",
});
const moves = (type: string, status: string) => transitionsFrom(tr, status, type).map((t) => t.to);
const approval = "pss-approval",
  notification = "normative-notification",
  proposal = "project-proposal",
  scope = "project-scope-statement";

describe("PSS workflows by issue type", () => {
  test("workflow Basic round trip keeps type constraints; FHIR remains shared", () => {
    for (const { workflow: w } of [PSS, FHIR_FEEDBACK]) expect(basicToWorkflow(workflowToBasic(w)).transitions).toEqual(w.transitions);
    for (const t of tr.transitions) {
      expect(t.issueTypes?.length).toBeGreaterThan(0);
      expect(PSS.forms.some((q) => q.url === t.form)).toBeTrue();
    }
  });
  test("notification does not vote, group response cannot approve a scope", () => {
    expect(moves(notification, "review")).toEqual(["done", "review"]);
    expect(moves(approval, "review").sort()).toEqual(["agreed", "disagreed", "done", "opted-out"]);
    expect(preferredActions(tr, makeIssue(approval, "review")).map((t) => t.name)).toEqual(["Agree", "Disagree", "Opt out"]);
    expect(moves(approval, "agreed")).not.toContain("approved");
    expect(moves(scope, "agreed")).toContain("approved");
    expect(moves(approval, "opted-out")).toContain("review");
    expect(preferredActions(tr, makeIssue(scope, "tsc-review")).map((t) => t.name)).toEqual(["Approve", "Reject"]);
  });
  test("proposal and scope have different Draft and QC actions", () => {
    expect(moves(proposal, "draft")).toContain("qc-review");
    expect(moves(proposal, "draft")).not.toContain("wg-approval");
    expect(moves(scope, "draft")).toContain("wg-approval");
    expect(moves(scope, "draft")).not.toContain("qc-review");
    expect(moves(proposal, "qc-review")).toEqual(["in-review"]);
    expect(moves(scope, "qc-review")).toContain("consensus-review");
  });
  test("direct engine use cannot cross types even for a valid state", () => {
    const move = tr.transitions.find((t) => t.code === "to-agreed")!;
    const q = PSS.forms.find((q) => q.url === move.form)!;
    const r = applyTransition({
      tracker: tr,
      transition: move,
      q,
      qr: responseFrom(q, {}),
      issue: makeIssue(notification, "review"),
      ctx: {},
      now: "2026-01-01",
    });
    expect(r.status).toBe(409);
  });
  test("a notification without history starts in Review without a fabricated decision", () => {
    const f = factsOf(
      {
        issue_type: "Normative Notification",
        project: "PSS",
        key: "PSS-1",
        summary: "Review",
        status: "Review",
        priority: "Medium",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
      },
      { id: () => "person", handle: (s) => s, fallback: "person" },
      (s) => s ?? "",
    );
    const pl = new Planner(PSS, tr.id, tr.key);
    const plan = planIssue(pl, f);
    expect(plan.steps.filter((s) => s.kind === "transition")).toHaveLength(0);
    const sim = simulate(pl, plan, { spaceId: "team", trackerId: tr.id, names: (s) => s, issueIdOf: (k) => k }, "2026-12-12");
    expect(sim.problems).toEqual([]);
    expect(endDiff(sim.result, f)).toEqual([]);
  });
});

const principal = { practitioner: "person" };
function server() {
  const resources: any[] = [
    workflowToBasic(trWorkflow()),
    fieldSetToBasic(PSS.fieldSet),
    trackerToBasic(tr),
    spaceToGroup({ id: "team", key: "TEAM", name: "Team", description: "", color: "", members: ["person"], trackers: [tr.id] }),
    issueToTask(makeIssue(notification, "review"), tr),
  ];
  function trWorkflow() {
    return { ...PSS.workflow, transitions: tr.transitions.map((t) => ({ ...t, who: "anyone" as const })) };
  }
  const read = async (path: string) => {
    if (path.startsWith("Questionnaire?"))
      return { entry: PSS.forms.filter((q) => q.url === new URLSearchParams(path.split("?")[1]).get("url")).map((resource) => ({ resource })) };
    if (path.startsWith("QuestionnaireResponse?")) return { entry: [] };
    return resources.find((r) => r.resourceType + "/" + r.id === path);
  };
  return workflowServer({
    read,
    readCached: read,
    deny: (status, msg) => new Error(status + " " + msg),
    send: async (writes) => Response.json(writes[0].resource),
    practitionerName: async () => "Person",
  });
}
describe("PSS ordinary API clients", () => {
  const base = { tracker: "Basic/" + tr.id, space: "Group/team" };
  for (const type of [scope, proposal, approval, notification])
    test(type + " populate and create agree", async () => {
      const api = server();
      const p = await (await api.populate(undefined, { ...base, issueType: type }, principal)).json();
      const q = p.parameter.find((x: any) => x.name === "questionnaire").resource;
      const qr = p.parameter.find((x: any) => x.name === "response").resource;
      expect(qr.item.find((i: any) => i.linkId === "type").answer[0].valueCoding.code).toBe(type);
      const create = createTransitions(tr, type)[0];
      expect(q.url).toBe(create.form);
      expect(q.item.find((i: any) => i.linkId === "type").answerOption.map((o: any) => o.valueCoding.code)).toEqual(create.issueTypes);
      qr.item.push({ linkId: "summary", answer: [{ valueString: "Test" }] });
      const res = await api.create({ ...base, questionnaireResponse: qr }, principal);
      expect(res.status).toBe(200);
      const out = taskToIssue(await res.json());
      expect([out.type, out.status]).toEqual([type, create.to]);
    });
  test("reject mismatched population and attempts to submit a vote for a notification", async () => {
    const api = server();
    await expect(api.populate(undefined, { ...base, issueType: approval, transition: "create" }, principal)).rejects.toThrow("409");
    const body = { transition: "to-agreed" };
    await expect(api.populate("review", body, principal)).rejects.toThrow("409");
    await expect(api.transition("review", body, principal)).rejects.toThrow("409");
  });
});
