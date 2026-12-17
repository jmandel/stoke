import { EXT_ACTION } from "../blocks/checklist";
import { childParam } from "../childSearch";
import { EXT } from "../model";
import { compileQuery, issueSearchPath } from "../query";
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { plan, SearchError } from "./query";
import { disallowsTokenSystem } from "./search/traversal";
import { parametersFor } from "./metadata";
import { transaction } from "./commit";
import { type Access, Engine, initialize, scopedRead, seed } from "./store";

const sameChild = (query: string) =>
  new URLSearchParams({ [childParam]: query }).toString();
const taskPlan = (query: string) => plan("Task", new URLSearchParams(query));

test("directory parameters make polymorphic name chains require an explicit target", () => {
  for (const [kind, field] of [["Task", "owner"], ["Communication", "sender"]]) {
    for (const query of [(path: string) => path + "=SMART", (path: string) => "_filter=" + path + " sw SMART"]) {
      const compile = (path: string) => plan(kind, new URLSearchParams(query(path)));
      expect(() => compile(field + ".name")).toThrow("Expected unambiguous chain target");
      for (const target of ["Organization", "Practitioner"])
        expect(() => compile(field + ":" + target + ".name")).not.toThrow();
      expect(() => compile(field + ".family")).not.toThrow();
    }
  }
});

test("tracker alternatives share a bounded plan for the ordered issue table", () => {
  function listing(count: number) {
    const tracker = Array.from({ length: count }, (_, i) => "Basic/project-" + i).join(",");
    const query = new URLSearchParams({
      tracker, "status:not": "completed,cancelled", _sort: "-modified,_id",
      _maxresults: "25", _count: "25", _total: "accurate",
    });
    const options = { base: "https://example.org/fhir", taskOrders: true };
    return plan("Task", query, undefined, true, options);
  }
  const small = listing(3);
  expect(small.groupedTotal).toBeDefined();
  // Increasing the number of trackers should change the bind data only.
  expect(listing(1000).sql).toBe(small.sql);
});

test("reader examples in the search guide compile", async () => {
  const guide = await Bun.file(new URL("../../docs/engine-search.md", import.meta.url)).text();
  const examples = [...guide.matchAll(/^`{3}http\n([\s\S]*?)\n`{3}/gm)]
    .flatMap((block) => block[1].split("\n"));
  expect(examples.length).toBeGreaterThan(0);
  for (const line of examples) {
    const [kind, params] = line.split("?");
    expect(() => plan(kind, new URLSearchParams(params)), line).not.toThrow();
  }
});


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
    "_count=",
    "_offset=",
    "_sort=",
    "_summary=",
    "_total=",
    "_elements=",
    "_filter=",
    "_include=",
    "_maxresults=",
    "bogus=",
    "status:bogus=",
    "status:contains=",
    "owner.bogus=",
    "_has:Task:owner:status=",
    "_id=Task/a",
    "_id=urn:other|a",
    "_id=|",
    "_id=|Task/a",
    '_filter=_profile eq "urn:p|1|bogus"',
    "_count=1001",
    "_maxresults=8&_count=8",
    "_maxresults=9&_count=8&_total=none",
    "_offset=-1",
    "_offset=1&_offset=2",
    "_elements=id,status.foo",
    "_summary=other",
    "_summary=true&_elements=id",
    "_summary=text&_include=Task:owner",
    "_include=Task:status",
    "_has:Task:owner:status=completed",
    "_has:Communication:status:sender=Practitioner/p",
    "_has:Task:part-of:".repeat(11) + "status=requested",
    "_has:Task:part-of:" + "part-of.".repeat(9) + "owner.family=test",
    "owner._id=p",
    "part-of:Practitioner.family=test",
    "modified=po2026",
    "_has:Task:part-of:_include=Task:owner",
    sameChild("_sort=status"),
    sameChild("_has:Task:part-of:status=completed"),
    sameChild("status=%00"),
    sameChild("status=requested&".repeat(17)),
    sameChild("status=requested") + "&" + sameChild("owner:missing=true"),
    "rank=geNaN",
    "rank=gt3e9999",
    "rank=1.5x",
    "rank=co2",
    "status=a,,b",
    "status=|",
    "identifier=a|b|c",
    "status:contains=x",
    "status:not:extra=a",
    "owner=Task/a",
    "owner:Task=a",
    "owner:Practitioner=Organization/p",
    "owner:Practitioner=p|q",
    "owner:missing=1",
    "owner=Practitioner/a|1",
    "modified=ge2025-02-29",
    "modified=co2026",
    "modified=2026-02-01T29:00:00Z",
  ])
    expect(() => taskPlan(q)).toThrow(SearchError);
});

test("R4-005 disallows pipe token syntax for boolean, uri and ContactPoint sources", () => {
  const param = (kind: string, code: string) => parametersFor(kind).find((p) => p.code === code)!;
  expect(disallowsTokenSystem(param("Practitioner", "active"))).toBe(true);
  expect(disallowsTokenSystem(param("Group", "actual"))).toBe(true);
  expect(disallowsTokenSystem(param("Composition", "action-done"))).toBe(true);
  expect(disallowsTokenSystem({ type: "token", expression: "Practitioner.telecom" })).toBe(true);
  expect(disallowsTokenSystem({ type: "token", expression: "Practitioner.telecom.where(system='email')" })).toBe(true);
  expect(disallowsTokenSystem({ type: "token", expression: "Subscription.channel.endpoint" })).toBe(true);
  expect(disallowsTokenSystem({ type: "token", expression: "ValueSet.url" })).toBe(true);
  expect(disallowsTokenSystem(param("Practitioner", "identifier"))).toBe(false);
  expect(disallowsTokenSystem(param("Task", "code"))).toBe(false);
  expect(disallowsTokenSystem(param("Task", "status"))).toBe(false);
  expect(disallowsTokenSystem(param("Resource", "_id"))).toBe(false);
  expect(disallowsTokenSystem(param("Composition", "action-owner-done"))).toBe(false);

  // Valid bare values succeed across ordinary, :not, _filter and chains.
  for (const [kind, q] of [
    ["Practitioner", "active=true"],
    ["Practitioner", "active=false"],
    ["Practitioner", "active=true,false"],
    ["Practitioner", "active:not=true"],
    ["Practitioner", "_filter=active eq true"],
    ["Practitioner", "_filter=active ne false"],
    ["Group", "actual=true"],
    ["Group", "actual:not=false"],
    ["Group", "_filter=actual eq true"],
    ["Composition", "action-done=true"],
    ["Composition", "action-done:not=false"],
    ["Composition", "_filter=action-done eq false"],
    ["Task", "owner:Practitioner.active=true"],
    ["Task", "_filter=owner:Practitioner.active eq true"],
    ["Practitioner", "_has:Group:member:actual=true"],
    ["Task", "_has:Composition:subject:action-done=false"],
  ]) {
    expect(() => plan(kind, new URLSearchParams(q)), `${kind}?${q}`).not.toThrow();
  }

  // Empty system (|true), supplied system (urn:example|true), and system-only (urn:example|) all fail.
  for (const [kind, q] of [
    ["Practitioner", "active=|true"],
    ["Practitioner", "active=urn:example|true"],
    ["Practitioner", "active=urn:example|"],
    ["Practitioner", "active=true,|false"],
    ["Practitioner", "active:not=|true"],
    ["Practitioner", "active:not=urn:example|true"],
    ["Practitioner", "_filter=active eq |true"],
    ["Practitioner", "_filter=active eq urn:example|true"],
    ["Practitioner", "_filter=active ne urn:example|true"],
    ["Practitioner", "_filter=active exact |false"],
    ["Group", "actual=|true"],
    ["Group", "actual=urn:example|true"],
    ["Group", "actual:not=urn:example|false"],
    ["Group", "_filter=actual eq |true"],
    ["Composition", "action-done=|true"],
    ["Composition", "action-done=urn:example|true"],
    ["Composition", "action-done:not=|false"],
    ["Composition", "_filter=action-done eq urn:example|false"],
    ["Task", "owner:Practitioner.active=|true"],
    ["Task", "owner:Practitioner.active=urn:example|true"],
    ["Task", "_filter=owner:Practitioner.active eq urn:example|true"],
    ["Practitioner", "_has:Group:member:actual=|true"],
    ["Task", "_has:Composition:subject:action-done=urn:example|false"],
  ]) {
    expect(() => plan(kind, new URLSearchParams(q)), `${kind}?${q}`).toThrow(SearchError);
  }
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
    const field = (name: string, code: string) => ({
      url: EXT.issueField,
      extension: [{ url: "index", valueCoding: { system: "https://stoke.exe.xyz/fhir/field/" + name, code } }],
    });
    const rank = (valueDecimal: number) => [{ url: EXT.rank, valueDecimal }];
    const comment = (id: string, parent: string) => ({
      resourceType: "Communication",
      id,
      status: "completed",
      sent: "2026-03-02T09:00:00Z",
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
          lastModified: "2026-01-01T01:00:00+01:00",
          extension: [...rank(1.5), field("workgroup", "A"), field("specification", "test,1"), field("specification", "a|b")],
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
          lastModified: "2026-01-01T00:00:00Z",
          extension: [...rank(2.49), field("workgroup", "B"), field("workgroup", "A"), field("specification", "A")],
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
          extension: [...rank(2.5), field("workgroup", "z".repeat(600))],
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
        {
          resourceType: "MeasureReport",
          id: "mr",
          status: "complete",
          type: "individual",
          measure: "https://example.org/Measure/m|1",
          period: { start: "2026-01-01", end: "2026-01-31" },
        },
      ].map((resource) => ({ resource, scope: "public" })),
      {
        scope: "private",
        resource: {
          ...task,
          id: "private",
          extension: [field("workgroup", "A")],
          lastModified: "2026-02-01",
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
  test("batch resolves one grant and preserves individual read, include, count and paging semantics", async () => {
    const access = { actor: "viewer", epoch: "1", scopes: ["public"] };
    const request = (paths: string[]) => new Request("http://localhost/fhir", {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({
        resourceType: "Bundle", type: "batch",
        entry: paths.map(url => ({ request: { method: "GET", url } })),
      }),
    });
    let grants = 0;
    const resolve = async () => { grants++; return access; };
    const paths = [
      "Task/a", "Task/private", "Task?unknown=1", "Task?_sort=_id&_count=1",
      "Communication?_content=minutes&_include=Communication:part-of",
      "Task?_summary=count", "Task/a/_history/1", "Task?_filter=status%20pr%20true",
    ];
    expect((await engine.handle(request([...paths, "Task/$create"]), resolve)).status).toBe(400);
    expect(grants).toBe(0);
    const response = await engine.handle(request(paths), resolve);
    expect(response.status).toBe(200);
    expect(grants).toBe(1);
    const reply: any = await response.json();
    expect(reply.type).toBe("batch-response");
    expect(reply.entry.map((e: any) => Number.parseInt(e.response.status))).toEqual([200,404,400,200,200,200,200,200]);
    for (const index of [1,2]) {
      expect(reply.entry[index].resource).toBeUndefined();
      expect(reply.entry[index].response.outcome.resourceType).toBe("OperationOutcome");
    }
    for (const index of [0,4,5,6,7]) {
      const direct = await engine.handle(new Request("http://localhost/fhir/" + paths[index]), access);
      expect(reply.entry[index].resource).toEqual(await direct.json());
    }
    expect(reply.entry[5].resource.total).toBe(3);
    const page = reply.entry[3].resource;
    expect(page.entry[0].resource.id).toBe("a");
    const next = page.link.find((l: any) => l.relation === "next").url;
    expect((await engine.search(access, next)).entry[0].resource.id).toBe("b");
    expect((await engine.handle(new Request(next), { ...access, epoch: "2" })).status).toBe(410);
  });
  test("a commit during grant resolution is visible only to the next batch", async () => {
    const access = { actor: "viewer", epoch: "1", scopes: ["public"] };
    const key = "Communication/batch-test";
    const post = () => new Request("http://localhost/fhir/", {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({
        resourceType: "Bundle", type: "batch",
        entry: [key, "Communication?_id=batch-test&_summary=count"].map(url => ({ request: { method: "GET", url } })),
      }),
    });
    const write = (create: boolean) => transaction(db, { actor: "writer", scope: "public" }, {
      resourceType: "Bundle", type: "transaction",
      entry: [{
        request: { method: create ? "PUT" : "DELETE", url: key },
        ...(create && { resource: { resourceType: "Communication", id: "batch-test", status: "completed" } }),
      }],
    });
    const before: any = await (await engine.handle(post(), async () => {
      await write(true);
      return access;
    })).json();
    try {
      expect(before.entry[0].response.status).toBe("404");
      expect(before.entry[1].resource.total).toBe(0);
      const after: any = await (await engine.handle(post(), access)).json();
      expect(after.entry[0].resource.id).toBe("batch-test");
      expect(after.entry[1].resource.total).toBe(1);
    } finally {
      await write(false);
    }
  });
  test("typed references match the target and its versions, within the reader grant", async () => {
    const links = ["Task/topic", "Task/topic/_history/2", "Task/topic2/_history/2", "Task/topic/_history/3",
      "Task/topic/_history/" + "x".repeat(4000), "Task/topic/_history0/_history/4",
      "Task/topic/_history./_history/5"];
    await seed(db, links.map((reference, i) => ({
      scope: i === 3 ? "private" : "public",
      resource: {
        resourceType: "Communication", id: "link" + i, status: "completed",
        partOf: [{ reference }],
      },
    })));
    const ids = async (ref: string, scopes = ["public"]) => {
      const result = await engine.search({ actor: "viewer", epoch: "1", scopes },
        "Communication?part-of=" + encodeURIComponent(ref) + "&_sort=_id");
      return result.entry.map((e:any) => e.resource.id);
    };
    expect(await ids("Task/topic")).toEqual(["link0", "link1", "link4"]);
    expect(await ids("Task/topic/_history/2")).toEqual(["link1"]);
    expect(await ids("Task/topic", ["public","private"])).toEqual(["link0", "link1", "link3", "link4"]);
  });
  test("ordered text previews include only visible parents of the returned matches", async () => {
    for (const scopes of [["public"], ["private","public"]]) {
      const access = {actor:"viewer", epoch:"1", scopes};
      for (const count of [1,5]) for (const text of ["minutes", '"Review minutes"', "unrelated"]) {
        const path = "Communication?_sort=-sent,_id&_include=Communication:part-of&payload-text=" +
          encodeURIComponent(text) + "&_count=" + count;
        const full = await engine.search(access,path);
        const preview = await engine.search(access,path+"&_total=none&_maxresults="+count);
        expect(preview.entry).toEqual(full.entry);
        const later = path+"&_offset=1";
        const next = await engine.search(access,later+"&_total=none&_maxresults="+count);
        expect(next.entry).toEqual((await engine.search(access,later)).entry);
        expect(next.total).toBeUndefined();
        expect(preview.link.map(l => l.relation)).toEqual(["self"]);
        if (text === "minutes") expect(preview.entry.some(e=>e.search.mode==="include")).toBe(true);
      }
    }
  });
  test("bounded previews preserve visibility, UTC ties and missing values without a cursor", async () => {
    for (const scopes of [["public"], ["private", "public"]]) {
      const access = { actor: "viewer", epoch: "1", scopes };
      for (const count of [1, 2, 4]) {
        const path = "Task?_sort=-modified,_id&_count=" + count;
        const full = await engine.search(access, path);
        const preview = await engine.search(access, path + "&_total=none&_maxresults=" + count);
        expect(preview.entry).toEqual(full.entry);
        expect(preview.link.map(l => l.relation)).toEqual(["self"]);
        expect(preview.total).toBeUndefined();
        for (const offset of [0, 1, 8]) {
          const page = path + "&_total=accurate&_offset=" + offset;
          const window = await engine.search(access, page + "&_maxresults=" + count);
          const noCount = await engine.search(access, path+"&_total=none&_offset="+offset+"&_maxresults="+count);
          expect(noCount.entry).toEqual(window.entry);
          expect(noCount.total).toBeUndefined();
          expect(noCount.link.map(l=>l.relation)).toEqual(["self"]);
          expect(window.total).toBe(full.total);
          expect(window.entry).toEqual((await engine.search(access, page)).entry);
          expect(window.link.map(l => l.relation)).toEqual(["self"]);
        }
        expect(full.total).toBe(scopes.length + 2);
      }
    }
  });
  test("recent publications skip templates, private pages and archived pages and preserve ties", async () => {
    await seed(db, ["template","hidden","archived","a","b"].map((id,i) => ({
      scope: id === "hidden" ? "private" : "public",
      resource: {
        resourceType:"Composition", id, title:id, status:"final",
        type:{coding:[{code:i===0 ? "wiki-template" : "wiki-page"}]},
        category:id==="archived" ? [{coding:[{code:"archived"}]}] : undefined,
        date:i<3 ? "2026-04-02T12:00:00Z" : "2026-04-01T12:00:00Z",
        author:[{display:"Author"}],
      },
    })));
    for (const scopes of [["public"],["public","private"]]) {
      const reader = { actor:"reader", epoch:"1", scopes };
      for (const count of [1,2,8]) {
        const path = "Composition?type=wiki-page&status=amended,final&category:not=archived&_sort=-date&_count="+count;
        const preview = await engine.search(reader,path+"&_total=none&_maxresults="+count);
        expect(preview.entry).toEqual((await engine.search(reader,path)).entry);
        for (const title of ["A","hidden","xyz"]) {
          const search = path + "&title:contains=" + title;
          expect((await engine.search(reader,search+"&_total=none&_maxresults="+count)).entry)
            .toEqual((await engine.search(reader,search)).entry);
        }
        expect(preview.entry.map(e=>e.resource.id)).toEqual((scopes.length===1 ? ["a","b"] : ["hidden","a","b"]).slice(0,count));
      }
    }
  });
  test("ordered title probes preserve other terms, restricted keys, offsets and fallback", async () => {
    await seed(db, ["a","b","c","d","e"].map((id, i) => ({
      scope: i === 1 || i === 2 ? "private" : "public",
      resource: {
        resourceType:"Composition", id:"probe-"+id, title:"Probe minutes "+id, status:"final",
        type:{coding:[{code:"wiki-page"}]}, author:[{display:"Author"}],
        text:{status:"generated", div:'<div xmlns="http://www.w3.org/1999/xhtml">'+(i ? "decision" : "agenda")+'</div>'},
        date:"2026-05-01T12:00:00Z",
      },
    })));
    const reader = {actor:"reader",epoch:"1",scopes:["public","private"],only:["Composition/probe-c"]};
    for (const count of [1, 8]) {
      const path = "Composition?title:contains=MINUTES&title:contains=probe&_text=decision&_sort=-date,_id&_count="+count;
      const expected = ["probe-c","probe-d","probe-e"];
      for (const offset of [0,1,3]) {
        const result = await engine.search(reader,path+"&_total=none&_maxresults="+count+"&_offset="+offset);
        expect((result.entry ?? []).map(e=>e.resource.id)).toEqual(expected.slice(offset, offset+count));
      }
    }
  });
  test("page headers preserve primitive shadows, modifiers, lexical decimals and full-resource fallbacks", async () => {
    const page = {
      resourceType: "Composition", id: "header-detail", title: "Header test", status: "final",
      type: { coding: [{code:"wiki-page"}] }, author: [{display:"Author"}], date:"2026-04-01T00:00:00Z",
      _title: { extension: [{ url:"urn:title", valueString:"secondary" }] },
      extension: [{ url:"urn:test", valueString:"outside header" }],
      modifierExtension: [{ url:"urn:modifier", valueDecimal:1.25 }],
      text: {status:"generated", div:'<div xmlns="http://www.w3.org/1999/xhtml">narrativeword</div>'},
      section: [{title:"section content"}],
    };
    await seed(db, [{scope:"public", resource:page}]);
    const grant = {actor:"reader",epoch:"1",scopes:["public"]};
    const path = "Composition?_id=header-detail";
    const [stored] = await db`select body,(public.composition_header_body(
      '{"resourceType":"Composition","_title":{"x":1.200},"section":[],"value":12000000000000001}'::text)).body as exact
      from composition_header where key='Composition/header-detail'`;
    expect(JSON.parse(stored.body)).toMatchObject({ _title:page._title, modifierExtension:page.modifierExtension });
    expect(stored.body).not.toContain("outside header");
    expect(stored.exact).toBe('{"resourceType":"Composition","_title":{"x":1.200},"value":12000000000000001}');
    const projected = (await engine.search(grant,path+"&_elements=title")).entry[0].resource;
    expect(projected).toMatchObject({title:page.title,_title:page._title,modifierExtension:page.modifierExtension});
    expect(projected.section).toBeUndefined();
    expect(projected.meta.tag[0].code).toBe("SUBSETTED");
    expect((await engine.search(grant,path)).entry[0].resource).toMatchObject(page);
    for (const field of ["extension","text","section"] as const) {
      expect((await engine.search(grant,path+"&_elements="+field)).entry[0].resource[field]).toEqual(page[field]);
      const typed = (await engine.search(grant,path+"&_elements=Composition."+field)).entry[0].resource;
      expect(typed[field]).toEqual(page[field]);
      expect(typed).toMatchObject({status:"final",title:page.title,_title:page._title,author:page.author});
    }
    const other = (await engine.search(grant,path+"&_elements=Task.text,Task.extension")).entry[0].resource;
    expect(other.text).toBeUndefined();
    expect(other.extension).toBeUndefined();
    expect(other.title).toBe(page.title);
    const snippet = await engine.search(grant,path+"&_elements=title&_text=narrativeword&_stoke-excerpt=true&_total=none&_count=1&_maxresults=1");
    expect(snippet.entry[0].search.extension?.[0]?.valueString).toContain("narrativeword");
  });

  test("authorized page headers pin revisions across edits, missing projections and deletions", async () => {
    const page = (id:string) => ({
      resourceType:"Composition", id:"header-"+id, title:"original-"+id, status:"final",
      type:{coding:[{code:"wiki-page"}]}, author:[{display:"Author"}], date:"2026-04-01T00:00:00Z",
    });
    await seed(db, ["a","b","c","d","e"].map(id => ({
      scope: id === "d" || id === "e" ? "private" : "public", resource:page(id),
    })));
    const grant = {actor:"reader",epoch:"1",scopes:["public","private"],only:["Composition/header-d"]};
    const ids = await scopedRead(db, grant, tx => tx`select key from composition_header
      where key in ('Composition/header-d','Composition/header-e')`);
    expect(ids.map((r:{key:string})=>r.key)).toEqual(["Composition/header-d"]);
    const path = "Composition?_id=header-a,header-b,header-c,header-d,header-e&_elements=title&_sort=_id";
    const first = await engine.search(grant,path+"&_count=2");
    expect(first.total).toBe(4);
    const write = (remove:boolean) => transaction(db, {actor:"writer",scope:"public"}, {
      resourceType:"Bundle", type:"transaction", entry:[{
        request:{method:remove ? "DELETE" : "PUT", url:"Composition/header-c"},
        ...(!remove && {resource:{...page("c"),title:"revised-c"}}),
      }],
    });
    await write(false);
    expect((await engine.search(grant,path)).entry.map(e=>e.resource.title))
      .toEqual(["original-a","original-b","revised-c","original-d"]);
    const pinned = await engine.search(grant,path+"&_count=2");
    await write(true);
    await db`delete from composition_header where key='Composition/header-d'`;
    for (const [cursor, title] of [[first,"original-c"],[pinned,"revised-c"]] as const) {
      const resumed = await engine.search(grant,cursor.link[1].url);
      expect(resumed.entry.map(e=>e.resource.title)).toEqual([title,"original-d"]);
    }
    expect((await engine.search(grant,path)).entry.map(e=>e.resource.id)).toEqual(["header-a","header-b","header-d"]);
    const [head] = await db`select version,body from composition_header where key='Composition/header-c'`;
    expect(head.version).toBe(3);
    expect(head.body).toBeNull();
  });

  test("ordered page titles AND separate OR groups before paging, with literal escapes and scope", async () => {
    const titles = ["OO, Inc minutes", "OO minutes", "All hands notes", "All hands", "Other minutes", "OO notes"];
    await seed(db, titles.map((title, i) => ({
      scope: i === 1 ? "private" : "public",
      resource: {
        resourceType:"Composition", id:"group-"+i, title, status:"final",
        type:{coding:[{code:"wiki-page"}]}, author:[{display:"Author"}],
        subject:{reference:i===2 ? "Group/b" : "Group/a"}, date:"2026-05-01T12:00:00Z",
      },
    })));
    const match = async (query: string, ids: number[], scopes = ["public"]) => {
      const reader = { actor:"reader", epoch:"1", scopes };
      const path = "Composition?type=wiki-page&_sort=-date,_id&title:contains=" + query;
      const keys = ids.map(i => "group-" + i);
      const all = await engine.search(reader, path + "&_total=accurate");
      expect(all.entry.map(e=>e.resource.id)).toEqual(keys);
      for (const offset of [0,1,ids.length]) {
        const page = await engine.search(reader, path + "&_count=2&_total=none&_maxresults=2&_offset=" + offset);
        expect((page.entry ?? []).map(e=>e.resource.id)).toEqual(keys.slice(offset,offset+2));
      }
    };
    const both = "oo,ALL,oo&title:contains=Minutes,notes";
    await match(both, [0,2,5]);
    await match(both, [0,1,2,5], ["public","private"]);
    await match(both+"&subject=Group/a", [0,5]);
    await match("oo,all&title:contains=notes", [2,5]);
    await match("oo\\, inc,hands", [0,2,3]);
  });
  test("title search intersects visible page subjects and authors before paging", async () => {
    await seed(db, ["a", "b", "hidden", "other"].map((id,i) => ({
      scope: id === "hidden" ? "private" : "public",
      resource: {
        resourceType:"Composition", id:"scope-"+id, title:"Weekly minutes", status:"final",
        type:{coding:[{code:"wiki-page"}]},
        subject:{reference:["Group/a/_history/2","Group/b","Group/a","Group/ab"][i]},
        date:"2026-04-01T12:00:00Z",
        author:[{reference:i===1 ? "Practitioner/two" : "Practitioner/one"}],
      },
    })));
    const search = async (filter:string, scopes=["public"]) => {
      const path = "Composition?title:contains=MIN&title:contains=week&_sort=-date,_id&"+filter;
      const result = await engine.search({actor:"reader",epoch:"1",scopes},
        path+"&_count=10&_total=none&_maxresults=10");
      return result.entry.map(e=>e.resource.id.replace(/^scope-/,""));
    };
    expect(await search("subject=Group/a,Group/b")).toEqual(["a","b"]);
    expect(await search("subject=Group/a,Group/b&author=Practitioner/two")).toEqual(["b"]);
    expect(await search("author=Practitioner/one&subject=Group/a", ["public","private"])).toEqual(["a","hidden"]);
    expect(await search("subject=Group/a&subject=Group/b")).toEqual([]);
    expect(await search("subject=Group/a/_history/3")).toEqual([]);
    expect(await search("subject:not=Group/a")).toEqual(["b","other"]);
  });
  test("title reference tags follow current terms and match the fallback in one reader snapshot", async () => {
    const key = "Composition/board";
    const page = (group: string) => ({
      resourceType: "Composition", id: "board", title: "Planning board", status: "final",
      type: { text: "minutes" }, date: "2026-04-01T12:00:00Z",
      subject: { reference: "Group/" + group + "/_history/1" },
      author: [{ reference: "Practitioner/" + group }, { reference: "Practitioner/shared" }],
    });
    const grant = {actor: "reader", epoch: "1", scopes: ["public"]};
    const write = (group?: string) => transaction(db, {actor:"writer", scope:"public"}, {
      resourceType: "Bundle", type: "transaction", entry: [{
        request: {method:group ? "PUT" : "DELETE", url:key},
        ...(group && {resource:page(group)}),
      }],
    });
    const check = (where: string, matches: boolean, tags: number) =>
      scopedRead(db, grant, async (tx, _, _stamp, _visibility, indexes) => {
        expect(indexes.pageReferences).toBe(true);
        const params = new URLSearchParams(
          "title:contains=planning&_sort=-date,_id&_total=none&_count=5&_maxresults=5&" + where);
        for (const enabled of [false,true]) {
          const q = plan("Composition", params, undefined, true, {...indexes, pageReferences:enabled});
          expect(q.sql.match(/s[.](subject_ref in|author_refs &&)/g)?.length ?? 0).toBe(enabled ? tags : 0);
          const rows = await tx.unsafe<{key:string}[]>(q.sql,q.values);
          expect(rows.map(row => row.key)).toEqual(matches ? [key] : []);
        }
      });
    await seed(db, [
      ...["first","second"].map(id => ({scope:"public",
        resource:{resourceType:"Group", id, type:"person", actual:true}})),
      ...["first","second","shared"].map(id => ({scope:"public", resource:{resourceType:"Practitioner",id}})),
      {scope:"public",resource:page("first")},
    ]);
    await check("subject=Group/first&author=Practitioner/shared&author=Practitioner/first",true,3);
    await check("subject=Group/first/_history/2,Group/other&author=Practitioner/shared",false,1);
    await check("subject=Group/first/_history/1&author=Practitioner/shared",true,1);
    await write("second");
    await check("subject=Group/first",false,1);
    await check("author=Practitioner/first",false,1);
    await check("subject=Group/second&author=Practitioner/second",true,2);
    await write();
    await check("subject=Group/second",false,1);
  });
  test("scoped title windows deduplicate authors and check residual filters before skipping hits", async () => {
    const pages = ["draft", "private", "pinned", "recent", "older", "oldest"];
    await seed(db, pages.map((id, i) => ({
      scope: id === "private" ? "private" : "public",
      resource: {
        resourceType: "Composition", id: "agenda-" + id,
        title: i % 2 ? "Fixture board minutes" : "Fixture board agenda",
        status: id === "draft" ? "preliminary" : "final",
        type: { coding: [{ code: "wiki-page" }] },
        subject: { reference: id === "pinned" ? "Group/minutes/_history/9" : "Group/minutes" },
        author: [{ reference: "Practitioner/alice" }, { reference: "Practitioner/bob/_history/3" }],
        date: "2026-04-0" + (7 - i) + "T12:00:00Z",
      },
    })));
    const path = "Composition?title:contains=fixture&title:contains=minutes,agenda&status=final" +
      "&subject=Group/minutes&author=Practitioner/alice,Practitioner/bob&_sort=-date,_id";
    for (const reader of [
      { actor: "reader", epoch: "1", scopes: ["public"] },
      { actor: "reader", epoch: "2", scopes: ["public", "private"] },
      { actor: "reader", epoch: "3", scopes: ["public", "private"], only: ["Composition/another"] },
    ]) {
      const ids = pages.slice(reader.epoch === "2" ? 1 : 2).map(id => "agenda-" + id);
      const full = await engine.search(reader, path + "&_total=accurate");
      expect(full.entry.map(e => e.resource.id)).toEqual(ids);
      for (const offset of [0, 1, 2, 3, ids.length]) {
        const page = await engine.search(reader, path + "&_total=none&_count=2&_maxresults=2&_offset=" + offset);
        expect(page.entry.map(e => e.resource.id)).toEqual(ids.slice(offset, offset + 2));
      }
    }
  });
  test("appointment ranges use UTC and preserve fractional overlap", async () => {
    const access = { actor: "viewer", epoch: "1", scopes: ["public"] };
    await seed(db, ["2026-04-01T01:00:00+01:00", "2026-04-01T00:00:00.100Z"].map((start,i) => ({
      scope: "public", resource: {resourceType:"Appointment", id:"call"+i, status:"booked",
        start, end:"2026-04-01T02:00:00Z", participant:[{status:"accepted", actor:{reference:"Practitioner/p"}}]}
    })));
    const page = await engine.search(access, "Appointment?date=ge2026-04-01T00:00:00.101Z&date=lt2026-04-02");
    expect(page.entry.map((e:any)=>e.resource.id)).toEqual(["call0"]);
    const calls = async (date: string) =>
      (await engine.search(access, "Appointment?date=" + date)).entry.map(e => e.resource.id);
    expect(await calls("ge2026-04-01T00:00:00.999999Z")).toEqual(["call0"]);
    expect(await calls("ge2026-04-01T00:00:01Z")).toEqual([]);
    expect(await calls("gt2026-04-01T00:00:00.999Z")).toEqual([]);
    expect(await calls("gt2026-04-01T00:00:00.998Z")).toEqual(["call0"]);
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
    expect(await count("action-owner-state=http://localhost/fhir/Practitioner/p$false")).toBe(1);
    await expect(count("action-owner-state=https://other.example/fhir/Practitioner/p$false")).rejects.toThrow(SearchError);
    expect(await count("action-owner-state=Practitioner/q$false")).toBe(1);
    expect(
      await count("action-owner-state=Practitioner/p$true,Practitioner/q$true")
    ).toBe(1);
    await expect(count("action-owner-state=Practitioner/p")).rejects.toThrow(
      "Expected Practitioner"
    );
  });
  test("typed narrative previews look past newer templates and keep key grants, ties and fallback", async () => {
    const items = Array.from({length: 145}, (_, i) => ({
      scope: i === 140 || i === 141 ? "private" : "public",
      resource: {
        resourceType: "Composition", id: "typed-" + i, status: "final",
        title: "Meeting", author: [{display:"Chair"}],
        date: i < 140 ? "2026-09-01T00:00:00Z" : "2026-08-31T00:00:00Z",
        type: {coding: [{system:"urn:doc",code: i < 140 ? "template" : "note"},{code:"meeting"}]},
        text: {status:"generated", div:'<div xmlns="http://www.w3.org/1999/xhtml">quorum</div>'},
      },
    }));
    await seed(db, items);
    const grant = {actor:"viewer", epoch:"1", scopes:["public","private"], only:["Composition/typed-141"]};
    for (const n of [2,8]) {
      const path = "type=meeting&_text=quorum&type=urn:doc|note,other&_sort=-date,_id&_offset=1&_count=" + n;
      const bounded = path + "&_maxresults=" + n + "&_total=none";
      const q = plan("Composition", new URLSearchParams(bounded), undefined, false, {typeFirst:true});
      const keys = await scopedRead(db, grant, async tx => {
        const recent = await tx.unsafe(q.leading!, q.values);
        const complete = await tx.unsafe(q.sql, q.values);
        expect([...recent]).toEqual([...complete]);
        return recent;
      });
      expect(keys.map((r:any) => r.key)).toEqual(["Composition/typed-142","Composition/typed-143","Composition/typed-144"].slice(0,n));
      const page = await engine.search(grant, "Composition?" + bounded);
      expect(page.entry).toEqual((await engine.search(grant, "Composition?" + path)).entry);
    }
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
  test("native issue expressions preserve membership across the branch limit and correlate authorized children", async () => {
    const context = {
      me: "p", trackers: [], userByName: (s: string) => s, issueIdByKey: () => undefined, spaceIdByKey: () => undefined,
    };
    const viewer = { actor: "viewer", epoch: "1", scopes: ["public", "private"] };
    const publicOnly = { ...viewer, scopes: ["public"] };
    const native = { ...context, nativeFilter: true };
    const both = "(created = 2026-02-01 OR assignee = q)";
    const query = Array(5).fill(both).join(" AND ");
    const old = compileQuery(query, context);
    expect(old.filter).toContain("owner eq");
    expect(old.filter).toContain("authored-on eq");
    const next = compileQuery(query, native);
    expect(next.filter).toContain("owner re");
    expect(next.filter).toContain("authored-on within");
    const run = (reader: Access, expression: string) =>
      engine.search(reader, issueSearchPath(compileQuery(expression, native)));
    const ids = (b: Awaited<ReturnType<typeof run>>) => b.entry.map(e => e.resource.id).sort();
    const small = await run(viewer, both);
    expect(ids(small)).toEqual(["b", "c", "private"]);
    expect(ids(await run(viewer, query))).toEqual(ids(small));
    expect(ids(await run(publicOnly, query))).toEqual(["b", "c"]);
    for (const offset of [0, 1, 2, 3]) {
      const result = await engine.search(viewer, issueSearchPath(next, offset, 1, false, true));
      expect(result.total).toBe(3);
      expect(result.entry.map(e => e.resource.id)).toEqual(small.entry.slice(offset, offset + 1).map(e => e.resource.id));
    }
    const child = 'hasChild = "done = true AND assignee = q"';
    expect(ids(await run(publicOnly, child))).toEqual([]);
    expect(ids(await run(viewer, child))).toEqual(["a"]);
    expect(ids(await run({ ...viewer, only: [] }, child))).toEqual([]);
    expect(ids(await run({ ...viewer, only: ["Task/private"] }, child))).toEqual(["a"]);
    expect(ids(await run(publicOnly, child + " OR text ~ External"))).toEqual(["c"]);
    expect(ids(await run(publicOnly, 'hasChild = "done = true AND (assignee IS EMPTY OR assignee = q)"'))).toEqual(["a"]);
    expect(ids(await run(publicOnly, 'hasChild = "done = true" AND hasChild = "assignee = q"'))).toEqual(["a"]);
    expect(ids(await run(publicOnly, 'hasChild != "done = true"'))).toEqual(["b", "c"]);
    const legacy = 'hasChild = "text ~ External AND resolution IS EMPTY" AND done = false';
    const oldPage = await engine.search(publicOnly, issueSearchPath(compileQuery(legacy, context)) + "&_facet=status");
    const newPage = await engine.search(publicOnly, issueSearchPath(compileQuery(legacy, native)) + "&_facet=status");
    expect(ids(newPage)).toEqual(["a"]);
    expect(newPage.entry).toEqual(oldPage.entry);
    expect(newPage.meta?.extension).toBeDefined();
    expect(newPage.meta?.extension).toEqual(oldPage.meta?.extension);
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
  test("filter tokens preserve escaped pipes through JSON, listings and general search", async () => {
    const prefix = "https://stoke.exe.xyz/fhir/field/specification|";
    const match = JSON.stringify(prefix + "a\\|b");
    const viewer = {actor:"viewer", epoch:"1", scopes:["public"]};
    for (const op of ["eq", "exact"]) {
      for (const literal of [match, prefix + "a\\|b"]) {
        const q = "Task?_filter=" + encodeURIComponent("field " + op + " " + literal);
        for (const mode of ["&_sort=-modified,_id", "&_summary=false"]) {
          const page = await engine.search(viewer, q + mode);
          expect(page.entry.map(e => e.resource.id)).toEqual(["a"]);
        }
      }
    }
  });
  test("listing field predicates preserve token systems, repeats, overflow and grants", async () => {
    const group = "https://stoke.exe.xyz/fhir/field/workgroup|";
    const spec = "https://stoke.exe.xyz/fhir/field/specification|";
    for (const [filters, ids] of [
      [[group+"A"], "a b"],
      [[group+"B"], "b"],
      [[group+"A,"+group+"B"], "a b"],
      [[group+"A", group+"B"], "b"],
      [[group+"A", spec+"A"], "b"],
      [[spec+"test\\,1"], "a"],
      [[group+"z".repeat(600)], "c"],
      [[group+"z".repeat(599)], ""],
    ] as const) {
      const path = "Task?" + filters.map(v => "field="+encodeURIComponent(v)).join("&");
      const grant = { actor:"viewer", epoch:"1", scopes:["public"] };
      const result = await engine.search(grant, path+"&_sort=-modified,_id&_count=50&_maxresults=50&_total=accurate");
      expect(result.entry.map(e=>e.resource.id).join(" ")).toBe(ids);
      expect(result.total).toBe(result.entry.length);
      const generic = await engine.search(grant, path+"&_sort=-modified,_id&_summary=false");
      expect(result.entry).toEqual(generic.entry);
      const both = {...grant, scopes:["public", "private"]};
      const delegated = await engine.search({...both, only:[]}, path+"&_summary=count");
      expect(delegated.total).toBe(result.total);
      const full = await engine.search(both, path+"&_summary=count");
      expect(full.total).toBe(result.entry.length + (ids.includes("a") && filters[0].startsWith(group) ? 1 : 0));
    }
  });
  test("negative field lists include missing values and recheck the overflow bucket", async () => {
    const group = "https://stoke.exe.xyz/fhir/field/workgroup|";
    const spec = "https://stoke.exe.xyz/fhir/field/specification|";
    for (const [filter, ids] of [
      [group + "B," + group + "z".repeat(600), "a"],
      [group + "A," + group + "absent", "c"],
      [spec + "A", "a c"],
      [group + "z".repeat(599), "a b c"],
    ]) {
      const path = "Task?field:not=" + encodeURIComponent(filter);
      const grant = { actor: "viewer", epoch: "1", scopes: ["public"] };
      const exact = await engine.search(grant, path + "&_sort=_id&_summary=false");
      const compact = await engine.search(grant, path + "&_sort=_id&_count=50&_maxresults=50&_total=accurate");
      expect(compact.entry.map(e => e.resource.id).join(" ")).toBe(ids);
      expect(compact.entry).toEqual(exact.entry);
      expect((await engine.search(grant, path + "&_summary=count")).total).toBe(exact.entry.length);
    }
  });
  test("cyclic and repeated versioned references stay finite and deduplicate before paging", async () => {
    const group = (id: string, refs: string[]) => ({
      scope: id === "parent" ? "private" : "public",
      resource: {
        resourceType: "Group", id, type: "person", actual: true,
        member: refs.map(reference => ({entity:{reference}})),
      },
    });
    await seed(db, [
      group("root", Array(32).fill("Group/parent/_history/1")),
      group("parent", ["Group/root", "Practitioner/p"]),
    ]);
    for (const path of [
      "member:Group.member:Group.member=Group/parent",
      "_has:Group:member:_has:Group:member:_id=root",
      "member.member.family=Te",
      new URLSearchParams({_filter:"member.member.family sw te"}).toString(),
    ]) {
      const query = "Group?" + path + "&_count=1";
      const grant = {actor:"viewer", epoch:"1", scopes:["public", "private"]};
      expect((await engine.search({...grant, only:[]}, query)).total, path).toBe(0);
      const result = await engine.search(grant, query);
      expect(result.entry.map(e=>e.resource.id), path).toEqual(["root"]);
      expect(result.total).toBe(1);
    }
  });
  test("ordinary and Boolean chains agree on visible intermediate and terminal resources", async () => {
    const viewer = { actor:"viewer", epoch:"1", scopes:["public","private"] };
    const cases = [
      ["owner.family=te", "owner.family sw te", "a", "a b private", "a b"],
      ["part-of:Task.owner:Practitioner.family=te", "part-of.owner.family sw te", "b c", "b c private", "b c"],
      ["part-of.part-of.identifier=1", "part-of.part-of.identifier eq 1", "", "b", ""],
      ["part-of.part-of.owner.family=test", "part-of.part-of.owner.family eq TEST", "", "b", ""],
      ["_has:Communication:part-of:sender.family=test", "_has:Communication:part-of[sender.family sw test]", "a", "a b", "a"],
      ["_has:Task:part-of:_has:Communication:part-of:sender=Practitioner/p",
       "_has:Task:part-of[_has:Communication:part-of:sender re Practitioner/p]", "", "a private", ""],
      ["_has:Communication:part-of:sender=Practitioner/p",
       "_has:Communication:part-of:sender re Practitioner/p", "a", "a b", "a"],
      ["authored-on=sa2026-01", "authored-on sa 2026-01", "c", "c", "c"],
      ["authored-on=eb2026-02", "authored-on eb 2026-02", "a b", "a b", "a b"],
    ];
    for (const [ordinary, expression, visible, full, limited] of cases) {
      for (const [reader, expected] of [
        [{...viewer, scopes:["public"]}, visible], [viewer, full],
        [{...viewer, only:["Practitioner/q"]}, limited],
      ] satisfies [Access, string][]) {
        for (const query of [ordinary, new URLSearchParams({_filter:expression}).toString()]) {
          const path = "Task?" + query + "&_sort=_id";
          const result = await engine.search(reader, path);
          expect(result.entry.map(e => e.resource.id).join(" "), path).toBe(expected);
          const count = await engine.search(reader, path + "&_summary=count");
          expect(count.total, path).toBe(result.entry.length);
        }
      }
    }
  });
  test("visible graph sets preserve overlap, grants, counts and pages across both entry points", async () => {
    const viewer = { actor: "viewer", epoch: "1", scopes: ["public", "private"] };
    const owner = "owner.family sw te", comment = "_has:Communication:part-of[sender.family sw te]";
    for (const [grant, union, intersection] of [
      [viewer, "a b private", "a b"],
      [{ ...viewer, only: ["Practitioner/q"] }, "a b", "a"],
      [{ ...viewer, only: ["Communication/hidden"] }, "a b", "a"],
      [{ ...viewer, only: [] }, "a", "a"],
    ] satisfies [Access, string, string][]) {
      const paths = [
        "Task?" + new URLSearchParams({ _filter: owner + " or " + comment }),
        "Task/$or?" + new URLSearchParams([
          ["branch", "Task?owner.family=te"],
          ["branch", "Task?_has:Communication:part-of:sender.family=te"],
        ]),
      ];
      for (const path of paths) {
        const page = await engine.search(grant, path + "&_sort=_id&_count=1");
        const count = await engine.search(grant, path + "&_summary=count");
        const ids = page.entry.map(e => e.resource.id);
        let next = page.link.find(l => l.relation === "next");
        while (next && ids.length <= 3) {
          const more = await engine.search(grant, next.url);
          ids.push(...more.entry.map(e => e.resource.id));
          next = more.link.find(l => l.relation === "next");
        }
        expect(next).toBeUndefined();
        expect(ids.join(" ")).toBe(union);
        expect(count.total).toBe(ids.length);
      }
      const both = await engine.search(grant, "Task?" +
        new URLSearchParams({ _filter: owner + " and " + comment, _sort: "_id" }));
      expect(both.entry.map(e => e.resource.id).join(" ")).toBe(intersection);
    }
  });

  test("reverse searches follow the current edge, including deletion and source type", async () => {
    const access = { actor: "viewer", epoch: "1", scopes: ["public"] };
    const path = "Task?_has:Communication:part-of:_id=temporary";
    const write = (parent?: string) => transaction(db, { actor: "writer", scope: "public" }, {
      resourceType: "Bundle", type: "transaction",
      entry: [{
        request: { method: parent ? "PUT" : "DELETE", url: "Communication/temporary" },
        ...(parent && { resource: {
          resourceType: "Communication", id: "temporary", status: "completed",
          partOf: [{ reference: "Task/" + parent }],
        }}),
      }],
    });
    for (const parent of ["a", "b", undefined]) {
      await write(parent);
      const page = await engine.search(access, path);
      expect(page.entry.map(e => e.resource.id)).toEqual(parent ? [parent] : []);
      const other = await engine.search(access, "Task?_has:Task:part-of:_id=temporary");
      expect(other.total).toBe(0);
    }
  });

  test("reference brackets bind the same target and pr checks the entire visible path", async () => {
    const ids = async (_filter:string, only?:string[]) => {
      const result = await engine.search({actor:"viewer",epoch:"1", scopes:["public","private"], only},
        "Task?" + new URLSearchParams({_filter,_sort:"_id"}));
      return result.entry.map(e => e.resource.id).join(" ");
    };
    expect(await ids("part-of.status eq completed and part-of.owner re Practitioner/p")).toBe("b");
    expect(await ids("part-of[status eq completed].owner re Practitioner/p")).toBe("");
    expect(await ids("part-of[status eq completed].owner re Practitioner/q")).toBe("b");
    expect(await ids("part-of[status eq completed].owner.family eq test", ["Task/private"])).toBe("");
    expect(await ids("part-of[status eq completed].owner.family eq test")).toBe("b");
    expect(await ids("_has:Task:part-of:owner pr false")).toBe("b c");
    expect(await ids("_has:Task:part-of[owner pr false]")).toBe("a");
    expect(await ids("part-of.identifier pr false")).toBe("a");
    expect(await ids("owner.family pr false", [])).toBe("b c");
    expect(await ids("owner.family pr false")).toBe("c");
    expect(await ids("part-of[status eq completed].owner.family pr false", [])).toBe("a b c");
  });
  test("expression comparisons retain repeated values, missing fields, precision and time zones", async () => {
    for (const [_filter, expected] of [
      ["identifier ne 1", "a"], // a also has a second identifier, c has none
      ["not (identifier eq 1)", "c"],
      ["identifier ne URN:ONE|1", "a b"],
      ["identifier eq URN:ONE|", "a"],
      ["identifier ne URN:ONE|", "a b"],
      ["identifier eq |1", "b"],
      ["summary ne \"plan, LATER\"", "a c"],
      ["authored-on eq 2026-01", "a"],
      ["authored-on po 2026-01", "a b"],
      ["authored-on po 2026-01-31", "a b"],
      ["authored-on eq 2026-02-01T01:00:00.5Z", ""],
      ["authored-on eq 2026-02-01T01:00:00.500Z", "c"],
      ["modified eq 2026-01-01T00:00:00+00:00", "b"],
      ["modified ne 2026-01-01T00:00:00Z", "a"],
      ["modified po 2026", "a b"],
    ]) {
      const result = await engine.search({actor:"viewer",epoch:"1", scopes:["public"]},
        "Task?" + new URLSearchParams({_filter,_sort:"_id"}));
      expect(result.entry.map(e => e.resource.id).join(" "), _filter).toBe(expected);
    }
  });
  test("Boolean string searches preserve literal punctuation, scope and target aliases", async () => {
    const grant = { actor: "reader", epoch: "1", scopes: ["public"] };
    for (const [_filter, expected] of [
      ['summary co "Plan, later" or summary co earlier', "b c"],
      ['summary co "100%_Now" or summary co plan', "a b c"],
      ['(summary co "100%" or summary co "n,") and summary co plan', "a b"],
      ['summary co "Earlier" or (summary co "Plan" and priority eq stat)', "b c"],
      ['not (summary co "Plan, later" or summary co "100%_Now")', "c"],
      ['part-of.summary co "100%_Now" or summary co "Plan, later"', "b c"],
      ['summary co "Plan, later"', "b"],
      ['summary co "100%_Now"', "a"],
      ['summary co "100%_X"', ""],
      ['summary co "Plan A"', ""],
      ['not (summary sw "PLAN")', "c"],
      ['summary ew "plan" or summary co "n,"', "b c"],
      ['part-of.summary co "100%_Now"', "b c"],
      ['part-of.summary sw "Plan"', "b c"],
      ['part-of.summary co "Plan A"', ""],
    ]) {
      for (const mode of ["", "&_summary=false"]) {
        const result = await engine.search(grant, "Task?" + new URLSearchParams({ _filter, _sort: "_id" }) + mode);
        expect(result.entry.map(e => e.resource.id).join(" "), _filter).toBe(expected);
      }
    }
  });
  test("one reverse filter binds all predicates to one authorized child", async () => {
    const search = (expression: string, scopes = ["public"]) =>
      engine.search({ actor: "viewer", epoch: "1", scopes },
        "Task?" + new URLSearchParams({ _filter: expression, _sort: "_id" }));
    const completed = "_has:Task:part-of[status eq completed and owner re Practitioner/q]";
    expect((await search(completed)).total).toBe(0);
    expect((await search(completed, ["public", "private"])).total).toBe(1);
    const separate = "_has:Task:part-of[status eq completed] and _has:Task:part-of[owner re Practitioner/q]";
    expect((await search(separate)).total).toBe(1);
    const comment = '_has:Communication:part-of[sender re Practitioner/p and _content co "VIEW min"]';
    expect((await search(comment)).entry.map(e => e.resource.id)).toEqual(["a"]);
    expect((await search(comment, ["public","private"])).entry.map(e => e.resource.id)).toEqual(["a","b"]);
    expect((await search("not (" + comment + ")")).total).toBe(2);
    expect((await search("status eq completed or " + comment)).total).toBe(2);
    expect((await search("_has:Task:part-of[owner pr false and status eq completed]")).total).toBe(1);
    for (const expression of [
      "_has:Task:part-of[_has:Task:part-of[" + "part-of.".repeat(8) + "owner.family eq test]]",
      "_has:Task:part-of[part-of[" + "part-of.".repeat(8) + "owner.family eq test].status eq requested]",
      "owner._id eq p",
      "summary[status eq completed].summary eq hello",
      "modified eq 2025-02-29",
      "modified po gt2026",
      "_has:Task:owner[status eq completed]",
      "_has:Task:status[status eq completed]",
      "_has:Task:part-of[status eq completed",
      "_has:Communication:part-of[]",
      "_has:Task:part-of[_content co foo]",
    ]) expect(() => plan("Task", new URLSearchParams({_filter:expression}))).toThrow(SearchError);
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
    ["Communication?sent=ge2026-03&_sort=-sent,_id", "one two"],
    ["Communication?_filter=sent po 2026-03-02", "one two"],
    ["Communication?_filter=sent gt 2026-03-02", ""],
    ["Task?_has:Communication:part-of:sent=ge2026", "a"],
    ["Task?_filter=rank within 2", "a b"],
    ["Task?_filter=rank within 2.50", "c"],
    ["Task?_filter=authored-on within 2026-01", "a b"],
    ["Task?_filter=authored-on within 2026-02-01", "c"],
    ["Task?_filter=identifier exact urn:one|1", "a"],
    ["Task?_filter=identifier exact urn:ONE|1", ""],
    ["Task?_filter=identifier exact |1", "b"],
    ["Task?_filter=identifier exact urn:two|", "a"],
    ["Task?_filter=not (identifier exact urn:one|1)", "b c"],
    ["Task?_filter=rank eq 2.5", "c"],
    ["Task?_filter=rank eq 2.50", ""],
    ["Task?_filter=rank eq 25e-1", "c"],
    ["Task?_filter=rank ne 2.5", "a b"],
    ["Task?_filter=priority-order eq 1.0", ""],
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
    ["Task?owner:Practitioner=p,q", "a b"],
    ["Task?owner:Organization=p", ""],
    ["Task?part-of.owner:Practitioner=p", "b c"],
    ["Task?_has:Communication:part-of:sender:Practitioner=p", "a"],
    ["Task?owner:Practitioner.family=te", "a"],
    ["Task?part-of:Task.identifier=1", "b c"],
    ["Task?owner:missing=true", "c"],
    ["Task?owner:missing=false", "a b"],
    ["Task?summary=pl", "a b"],
    ["Task?summary:exact=plan%5C,%20later", ""],
    ["Task?summary:exact=Plan%5C,%20later", "b"],
    ["Task?summary:contains=%25_now", "a"],
    ["Task?summary:contains=100,now,earlier&_sort=-modified,_id&_count=5&_maxresults=5&_total=none", "a c"],
    ["Task?summary:contains=100,now,earlier&summary:contains=Now&_sort=_id", "a"],
    ["Task?summary:contains=100,pl&_sort=_id", "a b c"],
    ["Task?summary:contains=Plan%5C%2C%20later,100&_sort=_id", "a b"],
    ["Task?summary:contains=plan,earlier&_sort=_id", "a b c"],
    ["Task?summary:contains=Pl&summary:contains=1&_sort=-modified,_id&_total=none&_maxresults=5&_count=5", "a"],
    ["Task?summary:contains=Pl&summary:contains=100&_sort=-modified,_id&_total=none&_maxresults=5&_count=5", "a"],
    ["Task?authored-on=eq2026-01", "a b"],
    ["Task?authored-on=ge2026-02&authored-on=lt2026-03", "c"],
    ["Task?authored-on=gt2026-01-31", "c"],
    ["Task?authored-on=2026-02-01T01:00:00.5Z", "c"],
    ["Task?authored-on=2026-02-01T01:00Z", "c"],
    ["Task?authored-on=2026-02-01T01:00", "c"],
    ["Task?authored-on=2026-02-01T00:59Z", ""],
    ["Task?authored-on=2026-02-01T02:00%2B01:00", "c"],
    ["Task?authored-on=ge2026-02-01T01:00:00.5009994Z", "c"],
    ["Task?authored-on=ge2026-02-01T01:00:00.5009999Z", ""],
    ["Task?authored-on=2026-02-01T01:00:00", "c"],
    ["Task?authored-on=ge2026-02-01T01:00:00.5000000Z&authored-on=le2026-02-01T01:00:00.5000009Z", "c"],
    ["Task?_id=|a", "a"],
    ["Task?authored-on=le2026-01", "a b"],
    ["Task?_sort=priority-order,-_id", "b c a"],
    ["Task?_sort=-authored-on,_id", "c b a"],
    ["Task?_id=c,b&_sort=-_id", "c b"],
    ["Task?_id=|c,b&_sort=-_id", "c b"],
    ["Task?_id=|A", ""],
    ["Task?_id:not=|a&_sort=_id", "b c"],
    ["Questionnaire?url=urn:question", "q"],
    ["Questionnaire?_filter=" + encodeURIComponent('url eq "urn:question"'), "q"],
    ["Questionnaire?_filter=" + encodeURIComponent('url eq "urn:Question"'), ""],
    ["Questionnaire?_filter=" + encodeURIComponent('url sw "urn:q"'), "q"],
    ["Questionnaire?_filter=" + encodeURIComponent('url ew "tion"'), "q"],
    ["Questionnaire?_filter=" + encodeURIComponent('url co ":ques"'), "q"],
    ["Questionnaire?_filter=" + encodeURIComponent('url ne "urn:other"'), "q"],
    ["QuestionnaireResponse?questionnaire=urn:question", "qr"],
    ["QuestionnaireResponse?questionnaire=urn:question|2", ""],
    ["QuestionnaireResponse?questionnaire=urn:question|1", "qr"],
    ["MeasureReport?measure=https://example.org/Measure/m", "mr"],
    ["MeasureReport?measure=https://example.org/Measure/m|1", "mr"],
    ["MeasureReport?measure=https://example.org/Measure/m|2", ""],
    ["MeasureReport?measure:not=https://example.org/Measure/m|2", "mr"],
    ["MeasureReport?measure:not=https://example.org/Measure/m", ""],
  ])
    test(path, async () => {
      const result = await engine.search(
        { actor: "viewer", epoch: "1", scopes: ["public"] },
        path
      );
      expect(result.entry.map((e) => e.resource.id).join(" ")).toEqual(ids);
    });
});
