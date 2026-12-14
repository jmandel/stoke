import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { plan, SearchError } from "./query";
import { Engine, initialize, seed } from "./store";

const taskPlan = (query: string) => plan("Task", new URLSearchParams(query));

test("window and projection controls leave the complete result available to the store", () => {
  expect(
    taskPlan("_offset=25&_count=1000&_elements=id,status,id")
  ).toMatchObject({
    offset: 25,
    count: 1000,
    elements: ["id", "status"],
  });
  expect(taskPlan("_summary=count&_count=3").count).toBe(0);
  expect(taskPlan("_count=3&_summary=count").count).toBe(0);
  expect(taskPlan("").offset).toBe(0);
  expect(taskPlan("").elements).toBeUndefined();
});

test("reject unknown types, malformed controls, modifiers and values before SQL", () => {
  expect(() => plan("NotAKind", new URLSearchParams())).toThrow(SearchError);
  for (const q of [
    "_sort=-modified,unknown",
    "_count=1001",
    "_offset=-1",
    "_offset=1&_offset=2",
    "_elements=id,status.foo",
    "_summary=data",
    "_include=Task:status",
    "status=a,,b",
    "status=|",
    "identifier=a|b|c",
    "status:contains=x",
    "status:not:extra=a",
    "owner=Task/a",
    "owner:missing=1",
    "owner=Practitioner/a|1",
    "modified=ge2025-02-29",
    "modified=ap2026",
    "modified=2026-02-01T29:00:00Z",
  ])
    expect(() => taskPlan(q)).toThrow(SearchError);
});

test("punctuation remains data in string search", () => {
  const raw = "a%' OR 1=1 --";
  const query = plan("Task", new URLSearchParams({ "summary:contains": raw }));
  expect(query.values).toContain(raw);
  expect(query.sql).not.toContain(raw);
});

const url = process.env.ENGINE_TEST_DB;
describe.skipIf(!url)("Scoped query results", () => {
  let db: SQL, engine: Engine;
  beforeAll(async () => {
    const dsn = new URL(url!);
    const name = "search_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url!);
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    dsn.pathname = "/" + name;
    db = new SQL(dsn.href);
    await initialize(db);
    const task = {
      resourceType: "Task",
      status: "requested",
      intent: "order",
      priority: "routine",
    };
    await seed(db, [
      ...[
        {
          ...task,
          id: "a",
          description: "Plan 100%_Now",
          authoredOn: "2026-01",
          identifier: [
            { system: "urn:one", value: "1" },
            { system: "urn:two", value: "2" },
          ],
          owner: { reference: "Practitioner/p" },
        },
        {
          ...task,
          id: "b",
          priority: "stat",
          description: "Plan, later",
          authoredOn: "2026-02-01T00:30:00+01:00",
          identifier: [{ value: "1" }],
          owner: { reference: "Practitioner/q" },
        },
        {
          ...task,
          id: "c",
          status: "completed",
          description: "Earlier plan",
          authoredOn: "2026-02-01T01:00:00.500Z",
          partOf: [{ reference: "Task/a" }],
        },
        { resourceType: "Practitioner", id: "p", name: [{ family: "Test" }] },
        {
          resourceType: "QuestionnaireResponse",
          id: "qr",
          status: "completed",
          questionnaire: "urn:question|1",
        },
        {
          resourceType: "Questionnaire",
          id: "q",
          status: "active",
          url: "urn:question",
        },
      ].map((resource) => ({ resource, scope: "public" })),
      {
        scope: "private",
        resource: { ...task, id: "private", description: "Plan A" },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "q",
          name: [{ family: "Test" }],
        },
      },
    ]);
    engine = new Engine(db, "http://localhost/fhir");
  });
  afterAll(async () => {
    await db?.close();
  });
  test("projection survives a cursor after an offset jump and count-only has no next link", async () => {
    const access = { actor: "viewer", epoch: "1", scopes: ["public"] };
    const first = await engine.search(
      access,
      "Task?_sort=_id&_count=1&_offset=1&_elements=description"
    );
    const last = await engine.search(access, first.link[1].url);
    expect(first.total).toBe(3);
    expect(last.total).toBe(3);
    expect(last.link).toHaveLength(1);
    expect(first.entry[0].resource.id).toBe("b");
    expect(last.entry[0].resource.id).toBe("c");
    for (const bundle of [first, last]) {
      expect(bundle.entry).toHaveLength(1);
      const resource = bundle.entry[0].resource;
      expect(resource.description).toBeDefined();
      expect(resource.priority).toBeUndefined();
      expect(resource.meta.tag[0].code).toBe("SUBSETTED");
    }
    const summary = await engine.search(
      access,
      "Task?status=requested&_summary=count"
    );
    expect(summary.total).toBe(2);
    expect(summary.entry).toHaveLength(0);
    expect(summary.link).toHaveLength(1);
  });
  for (const [path, ids] of [
    ["Task?authored-on=2026", "a b c"],
    ["Task?owner:not=Practitioner/q", "a c"],
    ["Task?status:not=completed,cancelled", "a b"],
    ["Task?identifier=urn:one|1,|1", "a b"],
    ["Task?identifier=|1", "b"],
    ["Task?identifier=urn:one|&identifier=urn:two|2", "a"],
    ["Task?identifier:not=urn:one|1,urn:three|2", "b c"],
    ["Task?owner=Practitioner/p,Practitioner/q", "a b"],
    ["Task?owner:Practitioner.family=te", "a"],
    ["Task?part-of:Task.identifier=1", "c"],
    ["Task?owner:missing=true", "c"],
    ["Task?owner:missing=false", "a b"],
    ["Task?summary=pl", "a b"],
    ["Task?summary:exact=plan%5C,%20later", ""],
    ["Task?summary:exact=Plan%5C,%20later", "b"],
    ["Task?summary:contains=%25_now", "a"],
    ["Task?authored-on=eq2026-01", "a b"],
    ["Task?authored-on=ge2026-02&authored-on=lt2026-03", "c"],
    ["Task?authored-on=gt2026-01-31", "c"],
    ["Task?authored-on=2026-02-01T01:00:00.5Z", "c"],
    ["Task?authored-on=le2026-01", "a b"],
    ["Task?_sort=priority-order,-_id", "b c a"],
    ["Task?_sort=-authored-on,_id", "c b a"],
    ["Task?_id=c,b&_sort=-_id", "c b"],
    ["Questionnaire?url=urn:question", "q"],
    ["QuestionnaireResponse?questionnaire=urn:question", "qr"],
    ["QuestionnaireResponse?questionnaire=urn:question|2", ""],
    ["QuestionnaireResponse?questionnaire=urn:question|1", "qr"],
  ])
    test(path, async () => {
      const result = await engine.search(
        { actor: "viewer", epoch: "1", scopes: ["public"] },
        path
      );
      expect(result.entry.map((e) => e.resource.id).join(" ")).toEqual(ids);
    });
});
