import { EXT_ACTION } from "../blocks/checklist";
import { childParam } from "../childSearch";
import { EXT } from "../model";
import { compileQuery } from "../query";
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { plan, SearchError } from "./query";
import { Engine, initialize, seed } from "./store";

const sameChild = (query: string) =>
  new URLSearchParams({ [childParam]: query }).toString();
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
    "_has:Task:owner:status=completed",
    "_has:Communication:status:sender=Practitioner/p",
    "_has:Task:part-of:_has:Task:part-of:status=requested",
    "_has:Task:part-of:_include=Task:owner",
    sameChild("_sort=status"),
    sameChild("_has:Task:part-of:status=completed"),
    sameChild("status=%00"),
    sameChild("status=requested&".repeat(17)),
    sameChild("status=requested") + "&" + sameChild("owner:missing=true"),
    "rank=geNaN",
    "rank=gt3e9999",
    "rank=1.5x",
    "rank=ap2",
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
    const rank = (valueDecimal: number) => [{ url: EXT.rank, valueDecimal }];
    const comment = (id: string, parent: string) => ({
      resourceType: "Communication",
      id,
      status: "completed",
      partOf: [{ reference: "Task/" + parent }],
      sender: { reference: "Practitioner/p" },
      recipient: [{ reference: "Practitioner/q" }],
      payload: [{ contentString: "Review minutes" }],
    });
    await seed(db, [
      { scope: "private", resource: comment("hidden", "b") },
      ...[
        {
          ...task,
          id: "a",
          extension: rank(1.5),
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
          extension: rank(2.49),
          partOf: [{ reference: "Task/a" }, { reference: "Task/private" }],
          priority: "stat",
          description: "Plan, later",
          authoredOn: "2026-02-01T00:30:00+01:00",
          identifier: [{ value: "1" }],
          owner: { reference: "Practitioner/q" },
        },
        {
          ...task,
          id: "c",
          extension: rank(2.5),
          text: {
            status: "generated",
            div: '<div xmlns="http://www.w3.org/1999/xhtml">External review</div>',
          },
          status: "completed",
          description: "Earlier plan",
          authoredOn: "2026-02-01T01:00:00.500Z",
          partOf: [{ reference: "Task/a" }],
        },
        comment("one", "a"),
        comment("two", "a"),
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
        resource: {
          ...task,
          id: "private",
          description: "Plan A",
          status: "completed",
          partOf: [{ reference: "Task/a" }],
          owner: { reference: "Practitioner/q" },
        },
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
  test("a composite joins the same action on a page even without helper tokens", async () => {
    const action = (owner: string, done: boolean) => ({
      url: EXT_ACTION,
      extension: [
        {
          url: "owner",
          valueReference: { reference: "Practitioner/" + owner },
        },
        { url: "done", valueBoolean: done },
      ],
    });
    const resource = {
      resourceType: "Composition",
      id: "minutes",
      date: "2026-01-12T00:00:00Z",
      title: "Minutes",
      type: { text: "Meeting" },
      status: "final",
      author: [{ reference: "Practitioner/p" }],
      extension: [action("p", false), action("q", true), action("q", false)],
    };
    await seed(db, [
      { resource, scope: "public" },
      {
        scope: "private",
        resource: { ...resource, id: "closed", extension: [action("p", true)] },
      },
    ]);
    const count = async (query: string) =>
      (
        await engine.search(
          { actor: "viewer", epoch: "1", scopes: ["public"] },
          "Composition?" + query
        )
      ).total;
    expect(await count("action-owner=Practitioner/p&action-done=true")).toBe(1);
    expect(await count("action-owner-state=Practitioner/p$true")).toBe(0);
    expect(await count("action-owner-state=Practitioner/p$false")).toBe(1);
    expect(await count("action-owner-state=Practitioner/q$false")).toBe(1);
    expect(
      await count("action-owner-state=Practitioner/p$true,Practitioner/q$true")
    ).toBe(1);
    await expect(count("action-owner-state=Practitioner/p")).rejects.toThrow(
      "Expected Practitioner"
    );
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
  test("executes the issue compiler's encoded hasChild branch directly", async () => {
    const compiled = compileQuery(
      'hasChild = "text ~ External AND resolution IS EMPTY" AND done = false',
      {
        me: "p",
        trackers: [],
        userByName: () => undefined,
        issueIdByKey: () => undefined,
        spaceIdByKey: () => undefined,
      }
    );
    const result = await engine.search(
      { actor: "viewer", epoch: "1", scopes: ["public"] },
      compiled.branches![0]
    );
    expect(result.entry.map((e) => e.resource.id)).toEqual(["a"]);
  });
  test("same-child matching applies delegation to the child as well as the parent", async () => {
    const query = "Task?" + sameChild("status=completed&owner=Practitioner/q");
    const viewer = {
      actor: "viewer",
      epoch: "1",
      scopes: ["public", "private"],
    };
    expect((await engine.search(viewer, query)).total).toEqual(1);
    expect(
      (await engine.search({ ...viewer, only: ["Practitioner/q"] }, query))
        .total
    ).toEqual(0);
    expect(
      (await engine.search({ ...viewer, only: ["Task/private"] }, query)).total
    ).toEqual(1);
  });
  for (const [path, ids] of [
    [
      "Task?_has:Task:part-of:status=completed&_has:Task:part-of:owner=Practitioner/q",
      "a",
    ],
    ["Task?" + sameChild("status=completed&owner=Practitioner/q"), ""],
    ["Task?" + sameChild("status=completed&owner:missing=true"), "a"],
    [
      "Task?" +
        sameChild("_text=External&resolution:missing=true") +
        "&status=requested",
      "a",
    ],
    ["Task?" + sameChild("_text=External&status=requested"), ""],
    ["Task?_has:Communication:part-of:sender=Practitioner/p", "a"],
    ["Task?_has:Communication:part-of:recipient=Practitioner/q", "a"],
    ["Task?_has:Communication:part-of:_content=review", "a"],
    ["Communication?_content=minutes", "one two"],
    ["Task?rank=2", "a b"],
    ["Task?rank=2.0", ""],
    ["Task?rank=ne2", "c"],
    ["Task?rank=eq249e-2", "b"],
    ["Task?rank=ge1.5&rank=lt2.5", "a b"],
    ["Task?rank=gt1.5&rank=le2.5", "b c"],
    ["Task?priority-order=1,4", "a b c"],
    ["Task?authored-on=2026", "a b c"],
    ["Task?owner:not=Practitioner/q", "a c"],
    ["Task?status:not=completed,cancelled", "a b"],
    ["Task?identifier=urn:one|1,|1", "a b"],
    ["Task?identifier=|1", "b"],
    ["Task?identifier=urn:one|&identifier=urn:two|2", "a"],
    ["Task?identifier:not=urn:one|1,urn:three|2", "b c"],
    ["Task?owner=Practitioner/p,Practitioner/q", "a b"],
    ["Task?owner:Practitioner.family=te", "a"],
    ["Task?part-of:Task.identifier=1", "b c"],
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
