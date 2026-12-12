import { describe, expect, test } from "bun:test";
import { issueToTask, joinTracker, taskToIssue, type Issue } from "../model";
import { buildItems, populateState, responseFrom, type QuestionnaireResponse } from "../forms/model";
import { applyTransition, checkResponse } from "./engine";
import { BASIC, CONNECTATHON } from "./templates";

const tr = joinTracker({ id: "tracker-sia", key: "SIA", name: "SIA", counter: 3, workflow: CONNECTATHON.workflow.id, fieldSet: CONNECTATHON.fieldSet.id }, CONNECTATHON.workflow, CONNECTATHON.fieldSet);
const form = (code: string) => CONNECTATHON.forms.find((q) => q.id === `wf-connectathon-track-${code}`)!;
const tx = (code: string) => CONNECTATHON.workflow.transitions.find((t) => t.code === code)!;
const NOW = "2027-01-12T10:00:00Z";
const base: Issue = {
  id: "sia-1", key: "SIA-1", tracker: tr.id, space: "sia", summary: "Use WADO-RS?", description: "", type: "decision", status: "inprogress", done: false,
  priority: "urgent", labels: [], fields: {}, links: [], rank: 1, created: NOW, updated: NOW,
};
const qrOf = (code: string, values: Record<string, any>): QuestionnaireResponse => responseFrom(form(code), values);

describe("populate", () => {
  test("initialExpression copies issue fields and computes dates", () => {
    const issue = { ...base, fields: { outcome: ["Rejected"], decision: ["Not now"] } };
    const s = populateState(form("decide"), { issue: issueToTask(issue, tr) });
    expect(s.answers.outcome).toEqual([{ valueString: "Rejected" }]);
    expect(s.answers.decision).toEqual([{ valueString: "Not now" }]);
    expect(s.answers.decidedon?.[0].valueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
  test("Create pre-fills type and priority defaults", () => {
    const q = BASIC.forms.find((f) => f.id === "wf-basic-create")!;
    const s = populateState(q, { issue: { resourceType: "Task" } });
    expect(s.answers.type).toEqual([{ valueCoding: { code: "task", display: "Task" } }]);
    expect(s.answers.priority).toEqual([{ valueCoding: { code: "urgent", display: "Medium" } }]);
  });
});

describe("validate", () => {
  test("required items", () => {
    const { errors } = checkResponse(form("decide"), qrOf("decide", { outcome: "Agreed" }), {});
    expect(errors.map((e) => e.linkId).sort()).toEqual(["decidedon", "decision"]);
  });
  test("enableWhenExpression: a hidden item's answer is refused, a shown one accepted", () => {
    const hidden = qrOf("decide", { outcome: "Agreed", decision: "Yes", decidedon: "2027-01-12" });
    hidden.item!.push({ linkId: "rationale", answer: [{ valueString: "because" }] });
    expect(checkResponse(form("decide"), hidden, {}).errors.map((e) => e.message)).toEqual(["“Rationale” is not asked with these answers; leave it out"]);
    const shown = qrOf("decide", { outcome: "Rejected", decision: "No", decidedon: "2027-01-12", rationale: "because" });
    expect(checkResponse(form("decide"), shown, {}).errors).toEqual([]);
    expect(buildItems(form("decide"), checkResponse(form("decide"), shown, {}).state).map((i) => i.linkId)).toContain("rationale");
  });
  test("choices are checked", () => {
    const qr = qrOf("decide", { decision: "x", decidedon: "2027-01-12" });
    qr.item!.unshift({ linkId: "outcome", answer: [{ valueString: "Maybe" }] });
    const { errors } = checkResponse(form("decide"), qr, {});
    expect(errors.map((e) => e.message)).toEqual(["“Maybe” is not one of the choices for “Outcome”"]);
  });
  test("unknown items are refused", () => {
    const qr = qrOf("start", {});
    qr.item = [{ linkId: "bogus", answer: [{ valueString: "x" }] }];
    expect(checkResponse(form("start"), qr, {}).errors[0].message).toBe("The form has no item “bogus”");
  });
});

describe("transition", () => {
  test("Decide extracts the outcome into fields and resolves", () => {
    const r = applyTransition({ tracker: tr, transition: tx("decide"), q: form("decide"), qr: qrOf("decide", { outcome: "Agreed", decision: "Use WADO-RS", decidedon: "2027-01-12" }), issue: base, ctx: {}, who: "lloyd", now: NOW });
    expect(r.errors).toEqual([]);
    expect(r.issue.status).toBe("done");
    expect(r.issue.done).toBe(true);
    expect(r.issue.resolution).toBe("decided");
    expect(r.issue.fields).toEqual({ outcome: ["Agreed"], decision: ["Use WADO-RS"], decidedon: ["2027-01-12"] });
    expect(r.changes.map((c) => c.label)).toEqual(["Status", "Outcome", "Decision", "Decided on", "Resolution"]);
    const task = issueToTask(r.issue, tr);
    expect(task.status).toBe("completed");
    expect(taskToIssue(task).fields.outcome).toEqual(["Agreed"]);
  });
  test("not allowed from this state", () => {
    const r = applyTransition({ tracker: tr, transition: tx("reopen"), q: form("reopen"), qr: qrOf("reopen", {}), issue: base, ctx: {}, now: NOW });
    expect(r.status).toBe(409);
    expect(r.errors[0].message).toBe("Reopen is not available from In progress (it starts from Done); from here: Back to To do, Decide, Done");
  });
  test("Reopen clears the resolution but keeps the decision fields", () => {
    const done = { ...base, status: "done", done: true, resolution: "decided", fields: { outcome: ["Agreed"] } };
    const r = applyTransition({ tracker: tr, transition: tx("reopen"), q: form("reopen"), qr: qrOf("reopen", { note: "New evidence" }), issue: done, ctx: {}, now: NOW });
    expect(r.issue.resolution).toBeUndefined();
    expect(r.issue.status).toBe("todo");
    expect(r.issue.fields.outcome).toEqual(["Agreed"]);
    expect(r.issue.resolved).toBeUndefined();
  });
  test("Create makes the issue from the form", () => {
    const q = BASIC.forms.find((f) => f.id === "wf-basic-create")!;
    const btr = joinTracker({ id: "tracker-x", key: "X", name: "X", counter: 0, workflow: BASIC.workflow.id, fieldSet: BASIC.fieldSet.id }, BASIC.workflow, BASIC.fieldSet);
    const r = applyTransition({ tracker: btr, transition: BASIC.workflow.transitions[0], q, qr: responseFrom(q, { summary: "Crash on save", type: "bug", priority: "asap" }), draft: { space: "s1" }, ctx: {}, who: "anne", now: NOW });
    expect(r.errors).toEqual([]);
    expect(r.issue).toMatchObject({ summary: "Crash on save", type: "bug", priority: "asap", status: "todo", space: "s1", reporter: "anne" });
  });
});
