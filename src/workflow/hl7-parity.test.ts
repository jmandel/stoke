import { describe, expect, test } from "bun:test";
import {
  COMMUNITY, CS_ISSUE_TYPE, CS_STATE, EXT, NS,
  fieldSetToBasic, issueToTask, joinTracker, taskToIssue, trackerToBasic, transitionsFrom, workflowToBasic,
  type Issue, type Tracker,
} from "../model";
import { responseFrom } from "../forms/model";
import { classifyTaskEdit } from "../community/taskDiff";
import { applyTransition, checkResponse } from "./engine";
import {
  FHIR_FEEDBACK, HTA, HTA_FIELDS, PSS, PSS_FIELDS, SPEC_FEEDBACK_FIELDS, UTG, UTG_FIELDS, VOTE_FIELDS,
} from "./hl7";
import { BALDEF, BALLOT, ballotFields } from "./jira-ballots";
import { preferredActions, proposedAction } from "./preferred";
import { factsOf, Planner, planIssue } from "./replay";
import { supportedTransition, workflowServer } from "./server";

const NOW = "2027-01-12T10:00:00Z";
const mkTracker = (key: string, tpl: typeof FHIR_FEEDBACK): Tracker =>
  joinTracker(
    { id: `tracker-${key.toLowerCase()}`, key, name: key, counter: 1, workflow: tpl.workflow.id, fieldSet: tpl.fieldSet.id },
    tpl.workflow,
    tpl.fieldSet,
  );
const qOf = (tpl: typeof FHIR_FEEDBACK, code: string) => tpl.forms.find((q) => q.id === `wf-${tpl.workflow.key}-${code}`)!;
const tOf = (tpl: typeof FHIR_FEEDBACK, code: string) => tpl.workflow.transitions.find((t) => t.code === code)!;
const mkIssue = (tr: Tracker, overrides: Partial<Issue>): Issue => ({
  id: `jira-${tr.key.toLowerCase()}-1`,
  key: `${tr.key}-1`,
  tracker: tr.id,
  space: "fhiri",
  summary: "Test issue",
  description: "Details",
  type: tr.types[0].code,
  status: tr.states[0].code,
  done: false,
  priority: "urgent",
  labels: [],
  links: [],
  fields: { specification: [`${tr.key}-core`] },
  created: NOW,
  updated: NOW,
  ...overrides,
});

describe("Per-tracker composable FieldSets", () => {
  test("SPEC_FEEDBACK_FIELDS includes preapplied & outstandingnegatives and drops UP-only fields", () => {
    const keys = SPEC_FEEDBACK_FIELDS.fields.map((f) => f.key);
    expect(keys).toContain("preapplied");
    expect(keys).toContain("outstandingnegatives");
    expect(keys).not.toContain("proposaltype");
    expect(keys).not.toContain("osgvoterrequirementmet");
  });

  test("UP, HTA and PSS use isolated FieldSets without unrelated FHIR fields", () => {
    expect(UTG.fieldSet.id).toBe(UTG_FIELDS.id);
    expect(UTG.fieldSet.fields.map((f) => f.key)).toEqual(["workgroup", "proposaltype", "osgvoterrequirementmet"]);
    expect(HTA.fieldSet.id).toBe(HTA_FIELDS.id);
    expect(HTA.fieldSet.fields.map((f) => f.key)).toEqual(["workgroup"]);
    expect(PSS.fieldSet.id).toBe(PSS_FIELDS.id);
    expect(PSS.fieldSet.fields.map((f) => f.key)).toEqual(["workgroup"]);
  });

  test("BALLOT & BALDEF FieldSets and Ballot Submission resolution restriction", () => {
    const ballotKeys = BALLOT.fieldSet.fields.map((f) => f.key);
    expect(ballotKeys).toContain("reconciled");
    expect(ballotKeys).toContain("specification");
    expect(BALLOT.fieldSet.fields.find((f) => f.key === "specification")?.multiple).toBe(true);

    const baldefKeys = BALDEF.fieldSet.fields.map((f) => f.key);
    expect(baldefKeys).toContain("relatedartifacts");
    expect(baldefKeys).toContain("relatedpages");
    expect(BALDEF.fieldSet.fields.find((f) => f.key === "relatedartifacts")?.multiple).toBe(true);
    expect(BALDEF.fieldSet.fields.find((f) => f.key === "relatedpages")?.multiple).toBe(true);

    // ballotFields stays deduplicated by customfield id
    const ids = ballotFields.map(([id]) => id);
    expect(new Set(ids).size).toBe(ids.length);

    // Ballot Submission only offers Done; Ballot Vote keeps full dispositions
    const subForm = BALLOT.forms.find((f) => f.id?.startsWith("wf-ballot-ballot-submission-"))!;
    const subRes = subForm.item!.find((i) => i.linkId === "resolution")!.answerOption!.map((o) => o.valueCoding?.code);
    expect(subRes).toEqual(["done"]);

    const voteForm = BALLOT.forms.find((f) => f.id?.startsWith("wf-ballot-ballot-vote-"))!;
    const voteRes = voteForm.item!.find((i) => i.linkId === "resolution")!.answerOption!.map((o) => o.valueCoding?.code);
    expect(voteRes.length).toBeGreaterThan(10);
    expect(voteRes).toContain("persuasive");
  });
});

describe("FHIR & CDA per-issue-type workflow parity", () => {
  for (const key of ["FHIR", "CDA"] as const) {
    const tr = mkTracker(key, FHIR_FEEDBACK);

    test(`${key}: create allows blank workgroup (specification still required)`, () => {
      const q = qOf(FHIR_FEEDBACK, "create");
      const qr = responseFrom(q, { summary: "Blank WG issue", type: "change-request", specification: `${key}-core`, description: "Body" });
      expect(checkResponse(q, qr, {}).errors).toEqual([]);
      const r = applyTransition({ tracker: tr, transition: tOf(FHIR_FEEDBACK, "create"), q, qr, ctx: {}, who: "alice", now: NOW });
      expect(r.errors).toEqual([]);
      expect(r.issue.status).toBe("submitted");
      expect(r.issue.fields.workgroup).toBeUndefined();
    });

    test(`${key}: triage can reclassify issue type`, () => {
      const issue = mkIssue(tr, { type: "question", status: "submitted" });
      const q = qOf(FHIR_FEEDBACK, "triage");
      const qr = responseFrom(q, { type: "change-request", workgroup: "FHIR Infrastructure", specification: `${key}-core` });
      const r = applyTransition({ tracker: tr, transition: tOf(FHIR_FEEDBACK, "triage"), q, qr, issue, ctx: { issue: issueToTask(issue, tr) }, who: "lloyd", now: NOW });
      expect(r.errors).toEqual([]);
      expect(r.issue.status).toBe("triaged");
      expect(r.issue.type).toBe("change-request");
    });

    test(`${key}: Change Request enforces voted path & blocks Technical Correction / Question / Comment transitions`, () => {
      const submitted = transitionsFrom(tr, "submitted", "change-request").map((t) => t.code);
      expect(submitted).not.toContain("resolve-change");
      expect(submitted).not.toContain("auto-approve");

      const triaged = transitionsFrom(tr, "triaged", "change-request").map((t) => t.code);
      expect(triaged).toContain("resolve-change");
      expect(triaged).toContain("resolve-no-change");
      expect(triaged).toContain("defer");
      expect(triaged).not.toContain("will-fix");
      expect(triaged).not.toContain("answer-question");
      expect(triaged).not.toContain("acknowledge-comment");

      const published = transitionsFrom(tr, "published", "change-request").map((t) => t.code);
      expect(published).toContain("not-published");
    });

    test(`${key}: Technical Correction uses vote-free transitions including auto-approve from Submitted`, () => {
      const subMoves = transitionsFrom(tr, "submitted", "technical-correction").map((t) => t.code);
      expect(subMoves).toContain("auto-approve");
      expect(subMoves).not.toContain("resolve-change");

      const triagedMoves = transitionsFrom(tr, "triaged", "technical-correction").map((t) => t.code);
      expect(triagedMoves).toContain("will-fix");
      expect(triagedMoves).toContain("reject-fix");
      expect(triagedMoves).toContain("defer-fix");
      expect(triagedMoves).not.toContain("resolve-change");
      expect(triagedMoves).not.toContain("resolve-no-change");
      expect(triagedMoves).not.toContain("defer");

      for (const code of ["auto-approve", "will-fix", "reject-fix", "defer-fix"]) {
        const q = qOf(FHIR_FEEDBACK, code);
        expect(q.item?.some((i) => i.linkId === "vote" || VOTE_FIELDS.includes(i.linkId))).toBe(false);
      }

      const issue = mkIssue(tr, { type: "technical-correction", status: "submitted" });
      const q = qOf(FHIR_FEEDBACK, "auto-approve");
      const qr = responseFrom(q, { resolution: "persuasive", changecategory: "Correction", changeimpact: "Non-substantive" });
      const r = applyTransition({ tracker: tr, transition: tOf(FHIR_FEEDBACK, "auto-approve"), q, qr, issue, ctx: {}, who: "lloyd", now: NOW });
      expect(r.errors).toEqual([]);
      expect(r.issue.status).toBe("resolved-change-required");
      expect(r.issue.resolution).toBe("persuasive");
    });

    test(`${key}: Question uses vote-free answer-question (description required) and blocks apply/publish/change`, () => {
      const triagedMoves = transitionsFrom(tr, "triaged", "question").map((t) => t.code);
      expect(triagedMoves).toContain("answer-question");
      expect(triagedMoves).not.toContain("resolve-change");
      expect(triagedMoves).not.toContain("resolve-no-change");
      expect(triagedMoves).not.toContain("apply");
      expect(triagedMoves).not.toContain("acknowledge-comment");

      const q = qOf(FHIR_FEEDBACK, "answer-question");
      expect(q.item?.some((i) => i.linkId === "vote")).toBe(false);
      const issue = mkIssue(tr, { type: "question", status: "triaged" });

      // Missing resolutiondescription fails validation
      const missing = applyTransition({ tracker: tr, transition: tOf(FHIR_FEEDBACK, "answer-question"), q, qr: responseFrom(q, {}), issue, ctx: {}, who: "lloyd", now: NOW });
      expect(missing.status).toBe(422);

      // With resolutiondescription succeeds
      const ok = applyTransition({
        tracker: tr, transition: tOf(FHIR_FEEDBACK, "answer-question"), q,
        qr: responseFrom(q, { resolutiondescription: "Use Patient.identifier." }),
        issue, ctx: {}, who: "lloyd", now: NOW,
      });
      expect(ok.errors).toEqual([]);
      expect(ok.issue.status).toBe("resolved-no-change");
      expect(ok.issue.resolution).toBe("considered-question-answered");

      // Cross-type transition rejected with 409
      const bad = applyTransition({
        tracker: tr, transition: tOf(FHIR_FEEDBACK, "resolve-change"),
        q: qOf(FHIR_FEEDBACK, "resolve-change"),
        qr: responseFrom(qOf(FHIR_FEEDBACK, "resolve-change"), { resolution: "persuasive" }),
        issue, ctx: {}, who: "lloyd", now: NOW,
      });
      expect(bad.status).toBe(409);
    });

    test(`${key}: Comment uses vote-free acknowledge-comment and blocks apply/publish/change`, () => {
      const triagedMoves = transitionsFrom(tr, "triaged", "comment").map((t) => t.code);
      expect(triagedMoves).toContain("acknowledge-comment");
      expect(triagedMoves).not.toContain("resolve-change");
      expect(triagedMoves).not.toContain("apply");
      expect(triagedMoves).not.toContain("answer-question");

      const q = qOf(FHIR_FEEDBACK, "acknowledge-comment");
      const issue = mkIssue(tr, { type: "comment", status: "triaged" });
      const ok = applyTransition({ tracker: tr, transition: tOf(FHIR_FEEDBACK, "acknowledge-comment"), q, qr: responseFrom(q, {}), issue, ctx: {}, who: "lloyd", now: NOW });
      expect(ok.errors).toEqual([]);
      expect(ok.issue.status).toBe("resolved-no-change");
      expect(ok.issue.resolution).toBe("considered-no-action-required");
    });

    test(`${key}: preferredActions & proposedAction respect issue type and work for CDA`, () => {
      const qIssue = mkIssue(tr, { type: "question", status: "triaged", resolution: "considered-question-answered" });
      expect(proposedAction(tr, qIssue)?.code).toBe("answer-question");

      const cIssue = mkIssue(tr, { type: "comment", status: "triaged", resolution: "considered-no-action-required" });
      expect(proposedAction(tr, cIssue)?.code).toBe("acknowledge-comment");

      const tcIssue = mkIssue(tr, { type: "technical-correction", status: "triaged", resolution: "persuasive" });
      expect(proposedAction(tr, tcIssue)?.code).toBe("will-fix");

      const applied = mkIssue(tr, { type: "change-request", status: "applied", resolution: "persuasive" });
      expect(preferredActions(tr, applied).map((m) => m.code)).toEqual(["publish"]);
    });
  }
});

describe("UP & HTA per-issue-type enforcement and Planner replay compatibility", () => {
  test("UP enforces Change Request vs Pro Forma transitions", () => {
    const up = mkTracker("UP", UTG);
    const crMoves = transitionsFrom(up, "content-check", "change-request").map((t) => t.code);
    expect(crMoves).toContain("to-consensus-review");
    expect(crMoves).not.toContain("to-qc-review");

    const pfMoves = transitionsFrom(up, "content-check", "pro-forma").map((t) => t.code);
    expect(pfMoves).toContain("to-qc-review");
    expect(pfMoves).not.toContain("to-consensus-review");

    const crFromConsensus = transitionsFrom(up, "consensus-review", "change-request").map((t) => t.code);
    expect(crFromConsensus).toContain("to-tabled");
    expect(crFromConsensus).toContain("to-meeting-needed");

    const pfFromConsensus = transitionsFrom(up, "consensus-review", "pro-forma").map((t) => t.code);
    expect(pfFromConsensus).not.toContain("to-tabled");
    expect(pfFromConsensus).not.toContain("to-meeting-needed");
  });

  test("HTA restricts Bug & New Feature to 4-state graph while Task keeps all 10 states", () => {
    const hta = mkTracker("HTA", HTA);
    for (const type of ["bug", "new-feature"]) {
      expect(transitionsFrom(hta, "submitted", type).map((t) => t.code)).toEqual(["to-in-progress"]);
      expect(transitionsFrom(hta, "in-progress", type).map((t) => t.code)).toEqual(["to-ready-for-review"]);
      expect(transitionsFrom(hta, "ready-for-review", type).map((t) => t.code)).toEqual(["to-complete"]);
    }
    const taskFromSubmitted = transitionsFrom(hta, "submitted", "task").map((t) => t.code);
    expect(taskFromSubmitted).toContain("to-in-progress");
    expect(taskFromSubmitted).toContain("to-triaged");
    expect(taskFromSubmitted).toContain("to-deferred");
  });

  test("Planner replays pre_applied, outstanding_negatives, and historically retyped FHIR & UP issues", () => {
    const people = { id: () => "alice", handle: (u: string) => u, fallback: "alice" };
    const fhirDoc = {
      key: "FHIR-99999", project: "FHIR", summary: "Retyped question", description: "Body",
      issue_type: "Question", status: "Published", resolution: "Persuasive", priority: "Medium",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-05T00:00:00Z", resolved_at: "2026-01-04T00:00:00Z",
      specification: ["FHIR-core"], pre_applied: "Yes", outstanding_negatives: "STU",
      changelog: {
        histories: [
          { id: "1", created: "2026-01-02T00:00:00Z", items: [{ field: "status", fromString: "Submitted", toString: "Triaged" }] },
          { id: "2", created: "2026-01-03T00:00:00Z", items: [{ field: "status", fromString: "Triaged", toString: "Resolved - change required" }, { field: "resolution", fromString: null, toString: "Persuasive" }] },
          { id: "3", created: "2026-01-04T00:00:00Z", items: [{ field: "status", fromString: "Resolved - change required", toString: "Applied" }] },
          { id: "4", created: "2026-01-05T00:00:00Z", items: [{ field: "status", fromString: "Applied", toString: "Published" }] },
        ],
      },
    };
    const facts = factsOf(fhirDoc, people, (s) => s ?? "");
    expect(facts.end.fields.preapplied).toEqual(["Yes"]);
    expect(facts.end.fields.outstandingnegatives).toEqual(["STU"]);
    const fhirPlan = planIssue(new Planner(FHIR_FEEDBACK, "tracker-fhir", "FHIR"), facts);
    expect(fhirPlan.problems).toEqual([]);

    const upDoc = {
      key: "UP-999", project: "UP", summary: "Retyped UP", description: "Body",
      issue_type: "Pro Forma", status: "Consensus Review", priority: "Medium",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-04T00:00:00Z",
      changelog: {
        histories: [
          { id: "1", created: "2026-01-02T00:00:00Z", items: [{ field: "status", fromString: "Environment Setup", toString: "Proposal Draft" }] },
          { id: "2", created: "2026-01-03T00:00:00Z", items: [{ field: "status", fromString: "Proposal Draft", toString: "Submitted" }] },
          { id: "3", created: "2026-01-04T00:00:00Z", items: [{ field: "status", fromString: "Submitted", toString: "Consensus Review" }] },
        ],
      },
    };
    const upPlan = planIssue(new Planner(UTG, "tracker-up", "UP"), factsOf(upDoc, people, (s) => s ?? ""));
    expect(upPlan.problems).toEqual([]);
  });
});

describe("Unified Task edit & decisions type-safety", () => {
  test("classifyTaskEdit reclassifies type against allowed tracker types and rejects unknown or incompatible types", () => {
    const tr = mkTracker("FHIR", FHIR_FEEDBACK);
    const task = {
      resourceType: "Task", id: "feedback", status: "accepted", intent: "order", priority: "urgent",
      identifier: [{ system: `${NS}/sid/issue-key`, value: "FHIR-10" }],
      code: { coding: [{ system: CS_ISSUE_TYPE, code: "question", display: "Question" }] },
      businessStatus: { coding: [{ system: CS_STATE, code: "triaged", display: "Triaged" }] },
      description: "Clarify element",
      extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/" + tr.id } }],
    };
    const retyped = { ...task, code: { coding: [{ system: CS_ISSUE_TYPE, code: "change-request", display: "Change Request" }] } };
    expect(classifyTaskEdit(task, retyped, tr).editedDetails).toBe(true);
    const unknown = { ...task, code: { coding: [{ system: CS_ISSUE_TYPE, code: "pro-forma" }] } };
    expect(() => classifyTaskEdit(task, unknown, tr)).toThrow(/not one of workflow/i);

    // Reclassifying an applied Change Request to Question must be rejected (supportsState guard)
    const appliedTask = {
      ...task,
      status: "completed",
      code: { coding: [{ system: CS_ISSUE_TYPE, code: "change-request", display: "Change Request" }] },
      businessStatus: { coding: [{ system: CS_STATE, code: "applied", display: "Applied" }] },
    };
    const appliedQuestion = {
      ...appliedTask,
      code: { coding: [{ system: CS_ISSUE_TYPE, code: "question", display: "Question" }] },
    };
    expect(() => classifyTaskEdit(appliedTask, appliedQuestion, tr)).toThrow(/does not support state/i);
  });

  test("supportedTransition checks structural validity; Community triage updates Task.code & answer-question writes statusReason", async () => {
    const tr = mkTracker("FHIR", FHIR_FEEDBACK);
    const rc = tOf(FHIR_FEEDBACK, "resolve-change");
    expect(supportedTransition(tr, rc)).toBe(true);
    expect(supportedTransition(tr, { ...rc, from: [] })).toBe(false);
    expect(supportedTransition(tr, { ...rc, to: "nonexistent" })).toBe(false);

    const basicTracker = trackerToBasic({ id: "tracker-fhir", key: "FHIR", name: "FHIR", counter: 1, workflow: FHIR_FEEDBACK.workflow.id, fieldSet: FHIR_FEEDBACK.fieldSet.id });
    const basicWf = workflowToBasic(FHIR_FEEDBACK.workflow);
    const basicFs = fieldSetToBasic(FHIR_FEEDBACK.fieldSet);
    const store = new Map<string, any>([
      [`Basic/${basicTracker.id}`, basicTracker],
      [`Basic/${basicWf.id}`, basicWf],
      [`Basic/${basicFs.id}`, basicFs],
      ["Practitioner/drew", { resourceType: "Practitioner", id: "drew", active: true }],
    ]);
    const task: any = {
      resourceType: "Task", id: "q1", meta: { versionId: "1", profile: [COMMUNITY.issue] },
      identifier: [{ system: `${NS}/sid/issue-key`, value: "FHIR-10" }],
      status: "requested", intent: "order", priority: "urgent",
      code: { coding: [{ system: CS_ISSUE_TYPE, code: "comment", display: "Comment" }] },
      businessStatus: { coding: [{ system: CS_STATE, code: "submitted", display: "Submitted" }] },
      description: "Needs triage",
      executionPeriod: { start: NOW },
      extension: [
        { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } },
        { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } },
      ],
    };
    store.set("Task/q1", task);
    const wf = workflowServer({
      authorizeCommunityDecision: async () => {},
      read: async (path) => {
        if (path.startsWith("Questionnaire?url=")) {
          const url = decodeURIComponent(path.slice("Questionnaire?url=".length).split("&")[0]);
          const q = FHIR_FEEDBACK.forms.find((f) => f.url === url);
          return { resourceType: "Bundle", entry: q ? [{ resource: q }] : [] };
        }
        return store.get(path);
      },
      readCached: async (path) => store.get(path),
      deny: (status, message) => Object.assign(new Error(message), { status }),
      send: async (writes) => new Response(JSON.stringify(writes.map((w) => w.resource)), { status: 200 }),
      practitionerName: async () => "Drew",
    });

    // Triage reclassifies Comment -> Question on Community Task
    const triagePop = await (await wf.populate("q1", { transition: "triage" }, { practitioner: "drew" })).json();
    const triageQ = triagePop.parameter.find((p: any) => p.name === "questionnaire").resource;
    const triageQr = responseFrom(triageQ, { type: "question", specification: "FHIR-core" }, { subject: { reference: "Task/q1" } });
    const [triagedTask] = await (await wf.transition("q1", { transition: "triage", questionnaireResponse: triageQr }, { practitioner: "drew" }, 'W/"1"')).json();
    expect(taskToIssue(triagedTask).type).toBe("question");
    expect(taskToIssue(triagedTask).status).toBe("triaged");

    // Answer question writes fixed statusReason without vote, and clears stale mismatched proposal rationale on $populate
    const triagedWithStaleProposal = {
      ...triagedTask,
      meta: { ...triagedTask.meta, versionId: "2" },
      statusReason: { coding: [{ system: `${NS}/CodeSystem/resolution`, code: "persuasive", display: "Persuasive" }] },
      extension: [
        ...triagedTask.extension,
        { url: EXT.issueField, extension: [{ url: "key", valueCode: "resolutiondescription" }, { url: "value", valueString: "Old persuasive rationale" }] },
      ],
    };
    store.set("Task/q1", triagedWithStaleProposal);
    const ansPop = await (await wf.populate("q1", { transition: "answer-question" }, { practitioner: "drew" })).json();
    const ansQ = ansPop.parameter.find((p: any) => p.name === "questionnaire").resource;
    const ansResp = ansPop.parameter.find((p: any) => p.name === "response").resource;
    expect(ansResp.item?.find((i: any) => i.linkId === "resolutiondescription")).toBeUndefined();
    const ansQr = responseFrom(ansQ, { resolutiondescription: "Answered clearly." }, { subject: { reference: "Task/q1" } });
    const [answeredTask] = await (await wf.transition("q1", { transition: "answer-question", questionnaireResponse: ansQr }, { practitioner: "drew" }, 'W/"2"')).json();
    expect(taskToIssue(answeredTask)).toMatchObject({ status: "resolved-no-change", resolution: "considered-question-answered" });
    expect(answeredTask.status).toBe("completed");
    expect(answeredTask.statusReason.coding[0].code).toBe("considered-question-answered");

    // Technical Correction defer-fix & will-fix also clear stale mismatched proposal rationale on $populate
    const tcTask = {
      ...triagedWithStaleProposal,
      id: "tc1",
      code: { coding: [{ system: CS_ISSUE_TYPE, code: "technical-correction", display: "Technical Correction" }] },
    };
    store.set("Task/tc1", tcTask);
    const deferPop = await (await wf.populate("tc1", { transition: "defer-fix" }, { practitioner: "drew" })).json();
    expect(deferPop.parameter.find((p: any) => p.name === "response").resource.item?.find((i: any) => i.linkId === "resolutiondescription")).toBeUndefined();
    const rejectPop = await (await wf.populate("tc1", { transition: "reject-fix" }, { practitioner: "drew" })).json();
    expect(rejectPop.parameter.find((p: any) => p.name === "response").resource.item?.find((i: any) => i.linkId === "resolutiondescription")).toBeUndefined();
  });
});
