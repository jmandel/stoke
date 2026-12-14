import { describe, expect, test } from "bun:test";
import { issueToTask, joinTracker, type Issue } from "../model";
import { buildItems, populateState, responseFrom } from "../forms/model";
import { applyTransition, checkResponse } from "./engine";
import { FHIR_FEEDBACK } from "./hl7";

const NOW = "2027-01-12T10:00:00Z";
const ftr = joinTracker({ id: "tracker-fhir", key: "FHIR", name: "FHIR", counter: 9, workflow: FHIR_FEEDBACK.workflow.id, fieldSet: FHIR_FEEDBACK.fieldSet.id }, FHIR_FEEDBACK.workflow, FHIR_FEEDBACK.fieldSet);
const fq = (code: string) => FHIR_FEEDBACK.forms.find((q) => q.id === `wf-fhir-feedback-${code}`)!;
const ft = (code: string) => FHIR_FEEDBACK.workflow.transitions.find((t) => t.code === code)!;
const triaged: Issue = {
  id: "jira-fhir-55151", key: "FHIR-55151", tracker: "tracker-fhir", space: "fhiri", summary: "CapabilityStatement.fhirVersion has no escape valve", description: "", type: "change-request", status: "triaged", done: false,
  priority: "urgent", labels: [], links: [], created: NOW, updated: NOW,
  fields: { workgroup: ["FHIR Infrastructure"], specification: ["FHIR-core"], votemover: ["Grahame Grieve"], voteseconder: ["Gino Canessa"], votefor: ["12"], voteagainst: ["0"], voteabstain: ["0"], votedate: ["2026-03-16"] },
};
const vote = { votemover: "Javier Espina", voteseconder: "Elliot Silver", votefor: 10, voteagainst: 0, voteabstain: 1, votedate: "2026-06-01" };

describe("FHIR specification feedback", () => {
  test("Resolving again never signs a new response with the previous vote",()=>{
    const state=populateState(fq("resolve-change"),{issue:issueToTask(triaged,ftr)});
    for(const key of ["votemover","voteseconder","votefor","voteagainst","voteabstain","resolutionvote","votedate"])
      expect(state.answers["vote#0/"+key]?.length??0).toBe(0);
  });
  test("Before a resolution is chosen the optional Resolution Description is shown, pre-filled", () => {
    const issue = { ...triaged, fields: { ...triaged.fields, resolutiondescription: ["Kept from before"] } };
    const s = populateState(fq("resolve-no-change"), { issue: issueToTask(issue, ftr) });
    const items = buildItems(fq("resolve-no-change"), s).map((i) => i.linkId);
    expect(items).toContain("resolutiondescription");
    expect(items).not.toContain("resolutiondescription-required");
  });
  test("Triage pre-fills work group and specification", () => {
    const s = populateState(fq("triage"), { issue: issueToTask(triaged, ftr) });
    expect(s.answers.workgroup).toEqual([{ valueString: "FHIR Infrastructure" }]);
    expect(s.answers.specification).toEqual([{ valueString: "FHIR-core" }]);
  });
  test("Resolution Description is required only for the Not Persuasive kinds", () => {
    const q = fq("resolve-change");
    const np = responseFrom(q, { resolution: "not-persuasive-with-modification", changecategory: "Correction", changeimpact: "Non-substantive", vote });
    expect(checkResponse(q, np, {}).errors.map((e) => e.message)).toEqual(["“Resolution Description” is required"]);
    const p = responseFrom(q, { resolution: "persuasive", changecategory: "Correction", changeimpact: "Non-substantive", vote });
    expect(checkResponse(q, p, {}).errors).toEqual([]);
  });
  test("Resolve extracts disposition, impact and the vote; Reopen clears resolution and vote", () => {
    const q = fq("resolve-change");
    const qr = responseFrom(q, { resolution: "persuasive-with-modification", resolutiondescription: "Accept with changes", changecategory: "Enhancement", changeimpact: "Non-compatible", appliedforversion: "R6", vote });
    const r = applyTransition({ tracker: ftr, transition: ft("resolve-change"), q, qr, issue: triaged, ctx: { issue: issueToTask(triaged, ftr) }, who: "lloyd", now: NOW });
    expect(r.errors).toEqual([]);
    expect(r.issue.status).toBe("resolved-change-required");
    expect(r.issue.resolution).toBe("persuasive-with-modification");
    expect(r.issue.done).toBe(false);
    expect(r.issue.fields).toMatchObject({
      resolutiondescription: ["Accept with changes"], changecategory: ["Enhancement"], changeimpact: ["Non-compatible"], appliedforversion: ["R6"],
      votemover: ["Javier Espina"], votefor: ["10"], voteabstain: ["1"], resolutionvote: ["Javier Espina / Elliot Silver: 10-0-1"], votedate: ["2026-06-01"], workgroup: ["FHIR Infrastructure"],
    });
    const back = applyTransition({ tracker: ftr, transition: ft("reopen"), q: fq("reopen"), qr: responseFrom(fq("reopen"), { note: "Re-vote", vote: { ...vote, votefor: 22 } }), issue: r.issue, ctx: {}, now: NOW });
    expect(back.errors).toEqual([]);
    expect(back.issue.status).toBe("triaged");
    expect(back.issue.resolution).toBeUndefined();
    expect(back.issue.fields.votemover).toBeUndefined();
    expect(back.issue.fields).toEqual({workgroup: ["FHIR Infrastructure"], specification: ["FHIR-core"]});
    expect(r.issue.fields.votefor).toEqual(["10"]);
    const next = fq("resolve-no-change");
    const revote = applyTransition({tracker:ftr,transition:ft("resolve-no-change"),q:next,
      qr:responseFrom(next,{resolution:"not-persuasive","resolutiondescription-required":"Reconsidered",vote:{...vote,votefor:27}}),
      issue:back.issue,ctx:{issue:issueToTask(back.issue,ftr)},now:NOW});
    expect(revote.errors).toEqual([]);
    expect(revote.issue.fields.votefor).toEqual(["27"]);
    expect(revote.issue.status).toBe("resolved-no-change");
  });
  test("both resolved states require reopening before a different disposition", () => {
    for(const status of ["resolved-change-required","resolved-no-change"]) {
      expect(ftr.transitions.filter(t=>t.from.includes(status)).map(t=>t.code)).toEqual(
        status==="resolved-change-required" ? ["apply","reopen"] : ["reopen"]);
    }
  });
  test("Resolve no change: no category or impact asked; Not Persuasive needs its description", () => {
    const q = fq("resolve-no-change");
    const qr = responseFrom(q, { resolution: "not-persuasive", "resolutiondescription-required": "Out of scope", vote });
    const r = applyTransition({ tracker: ftr, transition: ft("resolve-no-change"), q, qr, issue: triaged, ctx: {}, now: NOW });
    expect(r.errors).toEqual([]);
    expect(r.issue).toMatchObject({ status: "resolved-no-change", done: true, resolution: "not-persuasive" });
    expect(r.issue.fields.resolutiondescription).toEqual(["Out of scope"]);
    expect(issueToTask(r.issue, ftr).status).toBe("cancelled");
  });
  test("every form's expressions parse and every transition names known states", () => {
    const states = new Set(FHIR_FEEDBACK.workflow.states.map((s) => s.code));
    for (const t of FHIR_FEEDBACK.workflow.transitions) {
      expect(states.has(t.to)).toBe(true);
      for (const f of t.from) expect(f === "*" || states.has(f)).toBe(true);
      populateState(fq(t.code), { issue: issueToTask(triaged, ftr) });
    }
  });
});
