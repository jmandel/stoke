import { expect, test } from "bun:test";
import { COMMUNITY, CS_STATE, EXT, SYS_ISSUE_KEY, groupToSpace, taskToIssue } from "../../src/model";
import { ApiError } from "../api";
import { bulkEditWarning, completeSelection } from "./listing";
import { groupForm, groupHistory, loadGroups, officialHome } from "./reassignment";

function task(unit: string | null, versionId = "1", id = "feedback") {
  return {
    resourceType: "Task", id, meta: { versionId },
    identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-" + id }],
    businessStatus: { coding: [{ system: CS_STATE, code: "submitted" }] },
    owner: { reference: "Practitioner/author" },
    extension: [
      { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker" } },
      ...(unit ? [{ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/" + unit } }] : []),
    ],
  };
}
const issue = taskToIssue(task("pc"));
const oo = "Organization/oo";
const units = {
  type: "reference", linkId: "responsible-unit",
  answerOption: [oo, "Organization/other"].map(reference => ({ valueReference: { reference, display: "Orders" } })),
};
const triage = { type: "boolean", linkId: "triage" };
const response = {
  resourceType: "QuestionnaireResponse", status: "in-progress", subject: { reference: "Task/feedback" },
  questionnaire: "https://example.org/Questionnaire/reassign-unit|2",
};
function populate(item: unknown[], qr = response) {
  return {
    resourceType: "Parameters",
    parameter: [
      { name: "questionnaire", resource: {
        resourceType: "Questionnaire", url: response.questionnaire.split("|")[0], version: "2", item,
      } },
      { name: "response", resource: qr },
    ],
  };
}

test("only a single official home links, regardless of matching titles or unrelated spaces", () => {
  const unrelated = groupToSpace({ id: "pc", name: "Patient Care" });
  const home = groupToSpace({
    id: "cf-42", name: "Patient Care",
    extension: [{ url: COMMUNITY.homeUnit, valueReference: { reference: "Organization/pc" } }],
  });
  expect(officialHome([unrelated, home], "pc")).toBe(home);
  expect(officialHome([unrelated], "pc")).toBeUndefined();
  expect(officialHome([unrelated, home], "PC")).toBeUndefined();
  expect(officialHome([home, { ...home, id: "duplicate" }], "pc")).toBeUndefined();
  expect(officialHome([unrelated])).toBeUndefined();
  expect(groupHistory(issue, [home])).toBe("Patient Care (pc)");
  expect(groupHistory(issue, [])).toBe("Organization/pc");
});

test("group history describes assignment independently of status and individual owner", () => {
  const blank = taskToIssue(task(null));
  expect(blank.assignee).toBe("author");
  expect(groupHistory(blank, [])).toBe("No responsible group");
  expect(groupHistory({ ...blank, tracker: "ballot", status: "closed", done: true }, [])).toBe("No responsible group");
  expect(groupHistory({ ...blank, placement: undefined }, [])).toBe("");
});

test("the populated form binds the task, versioned questionnaire and exact destinations", () => {
  const form = groupForm(issue, populate([units]));
  expect([...form.choices.values()]).toEqual(["Orders · Organization/oo", "Orders · Organization/other"]);
  for (const value of ["", "triage", "Organization/pc", "Orders"]) expect(() => form.begin(value)).toThrow();
  for (const payload of [
    {}, populate([]), populate([units], { ...response, subject: { reference: "Task/other" } }),
    populate([units], { ...response, questionnaire: "different" }),
    populate([{ ...units, answerOption: [{ valueReference: { reference: "Group/oo" } }] }]),
  ]) expect(() => groupForm(issue, payload)).toThrow();
  expect(() => groupForm({ ...issue, versionId: undefined }, populate([units]))).toThrow();
  expect(() => groupForm({ ...issue, placement: undefined }, populate([units]))).toThrow();
});

test("lost replies reuse the complete transition and key, triage is a separate explicit intent", async () => {
  const form = groupForm(issue, populate([units, triage]));
  expect(form.choices.get("triage")).toBe("Clear responsible group");
  const save = form.begin(oo);
  let first: unknown, key: string | undefined;
  await expect(save(async (...request) => {
    first = structuredClone(request);
    const [method, path, body, headers] = request;
    expect([method, path]).toEqual(["POST", "Task/feedback/$transition"]);
    key = headers["Idempotency-Key"];
    expect(key).toBeTruthy();
    expect(headers["If-Match"]).toBe('W/"1"');
    expect(body).toEqual({
      resourceType: "Parameters",
      parameter: [
        { name: "transition", valueCode: "reassign-unit" },
        { name: "questionnaireResponse", resource: {
          ...response, status: "completed",
          item: [{ linkId: "responsible-unit", answer: [{ valueReference: { reference: oo } }] }],
        } },
      ],
    });
    throw new TypeError("Lost reply");
  })).rejects.toThrow("Lost reply");
  const next = await save(async (...request) => {
    expect(first).toEqual(request);
    return task("oo", "2");
  });
  expect(next?.placement?.responsibleUnit).toBe("oo");
  const returned = await form.begin("triage")(async (_method, _path, body, headers) => {
    expect(headers["Idempotency-Key"]).not.toBe(key);
    expect(body.parameter[1].resource.item).toEqual([{ linkId: "triage", answer: [{ valueBoolean: true }] }]);
    return task(null, "2");
  });
  expect(returned?.placement).toEqual({});
});

test("a successful HTTP response alone cannot confirm an assignment", async () => {
  const save = groupForm(issue, populate([units])).begin(oo);
  for (const result of [
    null, {}, task("oo", "2", "other"), task("pc", "2"), task(null, "2"), task("oo", "1"),
    { ...task("oo", "2"), owner: undefined },
    { ...task("oo", "2"), meta: { versionId: "2", tag: [{ code: "SUBSETTED" }] } },
  ]) expect(await save(async () => result)).toBeUndefined();
});

test("a placement in a later selection batch blocks the entire legacy bulk editor", async () => {
  const rows = Array.from({ length: 51 }, (_, n) => {
    const row = task(null, "1", String(n));
    if (n !== 50) row.extension.push({ url: EXT.issueSpace, valueReference: { reference: "Group/main" } });
    return row;
  });
  const projected = rows.map(row => taskToIssue({ ...row, meta: { versionId: "1", tag: [{ code: "SUBSETTED" }] } }));
  const complete = await completeSelection(projected, async path => ({
    entry: new URLSearchParams(path.split("?")[1]).get("_id")!.split(",").map(id => ({ resource: rows[Number(id)] })),
  }));
  expect(bulkEditWarning(complete.slice(0, 50))).toBeUndefined();
  expect(bulkEditWarning(complete)).toContain("Open each issue");
  expect(bulkEditWarning([issue])).toContain("Open each issue");
});

test("only a successful populate exposes choices, and outages remain distinguishable from denial", async () => {
  const { signal } = new AbortController();
  const form = await loadGroups(issue, signal, async (path, sent) => {
    expect(path).toBe("Task/feedback/$populate?transition=reassign-unit");
    expect(sent).toBe(signal);
    return populate([triage]);
  });
  expect([...form!.choices.keys()]).toEqual(["triage"]);
  for (const status of [401, 403, 404]) {
    expect(await loadGroups(issue, signal, async () => { throw new ApiError(status, {}); })).toBeUndefined();
  }
  await expect(loadGroups(issue, signal, async () => { throw new ApiError(503, {}); })).rejects.toThrow("503");
});
