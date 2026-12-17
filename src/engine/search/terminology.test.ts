import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { Engine, initialize, seed, type Access } from "../store";
import { TerminologyBudget, maxTerminologyBytes, resolveTerminology, extractSubsumptionMembers, extractValueSetMembers, parseSubsumptionRef, parseValueSetRef } from "./terminology";
import { plan } from "../query";
import { SearchError } from "./traversal";

const dsn = process.env.ENGINE_TEST_DB;

describe("Local terminology guards", () => {
  const system = "http://example.org/system";
  const a = { system, code: "A" };
  const b = { system, code: "B" };
  const include = [{system, concept:[{code:"A"}]}];
  const whole = { total: 2, contains: [a,b] };

  test("a partial page never supplies a membership result", () => {
    for (const expansion of [
      {total:2, offset:1, contains:[b]}, {total:2, contains:[a]}, {total:0, contains:[b]},
      {total:1, offset:1, contains:[b]}, {total:0, offset:1}, {}, {contains:[]},
      {contains:[a]}, {total:2, contains:[a,a]}, {total:1, contains:[{code:"A"}]},
      {total:1, contains:[a, {system}]}, {total:2, contains:[{abstract:true, contains:[b]}]},
      {total:1, contains:[{...a, contains:{}}]}, {...whole, parameter:[{name:"filter", valueString:"A"}]},
      {...whole, extension:[{url:"http://example.org/incomplete"}]},
    ]) {
      expect(() => extractValueSetMembers({resourceType:"ValueSet", expansion})).toThrow(SearchError);
    }
    expect(extractValueSetMembers({resourceType:"ValueSet", expansion:{...whole,offset:0}})).toEqual([a,b]);
  });

  test("mixed or unsupported compose semantics are unavailable", () => {
    const vs = {resourceType:"ValueSet", compose:{include}};
    for (const group of [
      {...include[0], filter:[]}, {...include[0], valueSet:["urn:other"]},
      {...include[0], version:"1.0"}, {system}, {system, concept:[]},
      {system, concept:[{}]}, {system,concept:[{code:"C",concept:[{code:"D"}]}]},
    ]) {
      for (const compose of [{include:[...include,group]}, {include, exclude:[group]}])
        expect(() => extractValueSetMembers({...vs, compose})).toThrow(SearchError);
    }
    expect(() => extractValueSetMembers({...vs, expansion:whole})).toThrow(SearchError);
    expect(() => extractValueSetMembers({...vs, meta:{tag:[{code:"SUBSETTED"}]}})).toThrow(SearchError);
  });

  test("only complete, closed is-a hierarchies supply subsumption", () => {
    const cs = {resourceType:"CodeSystem",url:system,content:"complete",hierarchyMeaning:"is-a",
      concept:[{code:"A",concept:[{code:"B"}]}]};
    for (const reason of [
      {content:"fragment"}, {content:"example"}, {hierarchyMeaning:"part-of"}, {hierarchyMeaning:undefined},
      {property:[{code:"parent",type:"code",uri:"urn:custom:relation"}]},
      {count:3}, {caseSensitive:false}, {concept:[{code:"A"},{code:"A"}]},
      {concept:[{code:"A",property:[{code:"child",valueCode:"B"}]}]},
    ]) {
      for (const direction of ["above","below"] as const)
        expect(() => extractSubsumptionMembers({...cs,...reason}, direction, system, "A")).toThrow(SearchError);
    }
    expect(extractSubsumptionMembers(cs,"below",system,"A")).toEqual([a,b]);
  });

  test("unknown interpretation, hierarchy and paging fields fail closed", () => {
    const unknown = {extension:[{url:"http://hl7.org/fhir/StructureDefinition/data-absent-reason",valueCode:"unknown"}]};
    const vs = {resourceType:"ValueSet", expansion:whole};
    for (const variant of [
      {...vs, _implicitRules:unknown},
      {...vs, expansion:{...whole,_offset:unknown}},
      {...vs, expansion:{...whole,contains:[a,{...b,_abstract:unknown}]}},
      {...vs, expansion:{...whole,contains:[a,{...b,_version:unknown}]}},
      {resourceType:"ValueSet",compose:{include:[{...include[0],_version:unknown}]}},
    ]) expect(() => extractValueSetMembers(variant)).toThrow(SearchError);
    const cs = {resourceType:"CodeSystem",url:system,content:"complete",hierarchyMeaning:"is-a",concept:[{code:"A"}]};
    for (const change of [
      {versionNeeded:true}, {_caseSensitive:unknown}, {_supplements:unknown},
      {concept:[{code:"A",property:[{_code:unknown,valueCode:"B"}]}]},
    ]) expect(() => extractSubsumptionMembers({...cs,...change},"below",system,"A")).toThrow(SearchError);
    const budget = new TerminologyBudget();
    budget.charge(49_999);
    expect(() => extractSubsumptionMembers({...cs,property:[{code:"note",type:"string"}]},"below",system,"A",budget)).toThrow("member limit");
  });

  test("aggregate bytes include source bodies, repeated systems and escaped SQL payloads", async () => {
    const body = JSON.stringify({resourceType:"ValueSet",expansion:whole,description:"é".repeat(maxTerminologyBytes/4)});
    const tx = {unsafe: async () => [{body}]} as any;
    await expect(resolveTerminology(tx,{valueSets:["urn:x","urn:y"],subsumptions:[]})).rejects.toThrow("byte limit");
    const longSystem = "urn:"+"a".repeat(4096);
    const group = {system:longSystem, concept:Array.from({length:2048},(_,i)=>({code:String(i)}))};
    expect(() => extractValueSetMembers({resourceType:"ValueSet",compose:{include:[group]}})).toThrow("byte limit");
    const members = Array.from({length:512},(_,i)=>({system:longSystem,code:String(i)}));
    const options = {terminology:{valueSets:new Map([["urn:x",members]]),subsumptions:new Map()}};
    expect(() => plan("Task",new URLSearchParams({"code:not-in":"urn:x"}),undefined,false,options)).not.toThrow();
    const repeated = new URLSearchParams(Array.from({length:4},()=>["code:not-in","urn:x"]));
    expect(() => plan("Task",repeated,undefined,false,options)).toThrow("byte limit");
    const budget = new TerminologyBudget();
    const escaped = [{system,code:'"é'}];
    budget.chargeBytes(maxTerminologyBytes - Buffer.byteLength(JSON.stringify(escaped)) + 1);
    expect(() => budget.serialize(escaped)).toThrow("byte limit");
  });

  test("the budget spans resources, hierarchy traversal and repeated SQL bindings", async () => {
    const contains = Array.from({length:25_001}, (_,i) => ({system,code:String(i)}));
    const body = JSON.stringify({resourceType:"ValueSet",expansion:{total:contains.length,contains}});
    const tx = { unsafe: async () => [{body}] } as any;
    await expect(resolveTerminology(tx,{valueSets:["urn:x", "urn:y"],subsumptions:[]})).rejects.toThrow("member limit");
    const resolved = await resolveTerminology(tx, {valueSets:["urn:x"],subsumptions:[]});
    expect(resolved.valueSets.get("urn:x")?.length).toBe(25_001);
    const repeated = new URLSearchParams({"code:not-in":"urn:x,urn:x"});
    expect(() => plan("Task", repeated, undefined, false, {terminology:resolved})).toThrow("member limit");
    const missing = new URLSearchParams({"code:not-in":"urn:y"});
    expect(() => plan("Task", missing, undefined, false, {terminology:resolved})).toThrow(SearchError);
    expect(() => plan("Task", missing)).toThrow(SearchError);
    const concepts = Array.from({length:25_000}, (_,i) => ({code:String(i)}));
    const hierarchy = JSON.stringify({resourceType:"CodeSystem",url:system,content:"complete",hierarchyMeaning:"is-a",concept:concepts});
    const mixed = {unsafe: async (_sql:string, [,kind]:unknown[]) => [{body:kind === "ValueSet" ? body : hierarchy}]} as any;
    await expect(resolveTerminology(mixed, {valueSets:["urn:x"],subsumptions:[{direction:"below",system,code:"1"}]})).rejects.toThrow("member limit");
  });
});

describe("R4-204 ValueSet parsing and extraction", () => {
  test("parses canonical, versioned canonical, and relative ValueSet refs", () => {
    expect(parseValueSetRef(["http://example.org/vs/open"])).toBe("http://example.org/vs/open");
    expect(parseValueSetRef(["http://example.org/vs/open", "1.0"])).toBe("http://example.org/vs/open|1.0");
    expect(parseValueSetRef(["ValueSet/vs-1"])).toBe("ValueSet/vs-1");

    for (const bad of [
      [""],
      ["http://example.org/vs", ""],
      ["", "1.0"],
      ["http://example.org/vs#frag"],
      ["http://example.org/vs", "1.0#frag"],
      ["http://example.org/vs with space"],
      ["ValueSet/vs-1", "1.0"],
    ]) {
      expect(() => parseValueSetRef(bad)).toThrow(SearchError);
    }
  });

  test("extracts nested expansion, retains inactive and skips abstract, distinguishes empty vs unavailable", () => {
    const nested = extractValueSetMembers({
      resourceType: "ValueSet",
      status: "active",
      expansion: {
        timestamp: "2026-01-01T00:00:00Z",
        total: 4,
        contains: [
          {
            system: "http://example.org/cs",
            code: "ROOT",
            abstract: true,
            contains: [
              { system: "http://example.org/cs", code: "A" },
              { system: "http://example.org/cs", code: "OLD", inactive: true },
              {
                system: "http://example.org/cs",
                code: "B",
                contains: [{ system: "http://example.org/cs", code: "B1" }],
              },
            ],
          },
        ],
      },
    });
    expect(nested).toEqual([
      { system: "http://example.org/cs", code: "A" },
      { system: "http://example.org/cs", code: "OLD" },
      { system: "http://example.org/cs", code: "B" },
      { system: "http://example.org/cs", code: "B1" },
    ]);

    // Empty expansions -> []
    expect(
      extractValueSetMembers({
        resourceType: "ValueSet",
        status: "active",
        expansion: { timestamp: "2026-01-01T00:00:00Z", total: 0 },
      })
    ).toEqual([]);
    expect(
      extractValueSetMembers({
        resourceType: "ValueSet",
        status: "active",
        expansion: { timestamp: "2026-01-01T00:00:00Z", total: 0, contains: [] },
      })
    ).toEqual([]);

    // Enumerable compose with exclude
    expect(
      extractValueSetMembers({
        resourceType: "ValueSet",
        status: "active",
        compose: {
          include: [
            {
              system: "http://example.org/cs",
              concept: [{ code: "A" }, { code: "B" }],
            },
          ],
          exclude: [
            {
              system: "http://example.org/cs",
              concept: [{ code: "B" }],
            },
          ],
        },
      })
    ).toEqual([{ system: "http://example.org/cs", code: "A" }]);

    // Unavailable expansions -> 422 SearchError
    for (const unavailable of [
      { resourceType: "ValueSet", status: "active" },
      {
        resourceType: "ValueSet",
        status: "active",
        expansion: { timestamp: "2026-01-01T00:00:00Z", total: 3 },
      },
      {
        resourceType: "ValueSet",
        status: "active",
        compose: { include: [{ system: "http://example.org/cs" }] },
      },
      {
        resourceType: "ValueSet",
        status: "active",
        compose: {
          include: [
            {
              system: "http://example.org/cs",
              filter: [{ property: "concept", op: "is-a", value: "ROOT" }],
            },
          ],
        },
      },
      {
        resourceType: "ValueSet",
        status: "active",
        compose: { include: [{ valueSet: ["http://example.org/vs/other"] }] },
      },
    ]) {
      try {
        extractValueSetMembers(unavailable);
        throw new Error("Expected 422");
      } catch (e) {
        expect(e).toBeInstanceOf(SearchError);
        expect((e as SearchError).status).toBe(422);
      }
    }
  });
});

describe.skipIf(!dsn)("R4-204 ValueSet :in and :not-in", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const publicGrant: Access = { actor: "term-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "term-admin", epoch: "1", scopes: ["public", "private"] };
  const sysMain = "http://example.org/cs/clinical";
  const sysOther = "http://example.org/cs/other";
  const vsVersioned = "http://example.org/vs/clinical-set";
  const vsCompose = "http://example.org/vs/compose-set";
  const vsComposeEmpty = "http://example.org/vs/compose-empty";
  const vsEmptyTotal = "http://example.org/vs/empty-total";
  const vsEmptyContains = "http://example.org/vs/empty-contains";
  const vsUnavailableFilter = "http://example.org/vs/unavailable-filter";
  const vsUnavailableWhole = "http://example.org/vs/unavailable-whole";
  const vsUnavailableStub = "http://example.org/vs/unavailable-stub";
  const vsUnavailableCountOnly = "http://example.org/vs/unavailable-count-only";
  const vsSecret = "http://example.org/vs/secret-only";
  const vsDeleted = "http://example.org/vs/deleted-vs";
  const vsStatus = "http://example.org/vs/open-status";
  const vsTags = "http://example.org/vs/tags";

  async function req(
    grant: Access,
    method: "GET" | "POST",
    path: string,
    query: string
  ): Promise<{ status: number; body: any }> {
    const target = path ? `${base}/${path}` : base;
    const request =
      method === "GET"
        ? new Request(query ? `${target}?${query}` : target)
        : new Request(`${target}/_search`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: query,
          });
    const res = await engine.handle(request, grant);
    return { status: res.status, body: await res.json() };
  }

  async function matchIds(
    grant: Access,
    path: string,
    query: string,
    method: "GET" | "POST" = "GET"
  ) {
    const { status, body } = await req(grant, method, path, query);
    expect(status, `${method} ${path}?${query}`).toBe(200);
    return (body.entry ?? [])
      .filter((e: any) => e.search?.mode === "match")
      .map((e: any) => e.resource.id as string);
  }

  beforeAll(async () => {
    const url = new URL(dsn!);
    const admin = new SQL(dsn!);
    dbName = "term_vs_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + dbName);
    } finally {
      await admin.close();
    }
    url.pathname = "/" + dbName;
    db = new SQL(url.href);
    await initialize(db);
    engine = new Engine(db, base);

    const task = (
      id: string,
      status: string,
      codings?: { system?: string; code?: string }[],
      extra: Record<string, any> = {}
    ) => ({
      resourceType: "Task",
      id,
      status,
      intent: "order",
      ...(codings ? { code: { coding: codings } } : {}),
      ...extra,
    });

    const publicEntries = [
      // Version 1.0 includes A, B and OLD. The abstract group is excluded.
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-v1",
          url: vsVersioned,
          version: "1.0",
          status: "retired",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 3,
            contains: [
              {
                system: sysMain,
                code: "GROUP",
                abstract: true,
                contains: [
                  { system: sysMain, code: "A" },
                  { system: sysMain, code: "OLD", inactive: true },
                  { system: sysMain, code: "B" },
                ],
              },
            ],
          },
        },
        scope: "public",
      },
      // ValueSet version 2.0 (active) -> { B, C }
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-v2",
          url: vsVersioned,
          version: "2.0",
          status: "active",
          expansion: {
            timestamp: "2026-02-01T00:00:00Z",
            total: 2,
            contains: [
              { system: sysMain, code: "B" },
              { system: sysMain, code: "C" },
            ],
          },
        },
        scope: "public",
      },
      // Enumerable compose without expansion -> { A, D } minus { D } = { A }
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-compose",
          url: vsCompose,
          version: "1.0",
          status: "active",
          compose: {
            include: [
              { system: sysMain, concept: [{ code: "A" }, { code: "D" }] },
            ],
            exclude: [{ system: sysMain, concept: [{ code: "D" }] }],
          },
        },
        scope: "public",
      },
      // Enumerable compose emptied by exclude -> []
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-compose-empty",
          url: vsComposeEmpty,
          status: "active",
          compose: {
            include: [{ system: sysMain, concept: [{ code: "A" }] }],
            exclude: [{ system: sysMain, concept: [{ code: "A" }] }],
          },
        },
        scope: "public",
      },
      // Explicit empty expansion (total: 0)
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-empty-total",
          url: vsEmptyTotal,
          status: "active",
          expansion: { timestamp: "2026-01-01T00:00:00Z", total: 0 },
        },
        scope: "public",
      },
      // Explicit zero selectable concepts with an abstract grouping.
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-empty-contains",
          url: vsEmptyContains,
          status: "active",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 0,
            contains: [{ system: sysMain, code: "ONLY-ABSTRACT", abstract: true }],
          },
        },
        scope: "public",
      },
      // Unavailable expansions (4 different flavors)
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-unavail-filter",
          url: vsUnavailableFilter,
          status: "active",
          compose: {
            include: [
              {
                system: sysMain,
                filter: [{ property: "concept", op: "is-a", value: "ROOT" }],
              },
            ],
          },
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-unavail-whole",
          url: vsUnavailableWhole,
          status: "active",
          compose: { include: [{ system: sysMain }] },
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-unavail-stub",
          url: vsUnavailableStub,
          status: "active",
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-unavail-count",
          url: vsUnavailableCountOnly,
          status: "active",
          expansion: { timestamp: "2026-01-01T00:00:00Z", total: 4 },
        },
        scope: "public",
      },
      // ValueSet to be deleted later
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-deleted",
          url: vsDeleted,
          status: "active",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 1,
            contains: [{ system: sysMain, code: "A" }],
          },
        },
        scope: "public",
      },
      // Primitive status ValueSet
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-status",
          url: vsStatus,
          status: "active",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 3,
            contains: [
              { system: "http://example.org/unrelated", code: "completed" },
              { system: "http://hl7.org/fhir/task-status", code: "requested" },
              { system: "http://hl7.org/fhir/task-status", code: "in-progress" },
            ],
          },
        },
        scope: "public",
      },
      // Tag ValueSet (for _tag and system search)
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-tags",
          url: vsTags,
          status: "active",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 1,
            contains: [{ system: "http://example.org/tags", code: "priority" }],
          },
        },
        scope: "public",
      },
      // Restricted ValueSet in private scope
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-secret",
          url: vsSecret,
          status: "active",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 1,
            contains: [{ system: sysMain, code: "A" }],
          },
        },
        scope: "private",
      },
      // Public Tasks
      {
        resource: task("t-a", "requested", [{ system: sysMain, code: "A" }], {
          meta: { tag: [{ system: "http://example.org/tags", code: "priority" }] },
        }),
        scope: "public",
      },
      {
        resource: task("t-b", "in-progress", [{ system: sysMain, code: "B" }]),
        scope: "public",
      },
      {
        resource: task("t-c", "completed", [{ system: sysMain, code: "C" }]),
        scope: "public",
      },
      {
        // Repeated codings: one in v1 (A), one outside (Z)
        resource: task("t-multi", "completed", [
          { system: sysMain, code: "A" },
          { system: sysMain, code: "Z" },
        ], { partOf: [{ reference: "Task/t-b" }] }),
        scope: "public",
      },
      {
        // Same code A, wrong system -> must NOT match sysMain|A
        resource: task("t-wrong-sys", "draft", [{ system: sysOther, code: "A" }]),
        scope: "public",
      },
      {
        // INACTIVE is absent. GROUP is present as an abstract grouping only.
        resource: task("t-inactive", "draft", [
          { system: sysMain, code: "INACTIVE" },
          { system: sysMain, code: "GROUP" },
        ]),
        scope: "public",
      },
      {
        // Missing code altogether
        resource: task("t-missing", "cancelled"),
        scope: "public",
      },
      {
        // System-only coding (no code)
        resource: task("t-sys-only", "cancelled", [{ system: sysMain }]),
        scope: "public",
      },
      // Private Task matching A
      {
        resource: task("t-priv-a", "requested", [{ system: sysMain, code: "A" }]),
        scope: "private",
      },
    ];

    await seed(db, publicEntries);

    // Soft-delete vs-deleted so we verify deleted ValueSets act identically to unknown/hidden
    await transaction(db, { actor: "term-seed", scope: "public" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "DELETE", url: "ValueSet/vs-deleted" } }],
    });
  });

  afterAll(async () => {
    await db?.close();
    const admin = new SQL(dsn!);
    try {
      await admin.unsafe("drop database if exists " + dbName);
    } finally {
      await admin.close();
    }
  });

  test("matches populated versioned and unversioned ValueSets on GET and form POST", async () => {
    // Version 1.0 includes A, B and OLD.
    const v1Params = new URLSearchParams({ "code:in": `${vsVersioned}|1.0`, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", v1Params, "GET")).toEqual(["t-a", "t-b", "t-multi"]);
    expect(await matchIds(publicGrant, "Task", v1Params, "POST")).toEqual(["t-a", "t-b", "t-multi"]);

    // Version 2.0 has {B, C}
    const v2Params = new URLSearchParams({ "code:in": `${vsVersioned}|2.0`, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", v2Params, "GET")).toEqual(["t-b", "t-c"]);
    expect(await matchIds(publicGrant, "Task", v2Params, "POST")).toEqual(["t-b", "t-c"]);

    // Unversioned lookups must not rank visible versions.
    const unvParams = new URLSearchParams({ "code:in": vsVersioned, _sort: "_id" }).toString();
    expect((await req(publicGrant, "GET", "Task", unvParams)).status).toBe(422);

    // Relative ValueSet/id lookup selects vs-v1 ({A, B})
    const relParams = new URLSearchParams({ "code:in": "ValueSet/vs-v1", _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", relParams, "GET")).toEqual(["t-a", "t-b", "t-multi"]);

    // Enumerable compose without expansion ({A, D} - {D} = {A})
    const compParams = new URLSearchParams({ "code:in": vsCompose, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", compParams, "GET")).toEqual(["t-a", "t-multi"]);

    // Primitive code field (Task.status)
    const statusParams = new URLSearchParams({ "status:in": vsStatus, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", statusParams, "GET")).toEqual(["t-a", "t-b"]);
    expect(await matchIds(publicGrant, "Task", statusParams, "POST")).toEqual(["t-a", "t-b"]);

    // System search with _tag:in
    const sysParams = new URLSearchParams({ "_tag:in": vsTags, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "", sysParams, "GET")).toEqual(["t-a"]);
  });

  test(":not-in excludes resources with any matching coding and includes missing/other-system/non-matching", async () => {
    const allPublicTasks = ["t-a", "t-b", "t-c", "t-inactive", "t-missing", "t-multi", "t-sys-only", "t-wrong-sys"];

    // Not in v1 ({A, B}): excludes t-a, t-b, AND t-multi (which has both A and Z); keeps t-wrong-sys, t-missing, t-sys-only, t-inactive, t-c
    const notV1 = new URLSearchParams({ "code:not-in": `${vsVersioned}|1.0`, _sort: "_id" }).toString();
    const expectedNotV1 = ["t-c", "t-inactive", "t-missing", "t-sys-only", "t-wrong-sys"];
    expect(await matchIds(publicGrant, "Task", notV1, "GET")).toEqual(expectedNotV1);
    expect(await matchIds(publicGrant, "Task", notV1, "POST")).toEqual(expectedNotV1);

    // Comma union on :in and :not-in (v2={B,C} U compose={A} = {A,B,C})
    const unionIn = new URLSearchParams({ "code:in": `${vsVersioned}|2.0,${vsCompose}`, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", unionIn, "GET")).toEqual(["t-a", "t-b", "t-c", "t-multi"]);

    const unionNotIn = new URLSearchParams({ "code:not-in": `${vsVersioned}|2.0,${vsCompose}`, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", unionNotIn, "GET")).toEqual([
      "t-inactive",
      "t-missing",
      "t-sys-only",
      "t-wrong-sys",
    ]);

    // Repeated :in intersects (v1={A,B} ∩ v2={B,C} = {B})
    const inter = new URLSearchParams([
      ["code:in", `${vsVersioned}|1.0`],
      ["code:in", `${vsVersioned}|2.0`],
      ["_sort", "_id"],
    ]).toString();
    expect(await matchIds(publicGrant, "Task", inter, "GET")).toEqual(["t-b"]);

    // Sanity check all public tasks
    expect(await matchIds(publicGrant, "Task", "_sort=_id")).toEqual(allPublicTasks);
  });

  test("distinguishes empty expansions (200) from unavailable expansions (422) and unknown/hidden/deleted (identical 422)", async () => {
    const allPublicTasks = ["t-a", "t-b", "t-c", "t-inactive", "t-missing", "t-multi", "t-sys-only", "t-wrong-sys"];

    // 1. Empty expansions -> HTTP 200 (0 matches for :in, all visible for :not-in)
    for (const emptyVs of [vsEmptyTotal, vsEmptyContains, vsComposeEmpty]) {
      const inRes = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": emptyVs }).toString());
      expect(inRes.status, emptyVs).toBe(200);
      expect(inRes.body.total).toBe(0);
      expect(inRes.body.entry ?? []).toEqual([]);

      const notInIds = await matchIds(
        publicGrant,
        "Task",
        new URLSearchParams({ "code:not-in": emptyVs, _sort: "_id" }).toString()
      );
      expect(notInIds, emptyVs).toEqual(allPublicTasks);

      // Count-only works cleanly too
      const cntIn = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": emptyVs, _summary: "count" }).toString());
      expect(cntIn.status).toBe(200);
      expect(cntIn.body.total).toBe(0);

      const cntNotIn = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:not-in": emptyVs, _summary: "count" }).toString());
      expect(cntNotIn.status).toBe(200);
      expect(cntNotIn.body.total).toBe(allPublicTasks.length);
    }

    // 2. Unavailable expansions -> HTTP 422 OperationOutcome
    for (const unavailVs of [vsUnavailableFilter, vsUnavailableWhole, vsUnavailableStub, vsUnavailableCountOnly]) {
      for (const mod of ["in", "not-in"] as const) {
        const res = await req(publicGrant, "GET", "Task", new URLSearchParams({ [`code:${mod}`]: unavailVs }).toString());
        expect(res.status, `${unavailVs} (${mod})`).toBe(422);
        expect(res.body.resourceType).toBe("OperationOutcome");
        expect(res.body.issue[0].diagnostics).toContain("unavailable");
      }
    }

    // 3. Unknown, wrong version, hidden/restricted, and deleted ValueSets -> IDENTICAL 422 OperationOutcome
    const unknownRes = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": "http://example.org/vs/does-not-exist" }).toString());
    const wrongVerRes = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": `${vsVersioned}|9.9` }).toString());
    const hiddenRes = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": vsSecret }).toString());
    const hiddenNotInRes = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:not-in": vsSecret }).toString());
    const deletedRes = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": vsDeleted }).toString());

    for (const res of [unknownRes, wrongVerRes, hiddenRes, hiddenNotInRes, deletedRes]) {
      expect(res.status).toBe(422);
      expect(res.body.resourceType).toBe("OperationOutcome");
      expect(res.body.issue[0].diagnostics).toBe(unknownRes.body.issue[0].diagnostics);
    }
    // Distinct diagnostics between missing/hidden vs unavailable
    const unavailSample = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": vsUnavailableFilter }).toString());
    expect(unavailSample.body.issue[0].diagnostics).not.toBe(unknownRes.body.issue[0].diagnostics);

    // Comma list containing a missing ValueSet fails with 422
    const mixedMissing = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:in": `${vsCompose},http://example.org/vs/missing` }).toString());
    expect(mixedMissing.status).toBe(422);
  });

  test("enforces RLS on both ValueSet visibility and target resources, plus chains, pagination, and 400 validation", async () => {
    // allGrant CAN see private ValueSet vsSecret ({A}) AND private Task t-priv-a
    const secretQuery = new URLSearchParams({ "code:in": vsSecret, _sort: "_id" }).toString();
    expect(await matchIds(allGrant, "Task", secretQuery, "GET")).toEqual(["t-a", "t-multi", "t-priv-a"]);

    // publicGrant sees only public matches for public ValueSet v1 (t-priv-a is hidden)
    const v1Query = new URLSearchParams({ "code:in": `${vsVersioned}|1.0`, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", v1Query, "GET")).toEqual(["t-a", "t-b", "t-multi"]);
    expect(await matchIds(allGrant, "Task", v1Query, "GET")).toEqual(["t-a", "t-b", "t-multi", "t-priv-a"]);

    // Forward chain and reverse _has with :in
    expect(
      await matchIds(publicGrant, "Task", new URLSearchParams({ "part-of.code:in": `${vsVersioned}|2.0` }).toString())
    ).toEqual(["t-multi"]);
    expect(
      await matchIds(publicGrant, "Task", new URLSearchParams({ "_has:Task:part-of:code:in": vsCompose }).toString())
    ).toEqual(["t-b"]);

    // Pagination across 2 pages (_count=2 over 3 hits: t-a, t-b, t-multi)
    const p1 = await req(
      publicGrant,
      "GET",
      "Task",
      new URLSearchParams({ "code:in": `${vsVersioned}|1.0`, _sort: "_id", _count: "2" }).toString()
    );
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(3);
    expect(p1.body.entry.map((e: any) => e.resource.id)).toEqual(["t-a", "t-b"]);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeTruthy();
    const p2Res = await engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json() as any;
    expect(p2.entry.map((e: any) => e.resource.id)).toEqual(["t-multi"]);

    // Validation errors -> 400 OperationOutcome
    for (const [type, query] of [
      ["Task", "_id:in=http://example.org/vs/x"],
      ["Practitioner", "active:in=http://example.org/vs/x"],
      ["Task", "code:in=http://example.org/vs/x|"],
      ["Task", "code:in=http://example.org/vs/x%23frag"],
      ["Task", "summary:in=http://example.org/vs/x"],
    ]) {
      const bad = await req(publicGrant, "GET", type, query);
      expect(bad.status, `${type}?${query}`).toBe(400);
      expect(bad.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("limits aggregate visible body bytes across negative searches", async () => {
    const refs = ["ValueSet/budget-one", "ValueSet/budget-two"];
    await seed(db, refs.map(ref => ({
      scope: "public",
      resource: {
        resourceType: "ValueSet",
        id: ref.split("/")[1],
        status: "active",
        description: "x".repeat(maxTerminologyBytes / 2),
        expansion: { timestamp: "2026-01-01T00:00:00Z", total: 0 },
      },
    })));
    const request = (value: string) =>
      req(publicGrant, "GET", "Task", new URLSearchParams({ "code:not-in": value }).toString());
    for (const ref of refs) expect((await request(ref)).status).toBe(200);
    const rejected = await request(refs.join(","));
    expect(rejected.status).toBe(422);
    expect(rejected.body.issue[0].diagnostics).toContain("byte limit");
  }, 15000);
});

describe("R4-205 CodeSystem subsumption parsing and extraction", () => {
  test("parses system|code and rejects missing system or code", () => {
    expect(parseSubsumptionRef(["http://example.org/cs", "A"], "below")).toEqual({
      direction: "below",
      system: "http://example.org/cs",
      code: "A",
    });
    for (const bad of [["A"], ["", "A"], ["http://example.org/cs", ""], [""]]) {
      expect(() => parseSubsumptionRef(bad, "below")).toThrow(SearchError);
      expect(() => parseSubsumptionRef(bad, "above")).toThrow(SearchError);
    }
  });

  test("extracts descendants, ancestors, equivalence, cycles, and unavailable content", () => {
    const sys = "http://example.org/cs/tree";
    const cs = {
      resourceType: "CodeSystem",
      url: sys,
      status: "active",
      hierarchyMeaning: "is-a",
      content: "complete",
      concept: [
        {
          code: "ROOT",
          concept: [
            {
              code: "A",
              concept: [{ code: "A1" }, { code: "A2" }],
            },
            {
              code: "B",
              concept: [{ code: "B1" }],
            },
          ],
        },
      ],
    };

    const codes = (dir: "above" | "below", code: string) =>
      extractSubsumptionMembers(cs, dir, sys, code)
        .map((m) => m.code)
        .sort();

    expect(codes("below", "ROOT")).toEqual(["A", "A1", "A2", "B", "B1", "ROOT"]);
    expect(codes("below", "A")).toEqual(["A", "A1", "A2"]);
    expect(codes("below", "A1")).toEqual(["A1"]);
    expect(codes("above", "A1")).toEqual(["A", "A1", "ROOT"]);
    expect(codes("above", "ROOT")).toEqual(["ROOT"]);
    expect(codes("below", "UNKNOWN")).toEqual([]);
    expect(codes("above", "UNKNOWN")).toEqual([]);

    // Malicious cycle via parent properties terminates cleanly
    const cyclic = {
      resourceType: "CodeSystem",
      url: sys,
      status: "active",
      hierarchyMeaning: "is-a",
      content: "complete",
      concept: [
        { code: "X", property: [{ code: "parent", valueCode: "Y" }] },
        { code: "Y", property: [{ code: "parent", valueCode: "X" }] },
      ],
    };
    for (const direction of ["below", "above"] as const)
      expect(() => extractSubsumptionMembers(cyclic, direction, sys, "X")).toThrow(SearchError);

    // Unavailable content -> 422
    for (const content of ["not-present", "supplement"]) {
      try {
        extractSubsumptionMembers({ resourceType: "CodeSystem", status: "active", content }, "below", sys, "A");
        throw new Error("Expected 422");
      } catch (e) {
        expect(e).toBeInstanceOf(SearchError);
        expect((e as SearchError).status).toBe(422);
      }
    }
  });
});

describe.skipIf(!dsn)("R4-205 CodeSystem token :above and :below", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const publicGrant: Access = { actor: "cs-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "cs-admin", epoch: "1", scopes: ["public", "private"] };
  const csAnatomy = "http://example.org/cs/anatomy";
  const csOther = "http://example.org/cs/unrelated";
  const csSecret = "http://example.org/cs/secret";
  const csDeleted = "http://example.org/cs/deleted";
  const csNotPresent = "http://example.org/cs/not-present";
  const csCyclic = "http://example.org/cs/cyclic";

  async function req(
    grant: Access,
    method: "GET" | "POST",
    path: string,
    query: string
  ): Promise<{ status: number; body: any }> {
    const request =
      method === "GET"
        ? new Request(`${base}/${path}?${query}`)
        : new Request(`${base}/${path}/_search`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: query,
          });
    const res = await engine.handle(request, grant);
    return { status: res.status, body: await res.json() };
  }

  async function matchIds(
    grant: Access,
    path: string,
    query: string,
    method: "GET" | "POST" = "GET"
  ) {
    const { status, body } = await req(grant, method, path, query);
    expect(status, `${method} ${path}?${query}`).toBe(200);
    return (body.entry ?? [])
      .filter((e: any) => e.search?.mode === "match")
      .map((e: any) => e.resource.id as string);
  }

  beforeAll(async () => {
    const url = new URL(dsn!);
    const admin = new SQL(dsn!);
    dbName = "term_cs_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + dbName);
    } finally {
      await admin.close();
    }
    url.pathname = "/" + dbName;
    db = new SQL(url.href);
    await initialize(db);
    engine = new Engine(db, base);

    const task = (id: string, codings: { system?: string; code?: string }[], partOf?: string) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      code: { coding: codings },
      ...(partOf ? { partOf: [{ reference: partOf }] } : {}),
    });

    await seed(db, [
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-anatomy",
          url: csAnatomy,
          status: "active",
          content: "complete",
          hierarchyMeaning: "is-a",
          concept: [
            {
              code: "BODY",
              concept: [
                {
                  code: "HEAD",
                  concept: [{ code: "BRAIN" }, { code: "EYE" }],
                },
                {
                  code: "LIMB",
                  concept: [{ code: "ARM" }],
                },
              ],
            },
          ],
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-not-present",
          url: csNotPresent,
          status: "active",
          content: "not-present",
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-cyclic",
          url: csCyclic,
          status: "active",
          hierarchyMeaning: "is-a",
          content: "complete",
          concept: [
            { code: "C1", property: [{ code: "parent", valueCode: "C2" }] },
            { code: "C2", property: [{ code: "parent", valueCode: "C1" }] },
          ],
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-deleted",
          url: csDeleted,
          status: "active",
          hierarchyMeaning: "is-a",
          content: "complete",
          concept: [{ code: "BODY" }],
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-secret",
          url: csSecret,
          status: "active",
          hierarchyMeaning: "is-a",
          content: "complete",
          concept: [{ code: "SEC-ROOT", concept: [{ code: "SEC-LEAF" }] }],
        },
        scope: "private",
      },
      { resource: task("t-body", [{ system: csAnatomy, code: "BODY" }]), scope: "public" },
      { resource: task("t-head", [{ system: csAnatomy, code: "HEAD" }]), scope: "public" },
      { resource: task("t-brain", [{ system: csAnatomy, code: "BRAIN" }], "Task/t-head"), scope: "public" },
      { resource: task("t-eye", [{ system: csAnatomy, code: "EYE" }]), scope: "public" },
      { resource: task("t-limb", [{ system: csAnatomy, code: "LIMB" }]), scope: "public" },
      { resource: task("t-arm", [{ system: csAnatomy, code: "ARM" }]), scope: "public" },
      { resource: task("t-other-sys", [{ system: csOther, code: "BRAIN" }, { system: csOther, code: "BODY" }]), scope: "public" },
      { resource: task("t-cyclic", [{ system: csCyclic, code: "C2" }]), scope: "public" },
      { resource: task("t-sec-leaf", [{ system: csSecret, code: "SEC-LEAF" }]), scope: "public" },
      { resource: task("t-priv-brain", [{ system: csAnatomy, code: "BRAIN" }]), scope: "private" },
    ]);

    await transaction(db, { actor: "cs-seed", scope: "public" }, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "DELETE", url: "CodeSystem/cs-deleted" } }],
    });
  });

  afterAll(async () => {
    await db?.close();
    const admin = new SQL(dsn!);
    try {
      await admin.unsafe("drop database if exists " + dbName);
    } finally {
      await admin.close();
    }
  });

  test("matches descendants (:below), ancestors (:above), equivalence, and isolates unrelated systems", async () => {
    const belowHead = new URLSearchParams({ "code:below": `${csAnatomy}|HEAD`, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", belowHead, "GET")).toEqual(["t-brain", "t-eye", "t-head"]);
    expect(await matchIds(publicGrant, "Task", belowHead, "POST")).toEqual(["t-brain", "t-eye", "t-head"]);

    const aboveBrain = new URLSearchParams({ "code:above": `${csAnatomy}|BRAIN`, _sort: "_id" }).toString();
    expect(await matchIds(publicGrant, "Task", aboveBrain, "GET")).toEqual(["t-body", "t-brain", "t-head"]);
    expect(await matchIds(publicGrant, "Task", aboveBrain, "POST")).toEqual(["t-body", "t-brain", "t-head"]);

    // Equivalence at leaf / root
    expect(
      await matchIds(publicGrant, "Task", new URLSearchParams({ "code:below": `${csAnatomy}|ARM`, _sort: "_id" }).toString())
    ).toEqual(["t-arm"]);
    expect(
      await matchIds(publicGrant, "Task", new URLSearchParams({ "code:above": `${csAnatomy}|BODY`, _sort: "_id" }).toString())
    ).toEqual(["t-body"]);

    // Comma union and repeated intersection
    expect(
      await matchIds(
        publicGrant,
        "Task",
        new URLSearchParams({ "code:below": `${csAnatomy}|EYE,${csAnatomy}|ARM`, _sort: "_id" }).toString()
      )
    ).toEqual(["t-arm", "t-eye"]);
    expect(
      await matchIds(
        publicGrant,
        "Task",
        new URLSearchParams([
          ["code:below", `${csAnatomy}|HEAD`],
          ["code:above", `${csAnatomy}|BRAIN`],
          ["_sort", "_id"],
        ]).toString()
      )
    ).toEqual(["t-brain", "t-head"]);

    // Unknown code in known CodeSystem -> HTTP 200, 0 matches
    const unknownCode = await req(
      publicGrant,
      "GET",
      "Task",
      new URLSearchParams({ "code:below": `${csAnatomy}|NONEXISTENT` }).toString()
    );
    expect(unknownCode.status).toBe(200);
    expect(unknownCode.body.total).toBe(0);

    // Invalid hierarchies fail before selecting resources.
    expect((await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:below": `${csCyclic}|C1` }).toString())).status).toBe(422);
  });

  test("enforces RLS, identical 422 non-disclosure, chains, pagination, and 400 validation", async () => {
    // Unknown, hidden, and deleted CodeSystems return identical 422 OperationOutcome
    const unknownCs = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:below": "http://example.org/cs/missing|A" }).toString());
    const hiddenCs = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:below": `${csSecret}|SEC-ROOT` }).toString());
    const deletedCs = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:below": `${csDeleted}|BODY` }).toString());
    for (const res of [unknownCs, hiddenCs, deletedCs]) {
      expect(res.status).toBe(422);
      expect(res.body.resourceType).toBe("OperationOutcome");
      expect(res.body.issue[0].diagnostics).toBe(unknownCs.body.issue[0].diagnostics);
    }

    // content=not-present -> 422 unavailable
    const unavail = await req(publicGrant, "GET", "Task", new URLSearchParams({ "code:below": `${csNotPresent}|X` }).toString());
    expect(unavail.status).toBe(422);
    expect(unavail.body.issue[0].diagnostics).toContain("unavailable");

    // allGrant sees restricted CodeSystem and restricted Task t-priv-brain
    expect(
      await matchIds(allGrant, "Task", new URLSearchParams({ "code:below": `${csSecret}|SEC-ROOT` }).toString())
    ).toEqual(["t-sec-leaf"]);
    expect(
      await matchIds(allGrant, "Task", new URLSearchParams({ "code:below": `${csAnatomy}|HEAD`, _sort: "_id" }).toString())
    ).toEqual(["t-brain", "t-eye", "t-head", "t-priv-brain"]);

    // Chains & pagination
    expect(
      await matchIds(publicGrant, "Task", new URLSearchParams({ "part-of.code:above": `${csAnatomy}|BRAIN` }).toString())
    ).toEqual(["t-brain"]);
    const p1 = await req(
      publicGrant,
      "GET",
      "Task",
      new URLSearchParams({ "code:below": `${csAnatomy}|HEAD`, _sort: "_id", _count: "2" }).toString()
    );
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(3);
    expect(p1.body.entry.map((e: any) => e.resource.id)).toEqual(["t-brain", "t-eye"]);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    const p2 = await (await engine.handle(new Request(nextUrl), publicGrant)).json() as any;
    expect(p2.entry.map((e: any) => e.resource.id)).toEqual(["t-head"]);

    // 400 validation: missing system, missing code, disallowed fields
    for (const [type, query] of [
      ["Task", "code:below=HEAD"],
      ["Task", "code:below=|HEAD"],
      ["Task", "code:above=HEAD"],
      ["Task", `code:below=${encodeURIComponent(csAnatomy)}|`],
      ["Task", `_id:below=${encodeURIComponent(csAnatomy)}|HEAD`],
      ["Practitioner", `active:below=${encodeURIComponent(csAnatomy)}|true`],
    ]) {
      const bad = await req(publicGrant, "GET", type, query);
      expect(bad.status, `${type}?${query}`).toBe(400);
      expect(bad.body.resourceType).toBe("OperationOutcome");
    }
  });
});

describe.skipIf(!dsn)("R4-303 _filter terminology operators (in, ni, ss, sb)", () => {
  let db: SQL, engine: Engine, dbName: string;
  const base = "http://localhost/fhir";
  const publicGrant: Access = { actor: "flt-term-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "flt-term-admin", epoch: "1", scopes: ["public", "private"] };
  const snomed = "http://snomed.info/sct";
  const loinc = "http://loinc.org";
  const csOther = "http://example.org/cs/other";
  const csSecret = "http://example.org/cs/secret-flt";
  const vsVersioned = "http://example.org/vs/flt-set";
  const vsEmpty = "http://example.org/vs/flt-empty";
  const vsUnavail = "http://example.org/vs/flt-unavail";
  const vsSecret = "http://example.org/vs/flt-secret";

  async function req(
    grant: Access,
    method: "GET" | "POST",
    path: string,
    query: string,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: any }> {
    const request =
      method === "GET"
        ? new Request(`${base}/${path}?${query}`, { headers })
        : new Request(`${base}/${path}/_search`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: query,
          });
    const res = await engine.handle(request, grant);
    return { status: res.status, body: await res.json() };
  }

  async function filterIds(
    grant: Access,
    expr: string,
    method: "GET" | "POST" = "GET",
    headers: Record<string, string> = {}
  ) {
    const params = new URLSearchParams({ _filter: expr, _sort: "_id" }).toString();
    const { status, body } = await req(grant, method, "Task", params, headers);
    expect(status, `${method} _filter=${expr}`).toBe(200);
    return (body.entry ?? [])
      .filter((e: any) => e.search?.mode === "match")
      .map((e: any) => e.resource.id as string);
  }

  beforeAll(async () => {
    const url = new URL(dsn!);
    const admin = new SQL(dsn!);
    dbName = "term_flt_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + dbName);
    } finally {
      await admin.close();
    }
    url.pathname = "/" + dbName;
    db = new SQL(url.href);
    await initialize(db);
    engine = new Engine(db, base);

    const task = (id: string, codings?: { system?: string; code?: string }[], partOf?: string) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      ...(codings ? { code: { coding: codings } } : {}),
      ...(partOf ? { partOf: [{ reference: partOf }] } : {}),
    });

    await seed(db, [
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-snomed",
          url: snomed,
          status: "active",
          hierarchyMeaning: "is-a",
          content: "complete",
          concept: [
            {
              code: "BODY",
              concept: [
                { code: "HEAD", concept: [{ code: "BRAIN" }, { code: "EYE" }] },
                { code: "LIMB", concept: [{ code: "ARM" }] },
              ],
            },
          ],
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-loinc",
          url: loinc,
          status: "active",
          hierarchyMeaning: "is-a",
          content: "complete",
          concept: [{ code: "PANEL", concept: [{ code: "LAB1" }] }],
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "CodeSystem",
          id: "cs-secret-flt",
          url: csSecret,
          status: "active",
          hierarchyMeaning: "is-a",
          content: "complete",
          concept: [{ code: "SROOT", concept: [{ code: "SLEAF" }] }],
        },
        scope: "private",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-flt-v1",
          url: vsVersioned,
          version: "1.0",
          status: "retired",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 2,
            contains: [
              { system: snomed, code: "BRAIN" },
              { system: snomed, code: "ARM" },
            ],
          },
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-flt-v2",
          url: vsVersioned,
          version: "2.0",
          status: "active",
          expansion: {
            timestamp: "2026-02-01T00:00:00Z",
            total: 1,
            contains: [{ system: loinc, code: "LAB1" }],
          },
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-flt-empty",
          url: vsEmpty,
          status: "active",
          expansion: { timestamp: "2026-01-01T00:00:00Z", total: 0 },
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-flt-unavail",
          url: vsUnavail,
          status: "active",
          compose: { include: [{ system: snomed }] },
        },
        scope: "public",
      },
      {
        resource: {
          resourceType: "ValueSet",
          id: "vs-flt-secret",
          url: vsSecret,
          status: "active",
          expansion: {
            timestamp: "2026-01-01T00:00:00Z",
            total: 1,
            contains: [{ system: snomed, code: "BRAIN" }],
          },
        },
        scope: "private",
      },
      { resource: task("t-body", [{ system: snomed, code: "BODY" }]), scope: "public" },
      { resource: task("t-head", [{ system: snomed, code: "HEAD" }]), scope: "public" },
      { resource: task("t-brain", [{ system: snomed, code: "BRAIN" }], "Task/t-head"), scope: "public" },
      { resource: task("t-eye", [{ system: snomed, code: "EYE" }]), scope: "public" },
      { resource: task("t-arm", [{ system: snomed, code: "ARM" }]), scope: "public" },
      {
        // Repeated codings: BRAIN (in v1) + OTHER (not in v1)
        resource: task("t-multi", [
          { system: snomed, code: "BRAIN" },
          { system: csOther, code: "OTHER" },
        ]),
        scope: "public",
      },
      { resource: task("t-lab", [{ system: loinc, code: "LAB1" }]), scope: "public" },
      { resource: task("t-other-sys", [{ system: csOther, code: "BRAIN" }]), scope: "public" },
      { resource: task("t-missing"), scope: "public" },
      { resource: task("t-priv-brain", [{ system: snomed, code: "BRAIN" }]), scope: "private" },
    ]);
  });

  afterAll(async () => {
    await db?.close();
    const admin = new SQL(dsn!);
    try {
      await admin.unsafe("drop database if exists " + dbName);
    } finally {
      await admin.close();
    }
  });

  test("evaluates in, ni, not (in) across versioned, empty, and repeated codings on GET and POST", async () => {
    const allPublic = ["t-arm", "t-body", "t-brain", "t-eye", "t-head", "t-lab", "t-missing", "t-multi", "t-other-sys"];

    // Versioned in: v1={BRAIN, ARM}, v2/active={LAB1}
    expect(await filterIds(publicGrant, `code in "${vsVersioned}|1.0"`, "GET")).toEqual(["t-arm", "t-brain", "t-multi"]);
    expect(await filterIds(publicGrant, `code in "${vsVersioned}|1.0"`, "POST")).toEqual(["t-arm", "t-brain", "t-multi"]);
    expect(await filterIds(publicGrant, `code in "${vsVersioned}|2.0"`)).toEqual(["t-lab"]);
    expect((await req(publicGrant, "GET", "Task", new URLSearchParams({ _filter: `code in "${vsVersioned}"` }).toString())).status).toBe(422);

    // ni vs not (in) on repeated codings & missing values:
    // Both exclude t-multi (has BRAIN in v1) and both include t-missing (none of its concepts are in v1)
    const expectedNotV1 = ["t-body", "t-eye", "t-head", "t-lab", "t-missing", "t-other-sys"];
    expect(await filterIds(publicGrant, `code ni "${vsVersioned}|1.0"`, "GET")).toEqual(expectedNotV1);
    expect(await filterIds(publicGrant, `code ni "${vsVersioned}|1.0"`, "POST")).toEqual(expectedNotV1);
    expect(await filterIds(publicGrant, `not (code in "${vsVersioned}|1.0")`)).toEqual(expectedNotV1);

    // Empty ValueSet expansion
    expect(await filterIds(publicGrant, `code in "${vsEmpty}"`)).toEqual([]);
    expect(await filterIds(publicGrant, `code ni "${vsEmpty}"`)).toEqual(allPublic);
    expect(await filterIds(publicGrant, `not (code in "${vsEmpty}")`)).toEqual(allPublic);
  });

  test("evaluates ss (:above) and sb (:below) with namespace shortcuts, negation, chains, and portable profile", async () => {
    const portable = { prefer: "filter-profile=r4" };

    // sb = subsumed by (:below) — with full URI and with snomed shortcut
    expect(await filterIds(publicGrant, `code sb "${snomed}|HEAD"`, "GET", portable)).toEqual(["t-brain", "t-eye", "t-head", "t-multi"]);
    expect(await filterIds(publicGrant, `code sb "snomed|HEAD"`, "POST", portable)).toEqual(["t-brain", "t-eye", "t-head", "t-multi"]);
    expect(await filterIds(publicGrant, `code sb "loinc|PANEL"`, "GET", portable)).toEqual(["t-lab"]);

    // ss = subsumes (:above) — with full URI and with snomed shortcut
    expect(await filterIds(publicGrant, `code ss "${snomed}|BRAIN"`, "GET", portable)).toEqual(["t-body", "t-brain", "t-head", "t-multi"]);
    expect(await filterIds(publicGrant, `code ss "snomed|BRAIN"`, "POST", portable)).toEqual(["t-body", "t-brain", "t-head", "t-multi"]);

    // not (sb) excludes HEAD/BRAIN/EYE/multi and includes BODY, ARM, LAB, other-sys, missing
    expect(await filterIds(publicGrant, `not (code sb "snomed|HEAD")`, "GET", portable)).toEqual([
      "t-arm",
      "t-body",
      "t-lab",
      "t-missing",
      "t-other-sys",
    ]);

    // Compound boolean + portable profile accepts in/ni/ss/sb
    expect(
      await filterIds(
        publicGrant,
        `(code sb "snomed|HEAD" or code in "${vsVersioned}|2.0") and code ni "${vsVersioned}|1.0"`,
        "GET",
        portable
      )
    ).toEqual(["t-eye", "t-head", "t-lab"]);

    // Forward chain and bracketed reverse
    expect(await filterIds(publicGrant, `part-of.code ss "snomed|BRAIN"`)).toEqual(["t-brain"]);
    expect(await filterIds(publicGrant, `_has:Task:part-of[code in "${vsVersioned}|1.0"]`)).toEqual(["t-head"]);
  });

  test("direct and Boolean terminology predicates agree on counts and every continuation", async () => {
    for (const [modifier, operator, value, expected] of [
      ["above", "ss", snomed + "|BRAIN", ["t-body", "t-brain", "t-head", "t-multi"]],
      ["below", "sb", snomed + "|HEAD", ["t-brain", "t-eye", "t-head", "t-multi"]],
      ["in", "in", vsVersioned + "|1.0", ["t-arm", "t-brain", "t-multi"]],
      ["not-in", "ni", vsVersioned + "|1.0", ["t-body", "t-eye", "t-head", "t-lab", "t-missing", "t-other-sys"]],
    ] as const) {
      for (const query of [
        new URLSearchParams({ ["code:" + modifier]: value }),
        new URLSearchParams({ _filter: `code ${operator} "${value}"` }),
      ]) {
        query.set("_summary", "count");
        const count = await req(publicGrant, "GET", "Task", query.toString());
        expect(count.status).toBe(200);
        expect(count.body.total).toBe(expected.length);
        query.delete("_summary");
        query.set("_count", "2");
        query.set("_sort", "_id");
        const first = await req(publicGrant, "POST", "Task", query.toString());
        expect(first.status).toBe(200);
        let page = first.body;
        for (let i = 0; i < expected.length; i += 2) {
          expect(page.total).toBe(expected.length);
          expect(page.entry.map((e: any) => e.resource.id)).toEqual(expected.slice(i, i + 2));
          const next = page.link?.find((l: any) => l.relation === "next")?.url;
          expect(!!next).toBe(i + 2 < expected.length);
          if (!next) break;
          const res = await engine.handle(new Request(next), publicGrant);
          expect(res.status).toBe(200);
          page = await res.json();
        }
      }
    }
  });

  test("incomplete sets, incompatible hierarchies and ambiguous versions fail before negation", async () => {
    const vs = "http://example.org/vs/bad-";
    const cs = "http://example.org/cs/bad-";
    const timestamp = "2026-01-01T00:00:00Z";
    const contains = [{system:snomed,code:"BRAIN"}];
    const expansions = [
      {timestamp,contains,total:1,_offset:{extension:[{url:"urn:unknown",valueString:"unknown"}]}},
      {timestamp,contains,total:2,offset:1}, {timestamp,contains,total:2},
      {timestamp,contains}, {timestamp}, {timestamp,total:1,contains,parameter:[{name:"filter",valueString:"BRAIN"}]},
    ];
    const hierarchies = [
      {content:"fragment",hierarchyMeaning:"is-a"}, {content:"complete",hierarchyMeaning:"part-of"},
      {content:"complete"}, {content:"complete",hierarchyMeaning:"is-a"},
    ];
    const versioned = (version:string,scope:string) => [
      {resource:{resourceType:"CodeSystem",id:"sys-"+version,version,status:"active",url:cs+"multi",
        ...hierarchies[3],concept:[{code:"A"}]},scope},
      {resource:{resourceType:"ValueSet",id:"set-"+version,version:"same",status:"active",url:vs+"duplicate",
        expansion:{timestamp,contains,total:1}},scope},
    ];
    await seed(db, [
      ...expansions.map((expansion,i)=>({resource:{resourceType:"ValueSet",status:"active",id:"page-"+i,url:vs+i,expansion},scope:"public"})),
      ...hierarchies.slice(0,3).map((def,i)=>({resource:{resourceType:"CodeSystem",status:"active",id:"tree-"+i,url:cs+i,...def,
        concept:[{code:"A",concept:[{code:"B"}]}]},scope:"public"})),
      ...versioned("one","public"), ...versioned("two","private"),
    ]);
    const check = async (grant:Access,args:Record<string,string>, status:number) => {
      for (const method of ["GET","POST"] as const) {
        const result = await req(grant,method,"Task",new URLSearchParams(args).toString());
        expect(result.status, JSON.stringify(args)).toBe(status);
        if (status === 422) {
          expect(result.body.resourceType).toBe("OperationOutcome");
          expect(result.body.entry).toBeUndefined();
        }
      }
    };
    for (const url of [...expansions.map((_,i)=>vs+i),vsVersioned]) {
      await check(publicGrant, {"code:not-in":url},422);
      await check(publicGrant, {_filter:`code ni "${url}"`},422);
      await check(publicGrant, {_filter:`not (code in "${url}")`},422);
    }
    for (const i of [0,1,2]) {
      await check(publicGrant, {"code:above":cs+i+"|A"},422);
      await check(publicGrant, {_filter:`not (code sb "${cs}${i}|A")`},422);
    }
    for (const grant of [publicGrant, allGrant]) {
      const expected = grant === publicGrant ? 200 : 422;
      await check(grant, {"code:below":cs+"multi|A"},expected);
      await check(grant, {"code:not-in":vs+"duplicate|same"},expected);
    }
  });

  test("enforces RLS, identical 422 non-disclosure, and 400 validation in _filter", async () => {
    // Hidden vs unknown ValueSet -> identical 422
    const unkVs = await req(publicGrant, "GET", "Task", new URLSearchParams({ _filter: 'code in "http://example.org/vs/nope"' }).toString());
    const hidVs = await req(publicGrant, "GET", "Task", new URLSearchParams({ _filter: `code in "${vsSecret}"` }).toString());
    expect(unkVs.status).toBe(422);
    expect(hidVs.status).toBe(422);
    expect(hidVs.body.issue[0].diagnostics).toBe(unkVs.body.issue[0].diagnostics);

    // Unavailable ValueSet -> 422 unavailable
    const unavailVs = await req(publicGrant, "GET", "Task", new URLSearchParams({ _filter: `code in "${vsUnavail}"` }).toString());
    expect(unavailVs.status).toBe(422);
    expect(unavailVs.body.issue[0].diagnostics).toContain("unavailable");

    // Hidden vs unknown CodeSystem -> identical 422
    const unkCs = await req(publicGrant, "GET", "Task", new URLSearchParams({ _filter: 'code sb "http://example.org/cs/nope|X"' }).toString());
    const hidCs = await req(publicGrant, "GET", "Task", new URLSearchParams({ _filter: `code sb "${csSecret}|SROOT"` }).toString());
    expect(unkCs.status).toBe(422);
    expect(hidCs.status).toBe(422);
    expect(hidCs.body.issue[0].diagnostics).toBe(unkCs.body.issue[0].diagnostics);

    // allGrant can see private ValueSet and private Task t-priv-brain
    expect(await filterIds(allGrant, `code in "${vsSecret}"`)).toEqual(["t-brain", "t-multi", "t-priv-brain"]);
    expect(await filterIds(allGrant, `code sb "snomed|HEAD"`)).toEqual(["t-brain", "t-eye", "t-head", "t-multi", "t-priv-brain"]);

    // 400 validation errors
    for (const [type, expr] of [
      ["Task", 'code sb "HEAD"'],
      ["Task", 'code ss "|BRAIN"'],
      ["Task", '_id in "http://example.org/vs/x"'],
      ["Practitioner", 'active in "http://example.org/vs/x"'],
      ["Task", 'summary in "http://example.org/vs/x"'],
      ["Task", 'code in "http://example.org/vs/x|"'],
    ]) {
      const bad = await req(publicGrant, "GET", type, new URLSearchParams({ _filter: expr }).toString());
      expect(bad.status, `${type} _filter=${expr}`).toBe(400);
      expect(bad.body.resourceType).toBe("OperationOutcome");
    }
  });
});
