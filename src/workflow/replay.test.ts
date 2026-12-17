import { describe, expect, test } from "bun:test";
import { backfillMeetingFields, stampDone, stampExt, currentMirrorMapping, Planner, endDiff, factsOf, parseVote, planIssue, simulate, taskIdOf, voteText, type People } from "./replay";
import { FHIR_FEEDBACK, HTA } from "./hl7";

const people: People = { id: (u) => (u?.username ? `jira-${u.username.toLowerCase()}` : undefined), handle: (u) => `jira-${u}`, fallback: "jira-unknown" };
const md = (s: string | null | undefined) => s ?? "";
const pl = new Planner(FHIR_FEEDBACK, "tracker-fhir", "FHIR");
const ctx = { spaceId: "fhiri", trackerId: "tracker-fhir", names: (id: string) => id.replace(/^jira-/, ""), issueIdOf: (k: string) => taskIdOf(k) };
const lloyd = { name: "Lloyd McKenzie", username: "lloyd" }, grahame = { name: "Grahame Grieve", username: "grahame" };
const base = {
  url: "https://jira.hl7.org/browse/FHIR-90001", project: "FHIR", summary: "Clarify Observation.value[x] cardinality", description: "It is unclear.",
  priority: "Medium", issue_type: "Change Request", created_at: "2025-01-10T10:00:00.000+0000", reporter: lloyd, creator: lloyd,
  specification: ["FHIR-core"], work_group: ["oo"], related_artifacts: ["FHIR-core-Observation"], comments: [],
};
const run = (doc: any) => {
  const f = factsOf(doc, people, md);
  const plan = planIssue(pl, f);
  return { f, plan, sim: simulate(pl, plan, ctx, "2026-12-12") };
};

describe("votes", () => {
  test("HL7's vote text parses into mover, seconder and counts", () => {
    expect(parseVote("Grahame Grieve/Gino Canessa: 12-0-0")).toEqual({ mover: "Grahame Grieve", seconder: "Gino Canessa", for: 12, against: 0, abstain: 0 });
    expect(parseVote("Melva/John: 8/0/0")?.for).toBe(8);
    expect(parseVote("9-0-0")).toBeUndefined();
    expect(voteText(parseVote("Javier Espina / Elliot Silver : 10-0-1")!)).toBe("Javier Espina / Elliot Silver: 10-0-1");
  });
});

describe("synthesised history (no changelog)", () => {
  test("Applied: Create, Triage, Resolve, Apply; the end state is Jira's, the raw vote text kept", () => {
    const { f, plan, sim } = run({
      ...base, key: "FHIR-90001", status: "Applied", status_category: "done", resolution: "Not Persuasive with Modification",
      updated_at: "2026-06-05T12:27:49.000+0000", resolved_at: "2026-03-16T19:59:20.000+0000",
      resolution_vote: "Grahame Grieve/Gino Canessa: 12-0-0", vote_date: "2026-03-16", resolution_description: "Will adjust the binding.",
      change_category: "Correction", change_impact: "Compatible, substantive", applied_for_version: ["R6"],
      comments: [{ author: grahame, created_at: "2025-02-01T09:00:00.000+0000", body: "We'll look at it." }],
    });
    expect(plan.steps.map((s) => s.transition ?? s.kind)).toEqual(["create", "comment", "triage", "resolve-change", "apply", "edit"]);
    expect(plan.steps.filter((s) => s.transition).every((s) => s.synthesised)).toBe(true);
    expect(sim.problems).toEqual([]);
    expect(endDiff(sim.result, f)).toEqual([]);
    expect(sim.result!.fields.resolutionvote).toEqual(["Grahame Grieve/Gino Canessa: 12-0-0"]);
    expect(sim.result!.fields.votefor).toEqual(["12"]);
    // Times increase and the resolving step is on the vote date.
    const times = plan.steps.filter((s) => s.kind !== "comment").map((s) => s.time);
    expect([...times].sort()).toEqual(times);
    expect(plan.steps.find((s) => s.transition === "resolve-change")!.time).toBe("2026-03-16T12:00:00.000Z");
    const prov = sim.resources.filter((r) => r.resourceType === "Provenance" && r.activity.coding[0].system.endsWith("/transition"));
    expect(prov.map((p) => p.activity.coding[0].code)).toEqual(["create", "triage", "resolve-change", "apply"]);
    expect(prov[2].reason[0].text).toBe("Resolve: change required by lloyd: Not Persuasive with Modification");
  });
  test("Withdrawn: one step from Submitted", () => {
    const { f, plan, sim } = run({ ...base, key: "FHIR-90002", status: "Resolved - No Change", resolution: "Retracted", updated_at: "2025-01-11T10:00:00.000+0000", resolved_at: "2025-01-11T10:00:00.000+0000" });
    expect(plan.steps.map((s) => s.transition ?? s.kind)).toEqual(["create", "withdraw", "edit"]);
    expect(endDiff(sim.result, f)).toEqual([]);
  });
  test("Duplicate links to the issue it duplicates and keeps the earlier disposition", () => {
    const { f, sim } = run({ ...base, key: "FHIR-90003", status: "Duplicate", resolution: "Persuasive", updated_at: "2025-03-01T10:00:00.000+0000", duplicate_of: { key: "FHIR-90001" } });
    expect(endDiff(sim.result, f)).toEqual([]);
    expect(sim.result!.links).toEqual([{ type: "duplicates", target: "jira-fhir-90001" }]);
  });
  test("A required item Jira did not require is waived and named", () => {
    const { f, sim } = run({ ...base, key: "FHIR-90004", status: "Published", resolution: "Persuasive", updated_at: "2025-06-01T10:00:00.000+0000", resolved_at: "2025-05-01T10:00:00.000+0000" });
    expect(endDiff(sim.result, f)).toEqual([]);
    const apply = sim.resources.find((r) => r.resourceType === "Provenance" && r.activity.coding[0].code === "apply");
    expect(apply.reason[0].text).toContain("imported without Applied for Version, which the source did not require");
  });
  test("A combination the workflow does not allow is reported, not forced", () => {
    const { plan } = run({ ...base, key: "FHIR-90005", status: "Deferred", resolution: "Persuasive", updated_at: "2025-06-01T10:00:00.000+0000" });
    expect(plan.problems).toEqual(["no allowed path Submitted -> Deferred (persuasive)"]);
  });
});

describe("changelog history", () => {
  test("only a verified field edit can waive the same-state edit diagnostic", () => {
    const status = "Resolved - change required";
    const { f, plan } = run({ ...base, key: "FHIR-90012", status, resolution: "Persuasive",
      updated_at: "2025-02-01T10:00:00.000Z", change_impact: "Non-substantive",
      changelog: { histories: [
        { id: "1", author: lloyd, created: "2025-01-31T10:00:00.000Z", items: [
          { field: "status", fromString: "Submitted", toString: status },
          { field: "resolution", fromString: null, toString: "Persuasive" }] },
        { id: "2", author: grahame, created: "2025-02-01T10:00:00.000Z", items: [
          { field: "Change Impact", fromString: null, toString: "Non-substantive" }] },
      ] },
    });
    expect(plan.problems).toEqual(["edited outside a step in " + status]);
    const accepted = planIssue(pl, f, {
      acceptFieldEdit: (entry, state) => state === "resolved-change-required" && entry.sourceId === "2",
    });
    expect(accepted.problems).toEqual([]);
    expect(accepted.steps).toEqual(plan.steps);
    f.history![1]!.resolution = "retracted";
    f.end.resolution = "retracted";
    expect(planIssue(pl, f, { acceptFieldEdit: () => true }).problems.length).toBeGreaterThan(0);
  });
  test("FHIR-29877 preserves the reopen when the next resolution edit starts empty", () => {
    const states = ["Submitted","Triaged","Duplicate","Resolved - change required","Triaged","Triaged","Resolved - change required","Applied","Published"];
    const histories = states.slice(1).map((toString,k)=>({
      created: "2025-02-0"+(k+1)+"T10:00:00.000+0000", author: lloyd,
      items: [{field:"status",fromString:states[k],toString},
        ...(k===1||k===4?[{field:"resolution",fromString:null,toString:k===1?"Duplicate":"Persuasive"}]:[])],
    }));
    const {plan,sim,f}=run({...base,key:"FHIR-29877",status:"Published",resolution:"Persuasive",updated_at:"2025-03-01T10:00:00.000+0000",changelog:{histories}});
    expect(plan.steps.map(s=>s.transition??s.kind)).toEqual(["create","triage","duplicate","unapply","reopen","propose","resolve-change","apply","publish","edit"]);
    expect(endDiff(sim.result,f)).toEqual([]);
  });
  test("reopen and re-vote: Triaged -> Resolved (Persuasive, vote A) -> reopened -> Resolved - No Change (Not Persuasive, vote B)", () => {
    const h = (created: string, author: any, items: any[]) => ({ created, author, items });
    const doc = {
      ...base, key: "FHIR-90010", status: "Resolved - No Change", resolution: "Not Persuasive", updated_at: "2025-05-01T10:00:00.000+0000", resolved_at: "2025-05-01T10:00:00.000+0000",
      resolution_vote: "Lloyd McKenzie/Grahame Grieve: 3-5-1", vote_date: "2025-05-01", resolution_description: "Out of scope for R6.",
      changelog: { histories: [
        h("2025-01-12T10:00:00.000+0000", grahame, [{ field: "status", fromString: "Submitted", toString: "Triaged" }]),
        h("2025-02-01T10:00:00.000+0000", grahame, [
          { field: "status", fromString: "Triaged", toString: "Resolved - change required" }, { field: "resolution", toString: "Persuasive" },
          { field: "Resolution Vote", toString: "Grahame Grieve/Lloyd McKenzie: 10-0-0" }, { field: "Vote Date", toString: "2025-02-01" },
          { field: "Change Category", toString: "Clarification" }, { field: "Change Impact", toString: "Non-substantive" }, { field: "Resolution Description", toString: "Will clarify." },
        ]),
        h("2025-04-01T10:00:00.000+0000", lloyd, [{ field: "status", fromString: "Resolved - change required", toString: "Triaged" }, { field: "resolution", fromString: "Persuasive", toString: null }, { field: "Resolution Vote", toString: null }, { field: "Vote Date", toString: null }]),
        h("2025-05-01T10:00:00.000+0000", grahame, [
          { field: "status", fromString: "Triaged", toString: "Resolved - No Change" }, { field: "resolution", toString: "Not Persuasive" },
          { field: "Resolution Vote", toString: "Lloyd McKenzie/Grahame Grieve: 3-5-1" }, { field: "Vote Date", toString: "2025-05-01" },
          { field: "Change Category", toString: null }, { field: "Change Impact", toString: null }, { field: "Resolution Description", toString: "Out of scope for R6." },
        ]),
      ] },
    };
    const { f, plan, sim } = run(doc);
    expect(plan.problems).toEqual([]);
    expect(plan.steps.filter((s) => s.transition).map((s) => [s.transition, s.who, s.synthesised ?? false])).toEqual([
      ["create", "jira-lloyd", false], ["triage", "jira-grahame", false], ["resolve-change", "jira-grahame", false], ["reopen", "jira-lloyd", false], ["resolve-no-change", "jira-grahame", false],
    ]);
    expect(sim.problems).toEqual([]);
    expect(endDiff(sim.result, f)).toEqual([]);
    const recs = sim.resources.filter((r) => r.resourceType === "QuestionnaireResponse");
    const voteOf = (qr: any) => qr.item.find((i: any) => i.linkId === "vote")?.item.find((i: any) => i.linkId === "resolutionvote")?.answer[0].valueString;
    expect(voteOf(recs[2])).toBe("Grahame Grieve/Lloyd McKenzie: 10-0-0"); // as minuted: the raw text is kept
    expect(voteOf(recs[4])).toBe("Lloyd McKenzie/Grahame Grieve: 3-5-1");
    expect(sim.result!.fields.changecategory).toBeUndefined();
    // Every record has its own time and author.
    expect(recs.map((r) => r.authored)).toEqual(["2025-01-10T10:00:00.000Z", "2025-01-12T10:00:00.000Z", "2025-02-01T10:00:00.000Z", "2025-04-01T10:00:00.000Z", "2025-05-01T10:00:00.000Z"]);
  });
  test("a move the workflow does not have is bridged by allowed steps and reported", () => {
    const doc = {
      ...base, key: "FHIR-90011", status: "Published", resolution: "Persuasive", updated_at: "2025-03-01T10:00:00.000+0000", resolved_at: "2025-03-01T10:00:00.000+0000",
      change_category: "Correction", change_impact: "Non-substantive", applied_for_version: ["R5"],
      changelog: { histories: [{ created: "2025-03-01T10:00:00.000+0000", author: grahame, items: [{ field: "status", fromString: "Submitted", toString: "Published" }, { field: "resolution", toString: "Persuasive" }] }] },
    };
    const { f, plan, sim } = run(doc);
    expect(plan.problems).toEqual(["not in the workflow: Submitted -> Published (persuasive)"]);
    expect(plan.steps.filter((s) => s.bridged).map((s) => s.transition)).toEqual(["triage", "resolve-change", "apply", "publish"]);
    expect(endDiff(sim.result, f)).toEqual([]);
  });
});

describe("restricted issues", () => {
  test("an issue with a Jira security level is recognised and never planned", () => {
    const { isRestricted } = require("./replay");
    expect(isRestricted({ fields: { security: { id: "10000", name: "HL7 Board" } } })).toBe(true);
    expect(isRestricted({ security_level: "Members" })).toBe(true);
    expect(isRestricted({ work_group: ["security"] })).toBe(false);
    expect(() => factsOf({ ...base, key: "FHIR-90099", status: "Submitted", updated_at: base.created_at, security: { id: "1", name: "Board" } }, people, md)).toThrow("restricted issues are never mirrored");
  });
});

describe("HTA", () => {
  test("Move to <state>", () => {
    const hpl = new Planner(HTA, "tracker-hta", "HTA");
    const f = factsOf({ ...base, url: undefined, key: "HTA-5", project: "HTA", issue_type: "Task", status: "Complete", resolution: "Done", updated_at: "2025-02-01T10:00:00.000+0000" }, people, md);
    const plan = planIssue(hpl, f);
    expect(plan.steps.filter((s) => s.transition).map((s) => s.transition)).toEqual(["create", "to-in-progress", "to-ready-for-review", "to-complete"]);
    expect(endDiff(simulate(hpl, plan, { ...ctx, trackerId: "tracker-hta" }, "2026-12-12").result, f)).toEqual([]);
  });
});

test("UP voter requirement keeps explicit No distinct from no answer", () => {
  const proposal = { ...base, key: "UP-1", project: "UP", status: "Consensus Review", updated_at: base.created_at };
  expect(factsOf(proposal, people, md).end.fields.osgvoterrequirementmet).toBeUndefined();
  expect(factsOf({ ...proposal, osg_voter_requirement_met: ["No"] }, people, md).end.fields.osgvoterrequirementmet).toEqual(["No"]);
});

test("meeting preparation fields retain multiple labels and requester display names through replay", () => {
  const { sim } = run({
    ...base, key: "FHIR-90001", status: "Submitted", updated_at: base.created_at,
    scheduling: ["week-1", "q2"], in_person_requested_by: [lloyd, grahame],
  });
  expect(sim.problems).toEqual([]);
  expect(sim.result!.fields.scheduling).toEqual(["week-1", "q2"]);
  expect(sim.result!.fields.requestinperson).toEqual([lloyd.name, grahame.name]);
});

test("preserving refresh only rebuilds v3 Tasks with current values in the added fields", () => {
  expect(currentMirrorMapping("mirror-jira v3", base)).toBeTrue();
  expect(currentMirrorMapping("mirror-jira v3", { ...base, scheduling: ["q1"] })).toBeFalse();
  expect(currentMirrorMapping("mirror-jira v3", { ...base, in_person_requested_by: [lloyd] })).toBeFalse();
  const cleared = { ...base, changelog: { histories: [{ items: [{ field: "Request in-person", to: null }] }] } };
  expect(currentMirrorMapping("mirror-jira v3", cleared)).toBeTrue();
  expect(currentMirrorMapping("mirror-jira v4", cleared)).toBeTrue();
  expect(currentMirrorMapping("mirror-jira v4 (links pending)", base)).toBeFalse();
});

test("the v3 field backfill leaves the Task source and modification history alone", () => {
  const doc = { ...base, key: "FHIR-90001", status: "Submitted", updated_at: base.created_at };
  const { sim, f } = run(doc);
  const old = structuredClone(sim.task);
  old.meta = { versionId: "7" };
  const source = stampExt(f, "2025-01-11", "mirror-jira v3");
  old.extension = [...old.extension.filter((e: any) => e.url !== source.url), source];
  const current = factsOf({ ...doc, scheduling: ["q2"], in_person_requested_by: [lloyd] }, people, md);
  const next = backfillMeetingFields(old, current, "2026-12-12");
  expect(next.meta.versionId).toEqual("7");
  expect(next.lastModified).toEqual(old.lastModified);
  expect(stampDone(next, current)).toBeTrue();
  expect(JSON.stringify(next.extension)).toContain("2025-01-11");
  expect(JSON.stringify(next.extension)).toContain("q2");
  expect(JSON.stringify(next.extension)).toContain(lloyd.name);
  expect(stampDone(old, current)).toBeFalse();
  expect(() => backfillMeetingFields(old, { ...current, updated: "2026-12-11" }, "2026-12-12")).toThrow();
  expect(() => backfillMeetingFields(next, current, "2026-12-12")).toThrow();
});
