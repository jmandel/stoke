import { expect, test } from "bun:test";
import { participationQuestionnaire } from "../connectathon/questionnaires";
import { canonicalOf, EXT_FORM, type Questionnaire } from "../forms/model";
import { SDC } from "../forms/sdc";
import { attendanceText } from "../wiki/attendance";
import { responseFor } from "../wiki/attendance-fhir";
import { EXT, SYS_SPACE_KEY, fieldSetToBasic, issueToTask, joinTracker, spaceToGroup, trackerToBasic, workflowToBasic } from "../model";
import { CAT_EXT_GROUP } from "../connectathon/model";
import { BASIC } from "../workflow/templates";
import { workflowServer } from "../workflow/server";
import { Denied } from "./auth";
import { CS_WIKI, EXT_PAGE } from "../wiki/model";
import { createWritePipeline, MAX_BUNDLE_ENTRIES, type Write } from "./writeRules";

const author = { reference: "Practitioner/alice" };
const form: Questionnaire = {
  resourceType: "Questionnaire", id: "test", url: "https://test.org/form", version: "1", status: "active",
  extension: [{ url: EXT_FORM.owner, valueReference: author }],
  item: [
    { linkId: "name", type: "string", required: true, text: "Name",
      extension: [{ url: SDC.enableWhenExpression, valueExpression: { expression: "%user.exists()" } }] },
    { linkId: "by", type: "string",
      extension: [{ url: SDC.calculatedExpression, valueExpression: { expression: "%user.name.family" } }] },
  ],
};

function check(q: Questionnaire, resource: any, current?: any, who: string | null = "alice") {
  const pipeline = createWritePipeline({
    read: async (path: string) => {
      if (!path.startsWith("Questionnaire?")) throw Error("Unexpected read " + path);
      return { resourceType: "Bundle", total: 1, entry: [{ resource: q }] };
    },
    readCached: async (path: string) => path === author.reference
      ? { resourceType: "Practitioner", id: "alice", name: [{ family: "Lee" }] }
      : { resourceType: "Group", id: "track" },
    getAgents: () => ({ guard() {} }),
    getWorkflows: () => ({ workflowFormRule: () => false }),
    getLive: () => ({ docs: { contributorsOf: () => [] } }),
    stampPage: async (r: any) => ({ ...r }),
  } as any);
  const w: Write = { method: current ? "PUT" : "POST", type: resource.resourceType, id: current?.id, resource, current };
  return pipeline.check(w, who ?? undefined, [w], [], undefined);
}
const response = { resourceType: "QuestionnaireResponse", status: "completed", questionnaire: canonicalOf(form) };

test("C5/H8 standalone drafts can omit required answers, submissions and amendments cannot", async () => {
  await check(form, { ...response, status: "in-progress" });
  await expect(check(form, { ...response })).rejects.toThrow(/required/);
  for (const status of ["in-progress", "completed", "amended"]) {
    const current = { ...response, id: "r", author, status };
    await expect(check(form, { ...current, status: status === "in-progress" ? "completed" : "amended" }, current))
      .rejects.toThrow(/required/);
  }
  const r = { ...response, item: [
    { linkId: "name", text: "fake", answer: [{ valueString: "A" }] },
    { linkId: "by", answer: [{ valueString: "fake" }] },
  ] };
  await check(form, r);
  expect(r.item[0].text).toBe("Name");
  expect(r.item[1].answer).toEqual([{ valueString: "Lee" }]);
});

test("C5/H8 anonymous responses have an empty %user and still validate public required fields", async () => {
  const q = { ...form, extension: [{ url: EXT_FORM.public, valueBoolean: true }] };
  await check(q, { ...response }, undefined, null);
  const required = { ...q, item: [{ ...form.item![0], extension: undefined }] };
  await expect(check(required, { ...response }, undefined, null)).rejects.toThrow(/required/);
});

test("C5 Connectathon sign-ups need the required organization and product", async () => {
  const q = participationQuestionnaire("track", "Track", ["Client"], []);
  const r = { ...response, questionnaire: canonicalOf(q), subject: { reference: "Group/track" } };
  await expect(check(q, { ...r })).rejects.toThrow(/Organization.*required/);
  await check(q, { ...r, item: ["org", "system"].map(linkId => ({ linkId, answer: [{ valueString: "Example" }] })) });
});

test("H13 published and retired versions permit metadata updates but cannot be reopened or rewritten", async () => {
  for (const status of ["active", "retired"] as const) {
    const q = { ...form, status };
    await check(q, { ...q, title: "Updated", status: "retired" }, q);
    for (const changes of [
      { status: "draft" }, { item: [] }, { item: [{ ...q.item![0], text: "Changed" }, q.item![1]] },
      { extension: [...q.extension!, { url: SDC.variable, valueExpression: { name: "x", expression: "true" } }] },
    ]) await expect(check(q, { ...q, ...changes }, q)).rejects.toThrow(/new version/);
  }
  const draft = { ...form, status: "draft" as const };
  await check(draft, { ...form, item: [] }, draft);
});

test("H11 editing one of multiple attendance rolls on a draft updates it in place without orphaning", async () => {
  const rollA = attendanceText({
    decision: "met", rule: "majority", note: "AM",
    people: [{ role: "chair", name: "Alice", mark: "present", note: "" }],
  });
  const rollAEdited = attendanceText({
    decision: "met", rule: "majority", note: "AM",
    people: [
      { role: "chair", name: "Alice", mark: "present", note: "" },
      { role: "member", name: "Bob", mark: "present", note: "" },
    ],
  });
  const rollB = attendanceText({
    decision: "met", rule: "majority", note: "PM",
    people: [{ role: "chair", name: "Alice", mark: "present", note: "" }],
  });
  const mkDraft = (md1: string, md2: string, refs?: [string, string]) => ({
    resourceType: "Composition",
    id: "p1-draft",
    meta: { versionId: "1" },
    status: "preliminary",
    type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] },
    subject: { reference: "Group/space-1" },
    date: "2026-12-20T00:00:00Z",
    author: [author],
    title: "Minutes",
    extension: [{ url: EXT_PAGE.draftOf, valueReference: { reference: "Composition/p1" } }],
    section: [
      {
        title: "Morning",
        extension: [{ url: EXT_PAGE.markdown, valueMarkdown: md1 }],
        ...(refs ? { entry: [{ reference: refs[0] }] } : {}),
      },
      {
        title: "Afternoon",
        extension: [{ url: EXT_PAGE.markdown, valueMarkdown: md2 }],
        ...(refs ? { entry: [{ reference: refs[1] }] } : {}),
      },
    ],
  });
  const idA = "roll-11111111-1111-1111-1111-111111111111";
  const idB = "roll-22222222-2222-2222-2222-222222222222";
  const priorResponses: Record<string, any> = {
    [`QuestionnaireResponse/${idA}`]: {
      ...responseFor({ decision: "met", rule: "majority", note: "AM", people: [{ role: "chair", name: "Alice", mark: "present", note: "" }] }, idA, true),
      meta: { versionId: "1" },
      subject: { reference: "Composition/p1-draft" },
    },
    [`QuestionnaireResponse/${idB}`]: {
      ...responseFor({ decision: "met", rule: "majority", note: "PM", people: [{ role: "chair", name: "Alice", mark: "present", note: "" }] }, idB, true),
      meta: { versionId: "1" },
      subject: { reference: "Composition/p1-draft" },
    },
  };
  const pipeline = createWritePipeline({
    read: async (path: string) => {
      if (priorResponses[path]) return priorResponses[path];
      if (path === "Composition/p1") return { resourceType: "Composition", id: "p1", status: "final", subject: { reference: "Group/space-1" }, type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] }, title: "Minutes" };
      throw Error("Unexpected read " + path);
    },
    readCached: async (path: string) => {
      if (path === "Group/space-1") return { resourceType: "Group", id: "space-1", name: "Space", identifier: [{ system: SYS_SPACE_KEY, value: "SPACE1" }] };
      if (path === "Composition/p1") return { resourceType: "Composition", id: "p1", status: "final", subject: { reference: "Group/space-1" }, type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] }, title: "Minutes" };
      return { resourceType: "Practitioner", id: "alice", name: [{ family: "Lee" }] };
    },
    getAgents: () => ({ guard() {} }),
    getWorkflows: () => ({ workflowFormRule: () => false }),
    getLive: () => ({ docs: { contributorsOf: () => [] } }),
    stampPage: async (r: any) => ({ ...r }),
  } as any);

  const current = mkDraft(rollA, rollB, [`QuestionnaireResponse/${idA}`, `QuestionnaireResponse/${idB}`]);
  const updated = mkDraft(rollAEdited, rollB);
  const extra: any[] = [];
  const w: Write = { method: "PUT", type: "Composition", id: "p1-draft", resource: updated, current, ifMatch: 'W/"1"' };
  await pipeline.check(w, "alice", [w], extra, undefined);

  // Roll 0 reuses idA in place (UPDATE) and Roll 1 keeps idB untouched (no extra write).
  expect(updated.section[0].entry).toEqual([{ reference: `QuestionnaireResponse/${idA}` }]);
  expect(updated.section[1].entry).toEqual([{ reference: `QuestionnaireResponse/${idB}` }]);
  expect(extra).toHaveLength(1);
  expect(extra[0].request.url).toBe(`QuestionnaireResponse/${idA}`);
  expect(extra[0].activity).toBe("UPDATE");
});

test("C3 M3: a Bundle has a limited number of entries, except in an import", async () => {
  const pipeline = createWritePipeline({ read: async () => undefined, readCached: async () => undefined } as any);
  const write = (count: number, method?: string) => pipeline.write(
    new Request("http://x/fhir", { method: "POST" }), "",
    { resourceType: "Bundle", type: "batch", entry: Array.from({ length: count }, () => ({})) }, { method } as any,
  ).then((r) => r.status, (e) => e.status);
  expect(await write(MAX_BUNDLE_ENTRIES + 1)).toBe(413);
  // Past the limit check, this pipeline takes only transactions.
  expect(await write(MAX_BUNDLE_ENTRIES)).toBe(400);
  expect(await write(MAX_BUNDLE_ENTRIES + 1, "import")).toBe(400);
});

test("C4 M-2: moving an issue to another space needs authority in the space it is in", async () => {
  const tracker = joinTracker({ id: "tr", key: "T", name: "T", counter: 1, workflow: BASIC.workflow.id, fieldSet: BASIC.fieldSet.id }, BASIC.workflow, BASIC.fieldSet);
  const group = (id: string, lead: string, member: string) => ({
    ...spaceToGroup({ id, key: id.toUpperCase(), name: id, description: "", lead, color: "", trackers: ["tr"], members: [] } as any),
    member: [{ entity: { reference: "Practitioner/" + member } }, { entity: { reference: "Practitioner/co-" + id }, extension: [{ url: CAT_EXT_GROUP.memberRole, valueCode: "lead" }] }],
  });
  const stored: Record<string, any> = {
    "Group/a": group("a", "lead-a", "member-a"), "Group/b": group("b", "lead-b", "member-b"),
    "Group/stoke-issue-admins": { resourceType: "Group", id: "stoke-issue-admins", actual: true, type: "practitioner", active: true, member: [{ entity: { reference: "Practitioner/admin" } }] },
    "Basic/tr": trackerToBasic(tracker), [`Basic/${BASIC.workflow.id}`]: workflowToBasic(BASIC.workflow), [`Basic/${BASIC.fieldSet.id}`]: fieldSetToBasic(BASIC.fieldSet),
  };
  const read = async (path: string) => structuredClone(stored[path]);
  const deny = (status: number, message: string, code?: string) => new Denied(status, message, code);
  const workflows = workflowServer({ read, readCached: read, deny, send: async () => Response.json({}), practitionerName: async () => "P" } as any);
  const pipeline = createWritePipeline({
    read, readCached: read, getAgents: () => ({ guard() {} }), getWorkflows: () => workflows, getLive: () => ({ docs: { contributorsOf: () => [] } }),
  } as any);
  const task = (space: string) => ({ ...issueToTask({
    id: "t1", key: "T-1", tracker: "tr", space, summary: "S", description: "", type: "task", status: "todo", done: false,
    priority: "urgent", labels: [], links: [], fields: {}, created: "2026-01-01", updated: "2026-01-01", reporter: "someone",
  } as any, tracker), id: "t1", meta: { versionId: "1" } });
  const move = (who: string | undefined, from: string, to: string, method?: string, edit?: (r: any) => void, ifMatch: string | null = 'W/"1"') => {
    const resource = task(to);
    edit?.(resource);
    const w: any = { method: "PUT", type: "Task", id: "t1", resource, current: task(from), ifMatch: ifMatch ?? undefined, importer: method === "import" };
    return pipeline.check(w, who, [w], [], undefined).then(() => "ok", (e: any) => (e.status === 403 && /move it to another space/.test(e.message) ? "refused" : `${e.status}:${e.message}`));
  };
  expect(await move("lead-b", "b", "a", undefined, undefined, null)).toBe("428:PUT Task requires If-Match");
  for (const who of ["lead-a", "co-a", "member-a", "member-b", "someone"]) expect([who, await move(who, "b", "a")]).toEqual([who, "refused"]);
  for (const who of ["lead-b", "co-b", "admin"]) expect([who, await move(who, "b", "a")]).toEqual([who, "ok"]);
  expect(await move("importer", "b", "a", "import")).toBe("ok");
  // Taking it out of its space is the first half of the same move. Other edits stay open.
  const unowned = (r: any) => { r.extension = r.extension.filter((e: any) => e.url !== EXT.issueSpace); };
  expect(await move("lead-a", "b", "b", undefined, unowned)).toBe("refused");
  expect(await move("lead-a", "b", "b", undefined, (r) => { r.description = "Better title"; })).toBe("ok");
});
