import { expect, test } from "bun:test";
import { responseFrom } from "../forms/model";
import { decisionFixtures } from "../engine/decisions";
import { COMMUNITY, EXT, fieldExtension, taskToIssue } from "../model";
import { workflowServer, type WfDeps } from "./server";

const person = { practitioner: "drew", method: "picked" };
const action = { transition: "resolve-change" };

async function fixture(authorizeCommunityDecision?: WfDeps["authorizeCommunityDecision"],
  readPublicDuplicate?: WfDeps["readPublicDuplicate"]) {
  const { seed, submissions } = await decisionFixtures();
  const task = seed.find((r) => r.resourceType === "Task");
  task.extension = task.extension.filter((e: any) => e.url !== EXT.issueSpace && e.url !== EXT.issueField);
  task.extension.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } });
  task.owner = { reference: "Practitioner/sam" };
  const answer = submissions.change.bundle.entry[1].resource;
  const reads: string[] = [];
  const read = async (path: string) => {
    reads.push(path);
    if (path.startsWith("Group/")) throw Error("Unexpected space lookup");
    if (path.startsWith("QuestionnaireResponse?")) return { entry: [] };
    if (path.startsWith("Questionnaire?")) {
      const url = new URLSearchParams(path.split("?")[1]).get("url");
      return { entry: seed.filter((r) => r.url === url).map(resource => ({ resource })) };
    }
    return seed.find((r) => r.resourceType + "/" + r.id === path);
  };
  const wf = workflowServer({
    read, readCached: read, authorizeCommunityDecision, readPublicDuplicate,
    deny: (status, msg) => Object.assign(Error(msg), { status }),
    practitionerName: async () => "Drew",
    send: async (writes) => Response.json(writes.map(w => w.resource)),
  });
  const submit = (qr = answer, actor = person) =>
    wf.transition(task.id, { ...action, questionnaireResponse: qr }, actor, 'W/"1"');
  return { task, answer, reads, wf, submit, seed };
}

test("Community decisions authorize the stored Task on population, prior notes and submission", async () => {
  const calls: any[] = [];
  const { wf, task, submit } = await fixture(async (current, code) => {
    calls.push([current, code]);
  });
  const params = await (await wf.populate(task.id, action, person)).json();
  const initial = params.parameter.find((p: any) => p.name === "response").resource;
  expect(initial.subject.reference).toBe("Task/feedback");
  await wf.populate(task.id, { ...action, previousOnly: true }, person);
  const [updated, record] = await (await submit()).json();
  expect(calls).toHaveLength(3);
  for (const [stored, code] of calls) {
    expect(stored).toBe(task);
    expect(code).toBe(action.transition);
  }
  expect(taskToIssue(updated)).toMatchObject({
    key: "FHIR-1", tracker: "tracker-fhir", assignee: "sam", placement: { responsibleUnit: "pc" },
    status: "resolved-change-required", resolution: "persuasive",
  });
  expect(record.questionnaire).toBe(initial.questionnaire);
  expect(record.subject).toEqual(initial.subject);
  expect(record.author.reference).toBe("Practitioner/drew");
});

test("a Community resolution preserves the full Task outside the decision", async () => {
  const { task, submit } = await fixture(async () => {});
  task.language = "en";
  task.meta.tag = [{ system: "urn:test", code: "review" }];
  task.meta.security = [{ system: "urn:test", code: "restricted" }];
  task.owner.display = "Sam Park";
  task.owner.identifier = { system: "urn:person", value: "sam-id" };
  task.identifier.unshift({ system: "urn:import", value: "jira-id", use: "secondary" });
  task.note.push({ text: "Second note", authorString: "Imported" });
  task.executionPeriod.id = "preserved";
  task.extension.find((e: any) => e.url === COMMUNITY.responsibleUnit).valueReference.display = "Patient Care";
  const retained = [
    { ...fieldExtension({ key: "specification", type: "choice" }, "FHIR-core"), id: "original" },
    { ...fieldExtension({ key: "changecategory", type: "choice" }, "Correction"), id: "unchanged" },
  ];
  task.extension.push(...retained);
  const expected = structuredClone(task);
  task.extension.push(fieldExtension({ key: "resolutiondescription", type: "markdown" }, "Superseded"));
  const [updated] = await (await submit()).json();
  const { extension, status, businessStatus, lastModified, ...rest } = expected;
  expect(updated).toMatchObject(rest);
  expect(updated.extension.slice(0, extension.length)).toEqual(extension);
  expect(updated.status).toBe("in-progress");
  expect(taskToIssue(updated)).toMatchObject({
    modifiedBy: "drew",
    fields: { resolutiondescription: ["Include a time zone."], votefor: ["7"], changecategory: ["Correction"] },
  });
});

test("no trusted decision check or an explicit denial blocks every path before any related read", async () => {
  for (const authorize of [undefined, async () => { throw Object.assign(Error("Denied"), { status: 403 }); }]) {
    const { wf, task, reads, submit } = await fixture(authorize);
    for (const previousOnly of [true, false])
      await expect(wf.populate(task.id, { ...action, previousOnly }, person)).rejects.toMatchObject({ status: 403 });
    await expect(submit()).rejects.toMatchObject({ status: 403 });
    expect(reads).toEqual(Array(3).fill("Task/feedback"));
  }
});

test("other actions, aliases and import do not share decision authority", async () => {
  const { wf, task, submit, answer } = await fixture(async () => { throw Error("Unexpected authorization"); });
  for (const transition of ["update", "resolve", "Resolve: no change", "Resolve: change required"]) {
    await expect(wf.populate(task.id, { transition }, person)).rejects.toMatchObject({ status: 403 });
    await expect(wf.transition(task.id, { transition, questionnaireResponse: answer }, person)).rejects.toMatchObject({ status: 403 });
  }
  await expect(submit(answer, { ...person, method: "import" })).rejects.toMatchObject({ status: 403 });
});

test("malformed or mixed placements cannot fall back to legacy authority", async () => {
  const { wf, task, submit } = await fixture(async () => { throw Error("Unexpected authorization"); });
  const original = task.extension;
  for (const extension of [
    [...original, { url: EXT.issueSpace, valueReference: { reference: "Group/community" } }],
    [...original, original.at(-1)],
    [...original.slice(0, -1), { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Group/pc" } }],
  ]) {
    task.extension = extension;
    await expect(wf.populate(task.id, action, person)).rejects.toMatchObject({ status: 422 });
    await expect(submit()).rejects.toMatchObject({ status: 422 });
  }
});

test("a changed form cannot authorize another field through resolve-change", async () => {
  const { wf, task, answer, seed, submit } = await fixture(async () => {});
  const form = seed.find(q => q.url === answer.questionnaire.split("|")[0]);
  form.item.push({
    linkId: "assign", type: "reference",
    definition: form.item.find((item: any) => item.linkId === "resolution").definition.replace("Task.statusReason", "Task.owner"),
  });
  await expect(wf.populate(task.id, action, person)).rejects.toMatchObject({ status: 422 });
  await expect(submit()).rejects.toMatchObject({ status: 422 });
});

test("a decision requires the exact version, completed status and matching subject", async () => {
  const { answer, submit } = await fixture(async () => {});
  const url = answer.questionnaire.split("|")[0];
  for (const invalid of [
    { questionnaire: url }, { questionnaire: answer.questionnaire + "|extra" },
    { status: "in-progress" }, { subject: undefined }, { subject: { reference: "Task/other" } },
  ]) await expect(submit({ ...answer, ...invalid })).rejects.toMatchObject({ status: 422 });
  await expect(submit({ ...answer, questionnaire: url + "|99" })).rejects.toMatchObject({ status: 409 });
});

test("no-change uses its own form and closes the execution period without changing placement or ownership", async () => {
  const transition = "resolve-no-change";
  const { wf, task, answer } = await fixture(async (_, code) => { expect(code).toBe(transition); });
  task.executionPeriod.id = "original";
  const params = await (await wf.populate(task.id, { transition }, person)).json();
  const q = params.parameter.find((p: any) => p.name === "questionnaire").resource;
  const submit = (questionnaireResponse: any) =>
    wf.transition(task.id, { transition, questionnaireResponse }, person, 'W/"1"');
  await expect(submit(answer)).rejects.toMatchObject({ status: 422 });
  for (const [resolution, status] of [["not-persuasive", "cancelled"], ["considered-question-answered", "completed"]]) {
    const response = responseFrom(q, {
      resolution,
      ...(resolution === "not-persuasive" && { "resolutiondescription-required": "Already specified" }),
      vote: { votedate: "2026-11-02", votemover: "Sam", voteseconder: "Drew", votefor: 7, voteagainst: 1, voteabstain: 0 },
    }, { subject: { reference: "Task/feedback" } });
    const [updated, record] = await (await submit(response)).json();
    expect(updated.status).toBe(status);
    expect(updated.executionPeriod).toEqual({ ...task.executionPeriod, end: updated.lastModified });
    expect(updated.owner).toEqual(task.owner);
    expect(updated.identifier).toEqual(task.identifier);
    expect(taskToIssue(updated)).toMatchObject({ status: "resolved-no-change", resolution, placement: { responsibleUnit: "pc" } });
    expect(record.questionnaire).toBe(q.url + "|" + q.version);
    expect(record.author.reference).toBe("Practitioner/drew");
  }
});

test("a modified no-change form cannot authorize a persuasive disposition", async () => {
  const { wf, task, seed } = await fixture(async () => {});
  const transition = "resolve-no-change";
  const form = seed.find(q => q.url?.endsWith("-" + transition));
  form.item.find((i: any) => i.linkId === "resolution").answerOption.push({ valueCoding: { code: "persuasive" } });
  const questionnaireResponse = responseFrom(form, {
    resolution: "persuasive",
    vote: { votedate: "2026-11-02", votemover: "Sam", voteseconder: "Drew", votefor: 7, voteagainst: 1, voteabstain: 0 },
  }, { subject: { reference: "Task/feedback" } });
  await expect(wf.transition(task.id, { transition, questionnaireResponse }, person, 'W/"1"'))
    .rejects.toMatchObject({ status: 422, message: "Invalid Community disposition" });
});

test("a triage form cannot replace a group, assign an owner or record a disposition", async () => {
  const { wf, task, seed } = await fixture(async () => {});
  task.status = "requested";
  task.businessStatus.coding[0].code = "submitted";
  const transition = "triage";
  const form = seed.find(q => q.url?.endsWith("-" + transition));
  const params = await (await wf.populate(task.id, { transition }, person)).json();
  const q = params.parameter.find((p: any) => p.name === "questionnaire").resource;
  expect(q.url).toBe(form.url + "/tracker/tracker-fhir/community-triage");
  expect(q.version).toBe(form.version);
  expect(JSON.stringify(q)).not.toContain('"workgroup"');
  const submit = (questionnaireResponse: any) =>
    wf.transition(task.id, { transition, questionnaireResponse }, person, 'W/"1"');
  const old = responseFrom(form, { workgroup: "Patient Care", specification: ["FHIR-core"] }, {
    subject: { reference: "Task/feedback" },
  });
  await expect(submit(old)).rejects.toMatchObject({ status: 422 });
  const forged = { ...old, questionnaire: q.url + "|" + q.version };
  expect((await submit(forged)).ok).toBe(false);
  const resolution = seed.find(x => x.url?.endsWith("-resolve-change")).item.find((i: any) => i.linkId === "resolution");
  form.item.push(resolution);
  await expect(wf.populate(task.id, { transition }, person)).rejects.toMatchObject({ status: 422 });
});

test("requesting input cannot clear issue fields or omit the required question", async () => {
  const { wf, task, seed } = await fixture(async () => {});
  const transition = "request-input";
  const form = seed.find(q => q.url?.endsWith("-" + transition));
  const question = form.item.find((i: any) => i.linkId === "note");
  question.required = false;
  await expect(wf.populate(task.id, { transition }, person)).rejects.toMatchObject({ status: 422 });
  question.required = true;
  form.item.push(seed.find(x => x.url?.endsWith("-triage")).item.find((i: any) => i.linkId === "specification"));
  await expect(wf.populate(task.id, { transition }, person)).rejects.toMatchObject({ status: 422 });
});

test("implementation requires an unambiguous recorded decision for a change", async () => {
  const { wf, task, submit, seed } = await fixture(async () => {});
  const apply = () => wf.populate(task.id, { transition: "apply" }, person);
  await expect(apply()).rejects.toMatchObject({ status: 409 });
  const [resolved] = await (await submit()).json();
  const reason = resolved.statusReason.coding[0];
  for (const coding of [[], [reason, reason], [{ ...reason, code: "not-persuasive" }]]) {
    Object.assign(task, resolved, { statusReason: { coding } });
    if (!coding.length) delete task.statusReason;
    await expect(apply()).rejects.toMatchObject({ status: 409 });
  }
  Object.assign(task, resolved);
  for (const code of ["persuasive-with-modification", "not-persuasive-with-modification"]) {
    task.statusReason.coding[0].code = code;
    expect((await apply()).ok).toBe(true);
  }
  const form = seed.find(q => q.url?.endsWith("-apply"));
  form.item.find((i: any) => i.linkId === "appliedforversion").required = false;
  await expect(apply()).rejects.toMatchObject({ status: 422 });
});

test("Publish requires a completed application with recorded versions and a read-only form", async () => {
  const { wf, task, submit, seed } = await fixture(async () => {});
  const publish = () => wf.populate(task.id, { transition: "publish" }, person);
  const [resolved] = await (await submit()).json();
  Object.assign(task, resolved, { status: "completed" });
  task.businessStatus.coding[0].code = "applied";
  task.executionPeriod.end = task.lastModified;
  await expect(publish()).rejects.toMatchObject({ status: 409 });
  task.extension.push(fieldExtension({ key: "appliedforversion", type: "choice" }, "R6"));
  expect((await publish()).ok).toBe(true);
  const form = seed.find(q => q.url?.endsWith("-publish"));
  form.item.find((i: any) => i.linkId === "appliedforversion").readOnly = false;
  await expect(publish()).rejects.toMatchObject({ status: 422 });
});

test("proposal forms cannot collect or record a vote, even with a changed Questionnaire", async () => {
  const { wf, task, seed, answer } = await fixture(async () => {});
  const transition = "propose";
  const form = seed.find(q => q.url?.endsWith("-propose"));
  const qr = responseFrom(form, {
    resolution: "persuasive", resolutiondescription: "Proposed example.",
  }, { subject: { reference: "Task/" + task.id } });
  const submit = (questionnaireResponse: any) =>
    wf.transition(task.id, { transition, questionnaireResponse }, person, 'W/"1"');
  const vote = answer.item.find((i: any) => i.linkId === "vote");
  expect(vote).toBeDefined();
  expect((await submit({ ...qr, item: [...qr.item!, vote] })).status).toBe(422);
  const [issue, record] = await (await submit(qr)).json();
  expect(issue.status).toBe(task.status);
  expect(issue.businessStatus).toEqual(task.businessStatus);
  expect(issue.executionPeriod).toEqual(task.executionPeriod);
  expect(taskToIssue(issue).fields).toEqual({ resolutiondescription: ["Proposed example."] });
  expect(record.item.some((i: any) => i.linkId === "vote")).toBe(false);
  expect(record.extension.find((e: any) => e.url === EXT.transitionRecord).extension).toContainEqual({ url: "code", valueCode: transition });
  Object.assign(task, issue);
  const prefill = async (transition: string) => {
    const body = await (await wf.populate(task.id, { transition }, person)).json();
    return body.parameter.find((p: any) => p.name === "response").resource.item;
  };
  expect(JSON.stringify(await prefill("resolve-change"))).toContain("Proposed example.");
  expect(JSON.stringify(await prefill("resolve-no-change"))).not.toContain("Proposed example.");
  form.item.push({ type: "integer", linkId: "votefor", text: "For" });
  await expect(wf.populate(task.id, { transition }, person)).rejects.toMatchObject({ status: 422 });
  await expect(submit(qr)).rejects.toMatchObject({ status: 422 });
});

test("a proposal cannot silently triage, answer, reopen or repurpose existing vote evidence", async () => {
  const { wf, task } = await fixture(async () => {});
  const forms = ["propose-submitted", "propose", "propose-waiting"];
  for (const [status, code, expected] of [
    ["requested", "submitted", "propose-submitted"],
    ["accepted", "triaged", "propose"],
    ["on-hold", "waiting-for-input", "propose-waiting"],
    ["completed", "resolved-no-change", ""],
  ]) {
    task.status = status;
    task.businessStatus.coding[0].code = code;
    for (const transition of forms) {
      const pending = wf.populate(task.id, { transition }, person);
      if (transition === expected) expect((await pending).ok).toBe(true);
      else await expect(pending).rejects.toMatchObject({ status: 409 });
    }
  }
  task.businessStatus.coding[0].code = "triaged";
  const propose = () => wf.populate(task.id, { transition: "propose" }, person);
  await expect(propose()).rejects.toMatchObject({ status: 409 });
  task.status = "accepted";
  task.extension.push(fieldExtension({ key: "votefor", type: "number" }, "7"));
  await expect(propose()).rejects.toMatchObject({ status: 409 });
});

test("duplicate links require one canonical public Task and reject self, aliases and chains", async () => {
  let target: any;
  const { wf, task, seed, reads } = await fixture(async () => {}, async ref =>
    ref === "Task/other" ? target : undefined);
  const transition = "duplicate";
  const params = await (await wf.populate(task.id, { transition }, person)).json();
  const q = params.parameter.find((p: any) => p.name === "questionnaire").resource;
  expect(q.url).toEndWith("/tracker/tracker-fhir/community-duplicate");
  const submit = (valueReference: any) =>
    wf.transition(task.id, {
      transition, questionnaireResponse: responseFrom(q, { resolution: "duplicate", duplicateof: { valueReference } },
        { subject: { reference: "Task/" + task.id } }),
    }, person, 'W/"1"');
  const ref = { reference: "Task/other" };
  target = structuredClone(task);
  target.id = "other";
  for (const invalid of [ref, { reference: "Task/feedback" }, { reference: "Practitioner/drew" },
    { display: "FHIR-1" }, { reference: "Task/other", display: "FHIR-1" }])
    await expect(submit(invalid)).rejects.toMatchObject({ status: 422 });
  expect(reads.some(path => path.startsWith("Task?"))).toBe(false);
  target.identifier[0].value = "FHIR-2";
  const [linked] = await (await submit(ref)).json();
  expect(taskToIssue(linked).links).toEqual([{ type: "duplicates", target: "other" }]);
  target.extension.push(linked.extension.find((e: any) => e.url === EXT.link));
  await expect(submit(ref)).rejects.toMatchObject({ status: 422 });
  target.extension.pop();
  target.businessStatus.coding[0].code = "duplicate";
  await expect(submit(ref)).rejects.toMatchObject({ status: 422 });
  const source = seed.find(r => r.url?.endsWith("-duplicate"));
  source.item[0].required = false;
  await expect(wf.populate(task.id, { transition }, person)).rejects.toMatchObject({ status: 422 });
});

test("projected exceptions cannot cross outcomes or replace an existing vote", async () => {
  const { wf, task, seed } = await fixture(async () => {});
  const form = async (transition: string) => {
    const params = await (await wf.populate(task.id, { transition }, person)).json();
    return params.parameter.find((p: any) => p.name === "questionnaire").resource;
  };
  const submit = (transition: string, q: any, fields: any) => wf.transition(task.id, {
    transition, questionnaireResponse: responseFrom(q, fields, { subject: { reference: "Task/" + task.id } }),
  }, person, 'W/"1"');
  const withdraw = await form("withdraw");
  const defer = await form("defer");
  expect(defer.item[0].answerOption.map((o: any) => o.valueCoding.code)).toEqual(["considered-for-future-use"]);
  const wrong = await submit("defer", defer, { resolution: { valueCoding: { code: "retracted" } } });
  expect(wrong.status).toBe(422);
  await expect(submit("withdraw", seed.find(r => r.url?.endsWith("-withdraw")), { note: "Reason" }))
    .rejects.toMatchObject({ status: 422 });
  await expect(submit("withdraw", withdraw, { note: "   " })).rejects.toMatchObject({ status: 422 });
  task.extension.push(fieldExtension({ key: "votefor", type: "number" }, "11"));
  for (const action of ["defer", "withdraw", "duplicate"])
    await expect(form(action)).rejects.toMatchObject({ status: 409 });
});

test("a published correction requires a real change with a reason and no replacement vote", async () => {
  const { wf, task, submit, answer } = await fixture(async () => {});
  const [resolved] = await (await submit()).json();
  Object.assign(task, resolved, { status: "completed" });
  task.businessStatus.coding[0].code = "published";
  task.executionPeriod.end = task.lastModified;
  task.extension.push(fieldExtension({ key: "appliedforversion", type: "choice" }, "R6"));
  const transition = "published-resolution";
  const params = await (await wf.populate(task.id, { transition }, person)).json();
  const form = params.parameter.find((p: any) => p.name === "questionnaire").resource;
  const correct = (fields: any, injectVote = false) => {
    const qr = responseFrom(form, fields, { subject: { reference: "Task/" + task.id } });
    if (injectVote) qr.item!.push(answer.item.find((i: any) => i.linkId === "vote"));
    return wf.transition(task.id, { transition, questionnaireResponse: qr }, person, 'W/"1"');
  };
  const next = { resolution: "persuasive-with-modification", note: "As recorded." };
  await expect(correct({ ...next, resolution: "persuasive" })).rejects.toMatchObject({ status: 422 });
  expect((await correct({ resolution: next.resolution })).status).toBe(422);
  expect((await correct({ ...next, resolution: { valueCoding: { code: "duplicate" } } })).status).toBe(422);
  await expect(correct({ ...next, resolution: {
    valueCoding: { code: next.resolution, display: "Not Persuasive" },
  } })).rejects.toMatchObject({ status: 422 });
  expect((await correct(next, true)).status).toBe(422);
  const [updated] = await (await correct(next)).json();
  expect(taskToIssue(updated).fields).toEqual({ appliedforversion: ["R6"] });
  expect(taskToIssue(task).fields.votefor).toEqual(["7"]);
});

test("triage assigns one currently permitted group on an unassigned submission and records the answer", async () => {
  const pc = { reference: "Organization/pc", display: "Patient Care" };
  let choices = [pc];
  const { wf, task } = await fixture(async () => choices);
  task.extension = task.extension.filter((e: any) => e.url !== COMMUNITY.responsibleUnit);
  task.status = "requested";
  task.businessStatus.coding[0].code = "submitted";
  const transition = "triage";
  const params = await (await wf.populate(task.id, { transition }, person)).json();
  const q = params.parameter.find((p: any) => p.name === "questionnaire").resource;
  expect(q.url).toEndWith("/community-triage-assignment");
  expect(q.item[0]).toMatchObject({
    linkId: "responsible-unit", required: true, type: "reference", answerOption: [{ valueReference: pc }],
  });
  const response = responseFrom(q, { specification: ["FHIR-core"] }, { subject: { reference: "Task/feedback" } });
  const submit = (...refs: any[]) => {
    const item = response.item!.filter(i => i.linkId !== "responsible-unit");
    if (refs.length) item.push({ linkId: "responsible-unit", answer: refs.map(valueReference => ({ valueReference })) });
    return wf.transition(task.id, { transition, questionnaireResponse: { ...response, item } }, person, 'W/"1"');
  };
  const target = { reference: pc.reference };
  for (const invalid of [[], [target, target], [pc], [{ reference: "Group/pc" }], [{ reference: "Organization/oo" }]])
    await expect(submit(...invalid)).rejects.toMatchObject({ status: 422 });
  const [updated, record] = await (await submit(target)).json();
  expect(taskToIssue(updated)).toMatchObject({
    status: "triaged", placement: { responsibleUnit: "pc" }, assignee: "sam", key: "FHIR-1", tracker: "tracker-fhir",
  });
  expect(record.item[0]).toMatchObject({ linkId: "responsible-unit", answer: [{ valueReference: target }] });
  choices = [{ reference: "Organization/oo", display: "Orders & Observations" }];
  await expect(submit(target)).rejects.toMatchObject({ status: 422 });
  choices = [];
  await expect(submit(target)).rejects.toMatchObject({ status: 403 });
});
