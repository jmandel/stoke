import { expect, test } from "bun:test";
import { COMMUNITY, CS_ISSUE_TYPE, CS_STATE, EXT, NS, SYS_ISSUE_KEY, taskToIssue } from "../../src/model";
import { ApiError } from "../api";
import { editForm, loadEdit, resolveEdit, reviewEdit } from "./editIssue";

const actor = "drew",
  who = () => actor;
const tracker = { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker" } };
const assigned = { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } };
const label = (code: string) => ({ url: EXT.label, valueCoding: { code } });
const task = {
  resourceType: "Task",
  id: "feedback",
  meta: { versionId: "7" },
  description: "Original",
  note: [{ text: "Original body" }],
  identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-42" }],
  businessStatus: { coding: [{ system: CS_STATE, code: "submitted" }] },
  priority: "routine",
  owner: { reference: "Practitioner/sam" },
  extension: [tracker, assigned, label("Alpha"), label("beta")],
};
const issue = taskToIssue(task),
  next = { ...task, meta: { versionId: "8" } };
const questionnaire = {
  resourceType: "Questionnaire",
  url: NS + "/Questionnaire/edit-issue",
  version: "2",
  status: "active",
  item: Object.entries({
    summary: "string",
    description: "text",
    priority: "choice",
    assignee: "reference",
    labels: "string",
    "clear-description": "boolean",
    "clear-assignee": "boolean",
    "clear-labels": "boolean",
  }).map(([linkId, type]) => ({ linkId, type })),
};
const item = (linkId: string, ...answer: any[]) => ({ linkId, answer });
const qr = {
  resourceType: "QuestionnaireResponse",
  status: "in-progress",
  subject: { reference: "Task/feedback" },
  questionnaire: questionnaire.url + "|2",
  item: [
    item("summary", { valueString: "Original" }),
    item("description", { valueString: "Original body" }),
    item("priority", { valueCoding: { code: "routine" } }),
    item("assignee", { valueReference: { reference: "Practitioner/sam" } }),
    item("labels", { valueString: "Alpha" }, { valueString: "beta" }),
  ],
};
const reply = (response: any = qr, q: any = questionnaire) => ({
  resourceType: "Parameters",
  parameter: [
    { name: "questionnaire", resource: q },
    { name: "response", resource: response },
  ],
});
const form = editForm(issue, actor, reply());
test("probe only loaded converted Tasks, omit unavailable actions, reject mismatched forms", async () => {
  const signal = new AbortController().signal;
  let hits = 0;
  const denied = async (path: string) => {
    hits++;
    expect(path).toBe("Task/feedback/$populate?transition=edit-issue");
    throw new ApiError(403, {});
  };
  expect(await loadEdit({ ...issue, placement: undefined }, actor, signal, denied)).toBeUndefined();
  expect(await loadEdit(issue, "", signal, denied)).toBeUndefined();
  expect(await loadEdit(issue, actor, signal, denied)).toBeUndefined();
  expect(hits).toBe(1);
  for (const bad of [
    reply({ ...qr, subject: { reference: "Task/other" } }),
    reply({ ...qr, questionnaire: questionnaire.url + "|3" }),
    reply({ ...qr, status: "completed" }),
    reply(qr, { ...questionnaire, status: "retired" }),
    reply(
      { ...qr, questionnaire: NS + "/Questionnaire/other|2" },
      { ...questionnaire, url: NS + "/Questionnaire/other" }
    ),
    reply({ ...qr, item: [item("assignee", { valueReference: { reference: "Group/sam" } })] }),
    reply({ ...qr, item: [item("clear-labels", { valueBoolean: true })] }),
    reply({ ...qr, item: [...qr.item, qr.item[0]] }),
  ])
    expect(() => editForm(issue, actor, bad)).toThrow("does not match");
});

test("save only changed answers, pin the actor and version, replay the identical request after a lost response", async () => {
  const draft = { ...form.initial, summary: "   Revised   " };
  const save = form.begin(draft);
  const recorded = { ...next, description: "Revised" };
  let sent: any;
  await expect(
    save(async (...request) => {
      sent = structuredClone(request);
      expect(request[0]).toBe("POST");
      expect(request[1]).toBe("Task/feedback/$transition");
      expect(request[2]).toEqual({
        resourceType: "Parameters",
        parameter: [
          { name: "transition", valueCode: "edit-issue" },
          {
            name: "questionnaireResponse",
            resource: { ...qr, status: "completed", item: [item("summary", { valueString: "Revised" })] },
          },
        ],
      });
      expect(request[3]["If-Match"]).toBe('W/"7"');
      expect(request[3]["Idempotency-Key"]).toBeTruthy();
      throw new TypeError("Lost response");
    }, who)
  ).rejects.toThrow("Lost response");
  draft.summary = "Another draft";
  const saved = await save(async (...request) => {
    expect(request).toEqual(sent);
    return { resourceType: "Bundle", type: "transaction-response", entry: [{ resource: recorded }] };
  }, who);
  expect(saved?.summary).toBe("Revised");
  await expect(
    form.begin(draft)(async (...request) => {
      expect(request[3]["Idempotency-Key"]).not.toBe(sent[3]["Idempotency-Key"]);
      throw new ApiError(412, {});
    }, who)
  ).rejects.toMatchObject({ status: 412 });
  expect(draft.summary).toBe("Another draft");
  let writes = 0;
  await expect(
    save(
      async () => {
        writes++;
      },
      () => "sam"
    )
  ).rejects.toThrow("Account changed");
  expect(writes).toBe(0);
  let current = actor;
  expect(
    await save(
      async () => {
        current = "sam";
        return recorded;
      },
      () => current
    )
  ).toBeUndefined();
  for (const result of [
    null,
    next,
    { ...recorded, id: "other" },
    { ...recorded, meta: { versionId: "7" } },
    { ...recorded, extension: [tracker] },
  ])
    expect(await save(async () => result, who)).toBeUndefined();
});

test("description preserves Markdown, labels preserve case and order and priority uses Coding", async () => {
  const description = "Keep two spaces  \nNext line  ";
  const save = form.begin({
    ...form.initial,
    description,
    assignee: "alex",
    priority: "stat",
    labels: " beta  \nBeta\nAlpha",
  });
  const saved = await save(async (_method, _url, params) => {
    expect(params.parameter[1].resource.item).toEqual([
      item("description", { valueString: description }),
      item("assignee", { valueReference: { reference: "Practitioner/alex" } }),
      item("priority", { valueCoding: { code: "stat" } }),
      item("labels", { valueString: "beta" }, { valueString: "Beta" }, { valueString: "Alpha" }),
    ]);
    return {
      ...next,
      note: [{ text: description }],
      priority: "stat",
      owner: { reference: "Practitioner/alex" },
      extension: [tracker, assigned, label("beta"), label("Beta"), label("Alpha")],
    };
  }, who);
  expect(saved?.labels).toEqual(["beta", "Beta", "Alpha"]);
});

test("only explicit supported clear controls remove values", async () => {
  for (const patch of [
    {},
    { summary: "   " },
    { description: "  " },
    { assignee: "" },
    { labels: " " },
    { labels: "x\n x" },
    { priority: "bad" },
    { labels: "two  spaces" },
    { assignee: "Group/xyz" },
  ])
    expect(() => form.begin({ ...form.initial, ...patch })).toThrow();
  const protectedNote = editForm(
    issue,
    actor,
    reply(qr, { ...questionnaire, item: questionnaire.item.filter((i) => i.linkId !== "clear-description") })
  );
  expect(protectedNote.canClear("description")).toBe(false);
  expect(() => protectedNote.begin({ ...protectedNote.initial, clear: { description: true } })).toThrow();
  const clear = form.begin({ ...form.initial, clear: { description: true, assignee: true, labels: true } });
  const result = await clear(async (_method, _url, params) => {
    expect(params.parameter[1].resource.item).toEqual(
      ["description", "assignee", "labels"].map((field) => item("clear-" + field, { valueBoolean: true }))
    );
    return { ...next, note: undefined, owner: undefined, extension: [tracker, assigned] };
  }, who);
  expect(result?.assignee).toBeUndefined();
  expect(result?.placement).toEqual(issue.placement);
});

function latestReads(raw: any, q = questionnaire) {
  const calls: string[] = [];
  const get = async (path: string) => {
    calls.push(path);
    if (path === "Task/feedback") return raw;
    if (path !== "Task/feedback/$populate?transition=edit-issue") throw Error("Unexpected read");
    const latest = taskToIssue(raw);
    return reply(
      {
        ...qr,
        item: [
          item("summary", { valueString: latest.summary }),
          item("priority", { valueCoding: { code: latest.priority } }),
          ...(latest.description ? [item("description", { valueString: latest.description })] : []),
          ...(latest.assignee
            ? [item("assignee", { valueReference: { reference: "Practitioner/" + latest.assignee } })]
            : []),
          ...(latest.labels.length
            ? [item("labels", ...latest.labels.map((valueString) => ({ valueString })))]
            : []),
        ],
      },
      q
    );
  };
  return { calls, get };
}

test("review takes untouched fields from the fresh version without saving, including remote clears", async () => {
  const remote = { ...next, description: "Latest", owner: undefined, extension: [tracker, assigned] };
  const { calls, get } = latestReads(remote);
  const mine = { ...form.initial, description: "My **Markdown**  ", priority: "stat" };
  const review = await reviewEdit(form, mine, new AbortController().signal, get, who);
  expect(calls).toEqual(["Task/feedback", "Task/feedback/$populate?transition=edit-issue"]);
  expect(review.conflicts).toEqual([]);
  expect(review.draft).toEqual({ ...mine, summary: "Latest", assignee: "", labels: "" });
  expect(mine.summary).toBe("Original");
  const saved = await review.form.begin(review.draft)(async (_method, _path, body, headers) => {
    expect(headers["If-Match"]).toBe('W/"8"');
    expect(body.parameter[1].resource.item).toEqual([
      item("description", { valueString: mine.description }),
      item("priority", { valueCoding: { code: "stat" } }),
    ]);
    return { ...remote, meta: { versionId: "9" }, priority: "stat", note: [{ text: mine.description }] };
  }, who);
  expect(saved?.summary).toBe("Latest");
});

test("review resolves competing edits independently and never reverses new changes on a later review", async () => {
  const remote = {
    ...next,
    description: "Latest",
    owner: { reference: "Practitioner/lee" },
    priority: "asap",
    extension: [tracker, assigned, label("Latest")],
  };
  const mine = { ...form.initial, summary: "Mine", clear: { assignee: true }, labels: "Mine", priority: "asap" };
  const review = await reviewEdit(form, mine, new AbortController().signal, latestReads(remote).get, who);
  expect(review.conflicts).toEqual(["summary", "assignee", "labels"]);
  expect(review.form.initial.summary).toBe("Latest");
  expect(review.draft.summary).toBe("Mine");
  const one = resolveEdit(review, "summary", "mine");
  expect(one.conflicts).toEqual(["assignee", "labels"]);
  expect(() => resolveEdit(one, "summary", "latest")).toThrow();
  const two = resolveEdit(one, "assignee", "latest");
  expect(two.draft.clear.assignee).toBeUndefined();
  expect(two.draft.assignee).toBe("lee");
  const resolved = resolveEdit(two, "labels", "latest");
  expect(resolved.conflicts).toEqual([]);
  expect(resolved.draft.labels).toBe("Latest");
  expect(resolved.draft.summary).toBe("Mine");
  const another = { ...remote, meta: { versionId: "9" }, description: "Newer", owner: undefined };
  const again = await reviewEdit(
    resolved.form,
    resolved.draft,
    new AbortController().signal,
    latestReads(another).get,
    who
  );
  expect(again.conflicts).toEqual(["summary"]);
  expect(again.draft.assignee).toBe("");
  const unchanged = resolveEdit(again, "summary", "latest");
  expect(() => unchanged.form.begin(unchanged.draft)).toThrow("Change at least one field");
});

test("explicit clear requires confirmation against competing text and remains subject to fresh form controls", async () => {
  const remote = { ...next, note: [{ text: "Revised" }] };
  const mine = { ...form.initial, clear: { description: true } };
  const signal = new AbortController().signal;
  const same = await reviewEdit(form, mine, signal, latestReads({ ...next, note: undefined }).get, who);
  expect(same.conflicts).toEqual([]);
  expect(same.draft.clear).toEqual({});
  const review = await reviewEdit(form, mine, signal, latestReads(remote).get, who);
  expect(review.conflicts).toEqual(["description"]);
  const result = resolveEdit(review, "description", "mine");
  expect(result.draft.clear.description).toBe(true);
  const protectedForm = {
    ...questionnaire,
    item: questionnaire.item.filter((x) => x.linkId !== "clear-description"),
  };
  const blocked = await reviewEdit(form, mine, signal, latestReads(next, protectedForm).get, who);
  expect(blocked.conflicts).toEqual(["description"]);
  expect(() => resolveEdit(blocked, "description", "mine")).toThrow();
  expect(resolveEdit(blocked, "description", "latest").draft.clear.description).toBeUndefined();
});

test("a changed account, permission, target or racing populate cannot rebase an edit", async () => {
  const signal = new AbortController().signal;
  const mine = { ...form.initial, summary: "Unsaved" };
  for (const bad of [
    task,
    { ...next, id: "other" },
    { ...next, identifier: [] },
    { ...next, extension: [assigned] },
  ]) {
    await expect(reviewEdit(form, mine, signal, latestReads(bad).get, who)).rejects.toThrow();
  }
  const forbidden = async (path: string) => {
    if (path === "Task/feedback") return next;
    throw new ApiError(403, {});
  };
  await expect(reviewEdit(form, mine, signal, forbidden, who)).rejects.toThrow("Edit access");
  let current = actor;
  const switched = async () => {
    current = "lee";
    return next;
  };
  await expect(reviewEdit(form, mine, signal, switched, () => current)).rejects.toThrow("Account changed");
  const racing = async (path: string) =>
    path === "Task/feedback" ? { ...next, description: "Remote update" } : reply();
  await expect(reviewEdit(form, mine, signal, racing, who)).rejects.toThrow("does not match");
  expect(mine.summary).toBe("Unsaved");
});

test("review flags a type that became unavailable without the stored type changing", async () => {
  const choices = (codes: string[]) => ({
    ...questionnaire,
    item: [...questionnaire.item, {
      linkId: "type", type: "choice", answerOption: codes.map(code => ({ valueCoding: { code } })),
    }],
  });
  const original = editForm({ ...issue, type: "a" }, actor, reply(qr, choices(["a", "b"])));
  const remote = { ...next, code: { coding: [{ system: CS_ISSUE_TYPE, code: "a" }] } };
  const review = await reviewEdit(original, { ...original.initial, type: "b", summary: "Keep this" },
    new AbortController().signal, latestReads(remote, choices(["a"])).get, who);
  expect(review.conflicts).toEqual(["type"]);
  expect(() => resolveEdit(review, "type", "mine")).toThrow();
  expect(resolveEdit(review, "type", "latest").draft).toMatchObject({ type: "a", summary: "Keep this" });
});
