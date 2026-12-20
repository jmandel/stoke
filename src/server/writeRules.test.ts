import { expect, test } from "bun:test";
import { participationQuestionnaire } from "../connectathon/questionnaires";
import { canonicalOf, EXT_FORM, type Questionnaire } from "../forms/model";
import { SDC } from "../forms/sdc";
import { createWritePipeline, type Write } from "./writeRules";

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
