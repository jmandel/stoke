import { expect, test } from "bun:test";
import { decisionFixtures } from "../engine/decisions";
import { checkCommunityIssue } from "../engine/validation/community";
import { canonicalOf, responseFrom } from "../forms/model";
import { COMMUNITY, SYS_ISSUE_KEY, joinTrackers, taskToIssue } from "../model";
import { item } from "./forms";
import { workflowServer } from "./server";

const person = { practitioner: "drew", method: "picked" };
const request = { tracker: "FHIR", transition: "create", issueType: "change-request" };
const values = { summary: "Date precision", description: "Should a time zone be required?", specification: ["FHIR-core"], type: request.issueType };

async function fixture(legacy = false) {
  const { seed } = await decisionFixtures();
  const tracker = joinTrackers(seed.filter(r => r.resourceType === "Basic")).trackers[0];
  const create = tracker.transitions.find(t => t.code === "create")!;
  const source = seed.find(r => r.url === create.form);
  const reads: string[] = [];
  const read = async (path: string) => {
    reads.push(path);
    if (!legacy && path.startsWith("Group")) throw Error("Unexpected space lookup");
    if (path.startsWith("Questionnaire?")) {
      const url = new URLSearchParams(path.split("?")[1]).get("url");
      return { entry: seed.filter(r => r.url === url).map(resource => ({ resource })) };
    }
    return seed.find(r => r.resourceType + "/" + r.id === path);
  };
  const writes: any[][] = [];
  const wf = workflowServer({
    read, readCached: read,
    communityCreate: legacy ? undefined : { tracker },
    deny: (status, msg) => Object.assign(Error(msg), { status }),
    practitionerName: async () => "Drew",
    send: async (batch, actor, single) => {
      expect(actor).toEqual(person);
      expect(single).toBe(true);
      writes.push(batch);
      return new Response(null, { status: 201 });
    },
  });
  const populate = async (body: any = request) => {
    const params = await (await wf.populate(undefined, body, person)).json();
    return { q: params.parameter[1].resource, initial: params.parameter[0].resource };
  };
  const submit = (qr: any, extra = {}) => wf.create({ ...request, questionnaireResponse: qr, ...extra }, person);
  return { wf, tracker, source, create, reads, writes, populate, submit };
}

test("tracker-authorized creation uses a distinct versioned form, no space or receipt, and the normal pair of writes", async () => {
  const { populate, submit, writes, reads, source, tracker } = await fixture();
  const original = structuredClone(source);
  const { q, initial } = await populate({ tracker: { reference: "Basic/" + tracker.id } });
  expect(q.url).toBe(source.url + "/tracker/" + tracker.id + "/community-create");
  expect(initial.questionnaire).toBe(canonicalOf(q));
  expect(initial.status).toBe("in-progress");
  expect(initial.subject).toBeUndefined();
  expect(q.version).toBe(source.version);
  expect(JSON.stringify(q)).not.toMatch(/"workgroup"|"space"|"Group"/);
  expect(source).toEqual(original);
  const response = await submit(responseFrom(q, values));
  expect(response.status).toBe(201);
  expect(writes).toHaveLength(1);
  const [task, record] = writes[0];
  expect(task.method).toBe("POST");
  expect(task.resource.meta.profile).toEqual([COMMUNITY.issue]);
  expect(task.resource.identifier).toBeUndefined();
  expect(task.resource.id).toBeUndefined();
  const committed = { ...task.resource, id: "new", identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-2" }] };
  expect(checkCommunityIssue(committed)).toEqual({ tracker: "Basic/" + tracker.id, assignee: undefined, responsibleUnit: undefined });
  const issue = taskToIssue(committed);
  expect(issue.placement).toEqual({});
  expect(issue.fields).toEqual({ specification: ["FHIR-core"] });
  expect(issue.reporter).toBe(person.practitioner);
  expect(issue.summary).toBe(values.summary);
  expect(record.method).toBe("POST");
  expect(record.resource.subject.reference).toBe(task.fullUrl);
  expect(record.resource.author.reference).toBe("Practitioner/drew");
  expect(record.resource.questionnaire).toBe(initial.questionnaire);
  expect(record.resource.identifier).toBeUndefined();
  expect(task.transition.also).toBe(record.fullUrl);
  expect(reads.some(p => /^(Group|QuestionnaireResponse|Basic)/.test(p))).toBe(false);
});

test("the stored form remains available with a space and its original required workgroup", async () => {
  const { populate, source, submit, writes } = await fixture(true);
  const space = "Group/community";
  const { q } = await populate({ ...request, tracker: "Basic/tracker-fhir", space });
  expect(q).toEqual(source);
  const qr = responseFrom(q, { ...values, workgroup: "FHIR Infrastructure" });
  expect((await submit(qr, { tracker: "Basic/tracker-fhir", space })).status).toBe(201);
  expect(taskToIssue(writes[0][0].resource).space).toBe("community");
});

test("community mode rejects imported identities, alternate tracker, legacy extras and privileged transitions before form disclosure", async () => {
  const { wf, create, writes, reads } = await fixture();
  await expect(wf.populate(undefined, request, {})).rejects.toMatchObject({ status: 401 });
  await expect(wf.create(request, { ...person, method: "import" })).rejects.toMatchObject({ status: 403 });
  for (const extra of [{ tracker: "OTHER" }, { id: "custom" }, { recordId: "custom" }, { requestId: crypto.randomUUID() },
    { space: "" }, { issue: { resourceType: "Task" } }, { source: "here" }, { reviewRound: "round" }, { issueType: "fill-form" }]) {
    await expect(wf.populate(undefined, { ...request, ...extra }, person)).rejects.toMatchObject({ status: 422 });
    await expect(wf.create({ ...request, ...extra }, person)).rejects.toMatchObject({ status: 422 });
  }
  await expect(wf.populate("feedback", request, person)).rejects.toMatchObject({ status: 403 });
  await expect(wf.transition("feedback", request, person)).rejects.toMatchObject({ status: 403 });
  create.who = "members";
  await expect(wf.populate(undefined, request, person)).rejects.toMatchObject({ status: 403 });
  await expect(wf.create(request, person)).rejects.toMatchObject({ status: 403 });
  expect(reads).toHaveLength(0);
  expect(writes).toHaveLength(0);
});

test("only completed answers to the exact current Community form can create", async () => {
  const { populate, source, submit, writes } = await fixture();
  const { q } = await populate();
  const qr = responseFrom(q, values);
  for (const extra of [{ questionnaire: canonicalOf(source) }, { questionnaire: q.url }, { questionnaire: canonicalOf(q) + "|1" },
    { status: "in-progress" }, { subject: { reference: "Task/feedback" } }, { source: { reference: "Practitioner/sam" } },
    { author: { reference: "Practitioner/sam" } }, { item: "malformed" }])
    await expect(submit({ ...qr, ...extra })).rejects.toMatchObject({ status: 422 });
  const injected = { linkId: "workgroup", answer: [{ valueString: "FHIR Infrastructure" }] };
  expect((await submit({ ...qr, item: [...qr.item!, injected] })).status).toBe(422);
  expect((await submit(responseFrom(q, { summary: "Missing required answers" }))).status).toBe(422);
  source.version = "2";
  await expect(submit(qr)).rejects.toMatchObject({ status: 409 });
  delete source.version;
  await expect(populate()).rejects.toMatchObject({ status: 422 });
  expect(writes).toHaveLength(0);
});

test("references resolve only to visible local targets of the form's declared kind", async () => {
  const { populate, source, submit, writes } = await fixture();
  source.item.push(item("assignee", "Assignee", "reference", { fills: "Task.owner" }),
    item("related", "Related issue", "reference", { fills: "Task.extension:issueLink" }));
  const { q } = await populate();
  expect(q.item.some((i: any) => i.linkId === "assignee")).toBe(false);
  const qr = responseFrom(q, values);
  const withRef = (linkId: string, reference: string) => ({ ...qr,
    item: [...qr.item!, { linkId, answer: [{ valueReference: { reference } }] }] });
  for (const [item, ref] of [["assignee", "Practitioner/sam"], ["related", "Group/community"],
    ["related", "Task/missing"], ["related", "https://example.org/Task/feedback"], ["summary", "Task/feedback"]]) {
    const reply = await submit(withRef(item, ref)).catch(e => e);
    expect(reply.status).toBe(422);
  }
  expect(writes).toHaveLength(0);
  expect((await submit(withRef("related", "Task/feedback"))).status).toBe(201);
  expect(taskToIssue(writes[0][0].resource).links[0].target).toBe("feedback");
});

test("the populate context exposes the Community draft and removes nested assignment targets by definition", async () => {
  const { populate, source, submit, writes } = await fixture();
  source.item.push(item("profile", "Draft profile", "string", { initial: "%issue.meta.profile.first()" }),
    { linkId: "nested", type: "group", item: [
      item("team", "Team", "string", { fills: "field:responsibleunit" }),
      item("group", "Group", "string", { fills: "field:workgroup" }),
      item("visible", "Visible note", "string"),
    ] });
  const { q, initial } = await populate();
  const profile = initial.item.find((i: any) => i.linkId === "profile");
  expect(profile.answer[0].valueString).toBe(COMMUNITY.issue);
  expect(q.item.at(-1).item.map((i: any) => i.linkId)).toEqual(["visible"]);
  const qr = responseFrom(q, values);
  const injected = { linkId: "nested", item: [{ linkId: "team", answer: [{ valueString: "not allowed" }] }] };
  expect((await submit({ ...qr, item: [...qr.item!, injected] })).status).toBe(422);
  expect(writes).toHaveLength(0);
});
