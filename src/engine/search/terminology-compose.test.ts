import { beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { seed, type Access } from "../store";
import { filterQuery, searchFixture } from "./search-fixture";
import { extractValueSetMembers, resolveTerminology } from "./terminology";

const system = "https://example.org/codes";
const url = (id: string) => "https://example.org/sets/" + id;
const ref = (id: string) => ({ valueSet: [url(id)] });
const codes = (...values: string[]) => ({ system, concept: values.map(code => ({ code })) });
const set = (id: string, include: object[], exclude?: object[]) => ({
  resourceType: "ValueSet", id, url: url(id), status: "active", compose: { include, exclude },
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("composed local ValueSets", () => {
  const reader = searchFixture();
  const visible: Access = { actor: "reader", epoch: "1", scopes: ["public"] };
  const both: Access = { actor: "both", epoch: "1", scopes: ["public", "private"] };
  const query = (id: string, modifier = "in") =>
    new URLSearchParams({ ["code:" + modifier]: "ValueSet/" + id, _sort: "_id" }).toString();

  beforeAll(async () => {
    const resources = [
      ...["a", "b", "c"].map(code => ({
        resourceType: "Task", id: code, status: "requested", intent: "order",
        code: { coding: [{ system, code }] },
      })),
      { ...set("one", [codes("a")]), url: url("versioned"), version: "1" },
      { ...set("two", [codes("b")]), url: url("versioned"), version: "2" },
      {
        resourceType: "ValueSet", id: "expanded", url: url("expanded"), status: "active",
        expansion: { timestamp: "2024-01-01T00:00:00Z", total: 2, contains: [{ system, code: "a" }, { system, code: "c" }] },
      },
      set("nested", [ref("expanded")], [ref("versioned|1")]), // c
      set("outer", [codes("c"), ref("nested"), ref("versioned|2")]), // b,c
      set("minus", [ref("expanded"), ref("outer")], [ref("nested")]), // a,b
      set("empty", [ref("nested")], [ref("nested")]),
      set("private-include", [ref("secret")]),
      set("private-exclude", [ref("expanded")], [ref("secret")]),
      set("missing", [ref("absent")]),
      set("removed", [codes("a")]),
      set("parent", [ref("removed")]),
      set("ambiguous", [ref("versioned")]),
      set("wrong-version", [codes("b")], [ref("versioned|3")]),
      set("cycle", [ref("loop")]),
      set("loop", [ref("empty")], [ref("cycle")]),
      {
        resourceType: "ValueSet", id: "partial", url: url("partial"), status: "active",
        expansion: { timestamp: "2024-01-01T00:00:00Z", total: 2, contains: [{ system, code: "a" }] },
      },
      set("incomplete", [ref("empty")], [ref("partial")]),
      set("mixed", [codes("a")], [{ ...ref("nested"), ...codes("b") }]),
    ];
    await seed(reader.db, [
      ...resources.map(resource => ({ resource, scope: "public" })),
      { resource: set("secret", [codes("a")]), scope: "private" },
    ]);
  });

  test("nested imports use exact versions, union includes and subtract exclusions", async () => {
    for (const [id, positive, negative] of [
      ["outer", ["b", "c"], ["a"]],
      ["minus", ["a", "b"], ["c"]],
      ["empty", [], ["a", "b", "c"]],
    ] satisfies [string, string[], string[]][]) {
      expect(await reader.matchIds(visible, "Task", query(id))).toEqual(positive);
      expect(await reader.matchIds(visible, "Task", query(id, "not-in"))).toEqual(negative);
      expect(await reader.matchIds(visible, "Task", filterQuery(`code in "${url(id)}"`), "POST")).toEqual(positive);
      expect(await reader.matchIds(visible, "Task", filterQuery(`code ni "${url(id)}"`), "POST")).toEqual(negative);
    }
  });

  async function unavailable(id: string) {
    expect((await reader.req(visible, "GET", "Task", query(id))).status, id).toBe(422);
    const result = await reader.req(visible, "GET", "Task", query(id, "not-in"));
    expect(result.status, id).toBe(422);
    expect(result.body.resourceType).toBe("OperationOutcome");
    const post = await reader.req(visible, "POST", "Task", filterQuery(`code ni "${url(id)}"`));
    expect(post.status, id).toBe(422);
    return result.body.issue[0].diagnostics;
  }

  test("every included and excluded dependency must be live, visible and unambiguous for this reader", async () => {
    const missing = await unavailable("missing");
    expect(await reader.matchIds(both, "Task", query("private-include"))).toEqual(["a"]);
    expect(await reader.matchIds(both, "Task", query("private-exclude"))).toEqual(["c"]);
    expect(await reader.matchIds(visible, "Task", query("parent"))).toEqual(["a"]);
    await transaction(reader.db, { actor: "writer", scope: "public" }, {
      resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method: "DELETE", url: "ValueSet/removed", ifMatch: 'W/"1"' } }],
    });
    for (const id of ["private-include", "private-exclude", "parent", "ambiguous", "wrong-version"])
      expect(await unavailable(id)).toBe(missing);
  });

  test("negative predicates reject cycles, mixed and incomplete groups even when the included set is empty", async () => {
    for (const id of ["cycle", "mixed", "incomplete"]) await unavailable(id);
  });
});

// A synthetic transaction makes the number of lookup attempts observable.
function fixture(get: (url: string) => object) {
  const reads: string[] = [];
  const tx = { unsafe: async (_sql: string, [, , url]: string[]) => {
    reads.push(url);
    return [{ body: JSON.stringify(get(url)) }];
  } } as any;
  return { reads, run: (n = 0) => resolveTerminology(tx, {
    valueSets: [url("0")],
    subsumptions: Array.from({ length: n }, (_, i) => ({ direction: "below", system, code: String(i) })),
  }) };
}

test("invalid reference groups fail without attempting a nested lookup", async () => {
  expect(() => extractValueSetMembers(set("0", [ref("1")]))).toThrow("unavailable");
  for (const group of [
    { valueSet: url("1") }, { valueSet: [] }, { valueSet: [url("1"), url("2")] },
    { valueSet: ["ValueSet/relative"] }, ref("1|"), ref("1|v|x"), ref("1#fragment"), ref("1|bad version"),
    { ...ref("1"), _valueSet: [{}] }, { ...ref("1"), system }, { ...ref("1"), concept: [] },
    { ...ref("1"), filter: [] }, { ...ref("1"), version: "1" },
  ]) {
    const f = fixture(() => set("0", [group]));
    await expect(f.run()).rejects.toThrow("unavailable");
    expect(f.reads).toEqual([url("0")]);
  }
});

test("nested reads share the request lookup limit with hierarchy queries", async () => {
  const chain = fixture(key => set("x", [ref(String(Number(key.split("/").pop()) + 1))]));
  await expect(chain.run()).rejects.toThrow("lookup limit");
  expect(chain.reads.length).toBe(128);
  const mixed = fixture(() => set("0", [ref("1")]));
  await expect(mixed.run(127)).rejects.toThrow("lookup limit");
  expect(mixed.reads).toEqual([url("0")]);
});

test("cached exclusions still consume the aggregate member and byte budgets", async () => {
  const leaf = set("leaf", [codes(...Array.from({ length: 1000 }, (_, i) => String(i)))]);
  const root = set("0", [ref("leaf")], Array(50).fill(ref("leaf")));
  for (const expected of ["member limit", "byte limit"]) {
    if (expected === "byte limit") leaf.compose.include = [{ ...leaf.compose.include[0], system: system + "x".repeat(1024) }];
    const repeated = fixture(key => key === url("0") ? root : leaf);
    await expect(repeated.run()).rejects.toThrow(expected);
    expect(repeated.reads).toEqual([url("0"), url("leaf")]);
  }
});
