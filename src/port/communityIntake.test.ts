import { CREDITED_AUTHOR, commentPeople } from "../model";
import { expect, test } from "bun:test";
import { intakePlanner, reserveIssueNumbers } from "./communityIntake";
import { prepareUnits, inventory } from "./communityOrganizations";
import { jiraAccountSystem } from "./jiraAccounts";
import { sourceKey } from "./reconciliation";
import { jiraTemplates } from "../workflow/jira-projects";
import { IMPORTER, JIRA, Planner } from "../workflow/replay";
import { basicToTracker, trackerToBasic, EXT, issueToTask, taskToIssue } from "../model";
import { checkCommunityIssue } from "../engine/validation/community";
import { normalizedItems } from "../workflow/engine";

function fixture(credits?: import("./sourceCredits").Credits) {
  const name = "Patient Care", key = "FHIR-1234", t = "2026-01-02T00:00:00.000Z";
  const source = inventory([], [{ key: "PC", name }]);
  const { issue } = prepareUnits(source, {
    version: source.version, reviewer: "test", reason: "fixture", units: [
      { id: "pc", home: "PC", name, kind: "workgroup", routes: [{ tracker: "FHIR", code: "pc" }] },
    ],
  });
  const reporter = { name: "Example Actor", username: "author" };
  const doc = { key, project: "FHIR", url: JIRA + "/browse/" + key, status: "Submitted", priority: "Medium",
    summary: "Update definition", description: "Please clarify", issue_type: "Change Request",
    created_at: t, updated_at: t, reporter, work_group: ["pc"] };
  const raw: any = { key, id: "87", fields: { project: { key: doc.project }, summary: doc.summary,
    description: doc.description, issuetype: { name: doc.issue_type }, status: { name: doc.status },
    created: t, updated: t, reporter: { name: reporter.username, key: "account", displayName: reporter.name },
    comment: { startAt: 0, total: 0, comments: [] } }, changelog: { startAt: 0, total: 0, histories: [] } };
  const bindings = [{ key: sourceKey(jiraAccountSystem, "account"), names: [reporter.name],
    handles: [reporter.username], target: "author", targetName: reporter.name }];
  bindings.push({ key: sourceKey(jiraAccountSystem, "reviewer"), names: ["Test Editor"],
    handles: ["editor"], target: "steward", targetName: "Test Editor" });
  const planner = intakePlanner(bindings, [IMPORTER, { id: "author", name: reporter.name },
    { id: "steward", name: "Test Editor" }], "2026-02-01T00:00:00.000Z", undefined, credits);
  return { doc, raw, run: (reason?: string) => planner(issue(doc, raw.id), { doc, raw }, reason) };
}

test("new issue and dependents replay together with reviewed attribution and source recency", () => {
  const { run, doc } = fixture();
  const result = run();
  expect(result).toEqual(run());
  if (!("resources" in result)) throw Error(result.hold);
  const [task, qr, ...others] = result.resources;
  expect(checkCommunityIssue(task).responsibleUnit).toBe("Organization/pc");
  expect(task.extension.some((e:any) => e.url === EXT.issueSpace)).toBe(false);
  expect(taskToIssue(task).sourceAttachmentUnavailable).toBeUndefined();
  expect(taskToIssue(task).fields.workgroup).toBeUndefined();
  expect(taskToIssue(task).updated).toBe(doc.updated_at);
  expect(taskToIssue(task).reporter).toBe("author");
  expect(qr.author.reference).toBe("Practitioner/author");
  expect(qr.subject.reference).toBe(result.subject);
  expect(others.every(r => r.resourceType === "Provenance" && !!r.id)).toBe(true);
  expect(others.at(-1).agent[0].who.reference).toBe("Practitioner/" + IMPORTER.id);
});

test("withhold the entire issue for uncertainty in the source, graph or author", () => {
  const { run, raw, doc } = fixture();
  expect(run("existing-identifier")).toMatchObject({ hold: "existing-identifier" });
  raw.fields.security = { id: "hidden" };
  expect(run()).toMatchObject({ hold: "source-identity" });
  delete raw.fields.security;
  raw.fields.reporter.key = "someone-else";
  expect(run()).toMatchObject({ hold: "attribution-review" });
  raw.fields.reporter.key = "account";
  raw.fields.attachment = [{ id: "77" }];
  expect(run()).toMatchObject({ hold: "attachment-review" });
  delete raw.fields.attachment;
  raw.fields.summary = "Out of sync";
  expect(run()).toMatchObject({ hold: "source-mismatch" });
  raw.fields.summary = doc.summary;
  doc.status = raw.fields.status.name = "Triaged";
  expect(run()).toMatchObject({ hold: "workflow-review" });
  raw.changelog.total++;
  expect(run()).toMatchObject({ hold: "incomplete-history" });
});

test("empty workflow response has no item array on the wire", () => {
  const item = normalizedItems({ resourceType: "Questionnaire", status: "active" } as any, { answers: {} } as any, {});
  expect(JSON.stringify({ item })).toBe("{}");
});

test("provenance identifies exactly the new resource versions without HAPI extensions", () => {
  const { run } = fixture();
  const result = run();
  if (!("resources" in result)) throw Error(result.hold);
  const owners = new Set(result.resources.map(r => r.resourceType + "/" + r.id + "/_history/1"));
  const proofs = result.resources.filter(r => r.resourceType === "Provenance");
  expect(proofs.length).toBeGreaterThan(0);
  for (const proof of proofs) {
    expect(proof.meta).toBeUndefined();
    for (const target of proof.target) expect(owners.has(target.reference)).toBe(true);
  }
});

test("tracker reservations advance past held numbers, preserve metadata and never rewind", () => {
  const tracker = trackerToBasic({ id: "tracker-fhir", key: "FHIR", counter: 120, name: "Feedback",
    workflow: "flow", fieldSet: "fields" });
  tracker.meta = { versionId: "3" };
  const head = { key: "Basic/tracker-fhir", version: 3, scope: "public", body: JSON.stringify(tracker) };
  const reserve = reserveIssueNumbers(head, "FHIR", 124)!;
  expect(reserve).toMatchObject({ key: head.key, version: 3, previous: 120, highest: 124 });
  expect(basicToTracker(reserve.resource).counter).toBe(124);
  expect(basicToTracker(tracker).counter).toBe(120);
  expect(reserveIssueNumbers(head, "FHIR", 110)).toBeUndefined();
  expect(reserveIssueNumbers(head, "FHIR", 120)).toBeUndefined();
  expect(() => reserveIssueNumbers({ ...head, version: 4 }, "FHIR", 124)).toThrow();
  expect(() => reserveIssueNumbers(head, "CDA", 124)).toThrow();
  expect(() => reserveIssueNumbers(head, "FHIR", 2147483647)).toThrow();
  expect(() => reserveIssueNumbers({ ...head, scope: "other" }, "FHIR", 124)).toThrow();
});

function classified() {
  const { doc, raw, run } = fixture();
  const status = "Resolved - change required", resolution = "Persuasive";
  const later = "2026-01-04T00:00:00.014Z", updated = later.replace(".014", ".000");
  const editor = { key: "reviewer", name: "editor", displayName: "Test Editor" };
  const option = { field: "Change Impact", fieldtype: "custom", from: null, fromString: null,
    to: "8", toString: "Non-substantive" };
  const move = { field: "status", fieldtype: "jira", from: "1", fromString: "Submitted", to: "2", toString: status };
  const stay = { ...move, from: "2", fromString: status };
  const schedule = { field: "Scheduling", fieldtype: "custom", from: null, fromString: null, to: null, toString: "" };
  const histories = [
    { id: "31", created: "2026-01-03T00:00:00.052Z", author: raw.fields.reporter, items: [
      { field: "resolution", fieldtype: "jira", from: null, fromString: null, to: "4", toString: resolution },
      schedule, move] },
    { id: "32", created: later, author: editor, items: [option, schedule, stay] },
  ];
  Object.assign(raw.fields, { status: { id: "2", name: status }, resolution: { id: "4", name: resolution },
    customfield_10511: { id: "8", value: option.toString }, updated, issuetype: { name: "Technical Correction" } });
  Object.assign(raw.changelog, { histories, total: histories.length });
  Object.assign(doc, { status, resolution, change_impact: option.toString, updated_at: updated,
    issue_type: raw.fields.issuetype.name });
  return { raw, option, stay, later, histories, editor, replay() {
    Object.assign(doc, { changelog: { histories: histories.map(h => ({ ...h,
      author: { username: h.author.name, name: h.author.displayName },
      items: h.items.map(({ fieldtype, ...i }) => i) })) } });
    return run();
  } };
}

test("a witnessed post-resolution classification retains the initial answers and records only an edit", () => {
  const { replay, later, histories } = classified();
  const proposal = replay();
  if (!("resources" in proposal)) throw Error(proposal.hold);
  expect(replay()).toEqual(proposal);
  const [task, ...children] = proposal.resources;
  expect(taskToIssue(task)).toMatchObject({ status: "resolved-change-required", resolution: "persuasive",
    updated: later, fields: { changeimpact: ["Non-substantive"] } });
  const forms = children.filter(r => r.resourceType === "QuestionnaireResponse");
  expect(forms).toHaveLength(2);
  expect(forms[1].authored).toEqual(histories[0].created);
  expect(forms[1].author.reference).toEqual("Practitioner/author");
  expect(JSON.stringify(forms[1].item)).not.toContain("changeimpact");
  const proofs = children.filter(r => r.resourceType === "Provenance");
  expect(proofs.map(p => p.activity.coding[0].code)).toEqual(["create", "resolve-change", "UPDATE", "UPDATE"]);
  expect(proofs[2].agent[0].who.reference).toBe("Practitioner/" + IMPORTER.id);
  expect(proofs[3]).toMatchObject({ recorded: later, target: [{ reference: proposal.subject + "/_history/1" }],
    activity: { text: "Jira updated Change Impact" }, agent: [{ who: { reference: "Practitioner/steward" } }],
    entity: [{ role: "source", what: { identifier: { system: JIRA + "/changelog", value: "32" } } }] });
});

test("no classification exception for uncertain actors, status, option, chronology or mixed edits", () => {
  const f = classified();
  f.editor.key = "unreviewed";
  expect(f.replay()).toMatchObject({ hold: "attribution-review" });
  for (const mutate of [
    ({ stay }) => { stay.from = "99"; },
    ({ raw }) => { raw.fields.customfield_10511.id = "99"; },
    ({ raw }) => { raw.fields.resolution.name = "Retracted"; },
    ({ option }) => { option.toString = "Non-compatible"; },
    ({ histories }) => { histories[1].created = histories[0].created; },
    ({ raw }) => { raw.changelog.histories[1].items.push({ field: "Resolution Vote", toString: "Unknown" }); },
  ] as ((fixture: ReturnType<typeof classified>) => void)[]) {
    const fixture = classified();
    mutate(fixture);
    expect(fixture.replay()).toMatchObject({ hold: "workflow-review" });
  }
});

test("keyed comment credit leaves the reporter and workflow submission untouched", () => {
  const key = sourceKey(jiraAccountSystem,"account");
  const {doc,raw,run} = fixture(new Map([[key,{from:"author",to:"steward",name:"Test Editor"}]]));
  Object.assign(doc, {comments:[{ author:doc.reporter, created_at: doc.created_at, body:"Thanks" }]});
  raw.fields.comment = {startAt:0,total:1,comments:[
    {id:"42",created:doc.created_at,author:raw.fields.reporter,body:"Thanks"}
  ]};
  const result=run();
  if (!("resources" in result)) throw Error(result.hold);
  const [task,qr] = result.resources;
  const proof = result.resources.find(r=>r.resourceType==="Provenance" && r.target[0].reference.startsWith("Communication/"));
  expect(proof.agent[0].who.reference).toBe("Practitioner/author");
  expect(taskToIssue(task).reporter).toBe("author");
  expect(qr.author.reference).toBe("Practitioner/author");
  const comment = result.resources.find(r=>r.resourceType==="Communication");
  expect(comment.sender.reference).toBe("Practitioner/author");
  expect(commentPeople(comment)).toEqual(["author"]);
  expect(comment.extension).toEqual([{ url: CREDITED_AUTHOR,
    valueReference: { reference: "Practitioner/steward" } }]);
});

function withAttachment() {
  const { doc, raw, run } = fixture();
  const created = "2026-01-03T01:02:03.000Z";
  const file = { id: "77", filename: "source-only.xlsx", size: 125, created,
    self: JIRA + "/rest/api/2/attachment/77", content: JIRA + "/secure/attachment/77/source-only.xlsx",
    author: raw.fields.reporter };
  const item = { field: "Attachment", from: null, fromString: null, to: file.id, toString: file.filename };
  const history = { id: "33", created, author: file.author, items: [{ ...item, fieldtype: "jira" }] };
  const attachment = { filename: file.filename, size: file.size, url: file.content, created };
  Object.assign(raw.fields, { updated: created, attachment: [file] });
  Object.assign(raw.changelog, { histories: [history], total: 1 });
  Object.assign(doc, { updated_at: created, attachments: [attachment],
    changelog: { histories: [{ id: history.id, created, author: doc.reporter, items: [item] }] } });
  return { run, doc, raw, file, attachment, item, history };
}

test("public issue with one witnessed attachment retains original text and proofs without publishing file metadata", () => {
  const { run, doc, file } = withAttachment();
  const result = run();
  expect(result).toEqual(run());
  if (!("resources" in result)) throw Error(result.hold);
  const [task, ...children] = result.resources;
  const issue = taskToIssue(task);
  expect(issue.sourceAttachmentUnavailable).toBe(true);
  const tracker = new Planner(jiraTemplates.FHIR, "tracker-fhir", "FHIR").tracker;
  const edited = issueToTask({ ...issue, summary: "Edited" }, tracker);
  expect(edited.extension.filter((e: any) => e.url === EXT.sourceAttachmentUnavailable))
    .toEqual([{ url: EXT.sourceAttachmentUnavailable, valueBoolean: true }]);
  expect(issue.description).toBe(doc.description);
  expect(issue.updated).toBe(doc.updated_at);
  expect(issue.reporter).toBe("author");
  expect(JSON.stringify(result)).not.toContain(file.filename);
  expect(JSON.stringify(result)).not.toContain(file.self);
  expect(children.every(r => ["QuestionnaireResponse", "Provenance"].includes(r.resourceType))).toBe(true);
  expect(children.some(r => r.resourceType === "Provenance" &&
    r.target.some((t:any) => t.reference === result.subject + "/_history/1"))).toBe(true);
});

test("incomplete, inconsistent and restricted attachment evidence still requires review", () => {
  for (const change of [
    ({ raw }) => { delete raw.fields.attachment; },
    ({ raw, file }) => raw.fields.attachment.push(file),
    ({ file }) => { file.author = { ...file.author, key: "reviewer" }; },
    ({ file }) => { file.visibility = { type: "role" }; },
    ({ item, history }) => { item.from = history.items[0].from = "77"; },
    ({ attachment }) => { attachment.size++; },
    ({ file, attachment }) => { file.content = attachment.url = "https://example.org/other"; },
  ] as ((f: any) => void)[]) {
    const f = withAttachment();
    change(f);
    expect(f.run()).toMatchObject({ hold: "attachment-review" });
  }
});
