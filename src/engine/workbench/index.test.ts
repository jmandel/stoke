import { SQL } from "bun";
import { afterAll, beforeAll, describe, test, expect } from "bun:test";
import { compileQuery, issueSearchPath } from "../../query";
import { changeFacet } from "../../views/issueQuery";
import { EXT } from "../../model";
import { orSearch } from "../../orSearch";
import { Engine, initialize, seed } from "../store";
import { transaction } from "../commit";
import { validateResource } from "../wire";
import { facetUrl, workbenchPlan } from "./index";

const ctx = {
  me: "p",
  trackers: [],
  userByName: () => undefined,
  issueIdByKey: () => undefined,
  spaceIdByKey: () => undefined,
};
const expression = "assignee = currentUser() OR done = false ORDER BY key";
const compiled = compileQuery(expression, ctx);
const base = "http://localhost/fhir";
const url = process.env.ENGINE_TEST_DB;
const path =
  issueSearchPath(compiled, 0, 2) +
  "&_facet=tracker,owner,status&_facet=business-status";
const access = { actor: "member", epoch: "1", scopes: ["public", "ops"] };
const publicOnly = { ...access, scopes: ["public"] };
const ids = (bundle: any) => bundle.entry.map((e: any) => e.resource.id);

function task(
  id: string,
  key: string,
  tracker: string,
  status: string,
  owner?: string
) {
  return {
    resourceType: "Task",
    id,
    status,
    intent: "order",
    identifier: [{ value: key }],
    extension: [
      {
        url: EXT.issueTracker,
        valueReference: { reference: "Basic/" + tracker },
      },
    ],
    ...(owner ? { owner: { reference: "Practitioner/" + owner } } : {}),
    businessStatus: {
      coding: [
        { system: "urn:status", code: "open" },
        { system: "urn:status", code: "open" },
        { system: "urn:other", code: "open" },
      ],
    },
  };
}
const a = task("a", "A-10", "one", "requested", "p");
const b = task("b", "A-2", "one", "completed", "p");
const c = task("c", "B-1", "two", "requested");
const d = task("d", "B-2", "two", "requested", "hidden");
const e = task("e", "A-3", "one", "completed");
const visible = [a, b, c, d, e];
const pack = (scope: string, ...resources: any[]) =>
  resources.map((resource) => ({ scope, resource }));
const tracker = (id: string) => ({
  resourceType: "Basic",
  id,
  code: { text: "tracker" },
});
const who = (id: string) => ({ resourceType: "Practitioner", id });

function buckets(bundle: any) {
  return bundle.meta.extension.map((ext: any) => {
    expect(ext.url).toEqual(facetUrl);
    const [field, value, n] = ext.extension;
    return [
      field.valueCode,
      value.valueReference?.reference ??
        (value.valueCoding
          ? [value.valueCoding.system, value.valueCoding.code]
              .filter(Boolean)
              .join("|")
          : "missing"),
      n.valueInteger,
    ];
  });
}

test("reject invalid paths, controls, sort keys, dimensions and nested operations", () => {
  for (const paths of [
    [],
    ["Task?"],
    ["Composition?status=final"],
    ["Task/$or?branch=x"],
    ["Task?status=requested&_count=10"],
    ["Task?%5Fsort=modified"],
    ["Task?_include=Task:owner"],
    ["Task?status=requested#x"],
    Array(25).fill("Task?status=requested"),
  ]) {
    const q = new URLSearchParams();
    for (const p of paths) q.append("branch", p);
    expect(() => workbenchPlan(q, true)).toThrow();
  }
  for (const extra of [
    "_facet=summary",
    "_facet=owner,",
    "_sort=constructor",
    "_cursor=id",
    "status=completed",
  ])
    expect(() =>
      workbenchPlan(
        new URLSearchParams("branch=Task%3Fstatus%3Drequested&" + extra),
        true
      )
    ).toThrow();
});

describe.skipIf(!url)("Native Task workbench", () => {
  let db: SQL, engine: Engine;
  beforeAll(async () => {
    const dsn = new URL(url!),
      admin = new SQL(url!);
    const name = "workbench_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    dsn.pathname = "/" + name;
    db = new SQL(dsn.href);
    await initialize(db);
    await seed(db, [
      ...pack("public", tracker("one"), a, b, e, who("p"), {
        resourceType: "Basic",
        id: "bookmark",
        code: { text: "My open work" },
        extension: [{ url: EXT.query, valueString: expression }],
      }),
      ...pack("ops", tracker("two"), c, d),
      ...pack("hidden", who("hidden"), tracker("secret")),
    ]);
    engine = new Engine(db, base);
  });
  afterAll(async () => {
    await db?.close();
  });
  test("boolean filters preserve scope, facets, overlap and set negation", async () => {
    const search = (expr: string, who = access, extra = "") =>
      engine.search(
        who,
        "Task?" + new URLSearchParams({ _filter: expr, _sort: "_id" }) + extra
      );
    const expr = "owner re Practitioner/p or status eq REQUESTED";
    const all = await search(expr, access, "&_facet=status");
    const legacy = await engine.search(
      access,
      "Task/$or?branch=Task?owner=Practitioner/p&branch=Task?status=requested&_sort=_id&_facet=status"
    );
    expect(ids(all)).toEqual(["a", "b", "c", "d"]);
    expect(ids(all)).toEqual(ids(legacy));
    expect(buckets(all)).toEqual(buckets(legacy));
    expect(ids(await search(expr, publicOnly))).toEqual(["a", "b"]);
    expect(ids(await search(expr + " and owner pr false"))).toEqual(["c"]);
    expect(
      ids(
        await search(
          "owner re Practitioner/p or (status eq requested and owner pr false)"
        )
      )
    ).toEqual(["a", "b", "c"]);
    expect(
      ids(await search("not (owner re Practitioner/p)", publicOnly))
    ).toEqual(["e"]);
    expect(ids(await search("identifier eq a-10"))).toEqual(["a"]);
    expect(
      (
        await search(
          "not (business-status eq urn:other|OPEN)",
          access,
          "&_summary=count"
        )
      ).total
    ).toBe(0);
    for (const bad of [
      "bogus eq x",
      "status co x",
      "status eq x or",
      'status eq "\\u0000"',
      "status eq a|b|c",
      "owner.name eq test",
    ])
      await expect(search(bad)).rejects.toThrow();
  });
  test("a saved query replays under the current caller and a graphical facet narrows every branch", async () => {
    const saved = await engine.read(publicOnly, "Basic/bookmark");
    const text = saved.extension[0].valueString;
    const all = issueSearchPath(compileQuery(text, ctx));
    expect(ids(await engine.search(publicOnly, all))).toEqual(["b", "a"]);
    expect(ids(await engine.search(access, all))).toEqual(["b", "a", "c", "d"]);
    const filtered = issueSearchPath(
      compileQuery(changeFacet(text, "done = false"), ctx)
    );
    expect(ids(await engine.search(access, filtered))).toEqual(["a", "c", "d"]);
    expect(
      ids(await engine.search(access, issueSearchPath(compiled, 1, 2)))
    ).toEqual(["a", "c"]);
  });
  test("distinct ordered IDs match the proxy over an independently prefiltered fixture", async () => {
    const oracle = await orSearch(
      {
        get: async (path: string) => {
          const params = new URL(path, base + "/").searchParams;
          const rows = visible.filter((t) =>
            params.has("_id")
              ? params.get("_id")!.split(",").includes(t.id)
              : params.has("owner")
              ? t.owner?.reference === "Practitioner/p"
              : t.status !== "completed"
          );
          return {
            resourceType: "Bundle",
            total: rows.length,
            entry: rows.map((resource) => ({ resource })),
          };
        },
      },
      compiled.branches!,
      compiled.sort,
      50,
      0
    );
    const page = await engine.search(access, issueSearchPath(compiled));
    expect(page.total).toEqual(oracle.total!);
    expect(ids(page)).toEqual(ids(oracle.bundle));
  });
  test("exact full-set facets ignore overlap, repeated codings and inaccessible targets", async () => {
    const page = await engine.search(access, path);
    validateResource(page);
    expect(page.total).toBe(4);
    expect(ids(page)).toEqual(["b", "a"]);
    expect(buckets(page)).toEqual([
      ["business-status", "urn:other|open", 4],
      ["business-status", "urn:status|open", 4],
      ["owner", "Practitioner/p", 2],
      ["owner", "missing", 2],
      ["status", "completed", 1],
      ["status", "requested", 3],
      ["tracker", "Basic/one", 2],
      ["tracker", "Basic/two", 2],
    ]);
    const simple = await engine.search(
      access,
      "Task?status=requested&_summary=count&_facet=tracker"
    );
    expect(simple.entry).toHaveLength(0);
    expect(buckets(simple)).toEqual([
      ["tracker", "Basic/one", 1],
      ["tracker", "Basic/two", 2],
    ]);
    const delegated = await engine.search(
      { ...access, only: ["Task/c"] },
      path
    );
    expect(delegated.total).toBe(3);
    expect(buckets(delegated)).toContainEqual(["tracker", "missing", 1]);
  });
  test("hidden matches leave totals, facets, order, and page boundaries unchanged", async () => {
    const first = await engine.search(access, path);
    await seed(
      db,
      pack(
        "hidden",
        ...Array.from({ length: 100 }, (_, i) =>
          task("secret" + i, "A-1", "secret", "requested", "p")
        )
      )
    );
    const again = await engine.search(access, path);
    expect(again.total).toEqual(first.total);
    expect(again.meta).toEqual(first.meta);
    expect(again.entry).toEqual(first.entry);
    expect(JSON.stringify(again)).not.toContain("secret");
  });
  test("HTTP bookmarks bind scope and pin both old versions and facet counts", async () => {
    const request = new Request(base + "/" + path);
    const first: any = await (await engine.handle(request, access)).json();
    const next = new Request(first.link[1].url);
    expect(next.url).toContain("Task/$or?_cursor=");
    for (const changed of [
      publicOnly,
      { ...access, epoch: "2" },
      { ...access, actor: "other" },
    ])
      expect((await engine.handle(next, changed)).status).toBe(410);
    await transaction(
      db,
      { actor: "tester", scope: "ops" },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Task/c", ifMatch: 'W/"1"' },
            resource: { ...c, status: "completed" },
          },
        ],
      }
    );
    const last: any = await (await engine.handle(next, access)).json();
    expect(last.meta).toEqual(first.meta);
    expect(last.total).toBe(4);
    expect(ids(last)).toEqual(["c", "d"]);
    expect(last.entry[0].resource.meta.versionId).toBe("1");
    expect(last.link).toHaveLength(1);
    const refreshed = await engine.search(access, path);
    expect(refreshed.total).toBe(3);
    expect(buckets(refreshed)).toContainEqual(["tracker", "Basic/two", 1]);
  });
});
