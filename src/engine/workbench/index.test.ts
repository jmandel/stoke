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

test("group totals require whole scopes and predicates represented by the projection", () => {
  const compile = (filter: string, scopes = true) =>
    workbenchPlan(new URLSearchParams("_summary=count&" + filter), false, scopes).query;
  expect(compile("status=requested&tracker:not=Basic/ops").counts).toBeDefined();
  expect(compile("status=requested", false).counts).toBeUndefined();
  const grouped = "_filter=(status eq requested or business-status ne urn:s|waiting) and not (tracker re Basic/ops)";
  expect(compile(grouped + "&_filter=status pr true").counts).toBeDefined();
  expect(compile(grouped, false).counts).toBeUndefined();
  for (const predicate of [
    "_filter=status eq requested or owner pr true", "_filter=summary co minutes",
    "_filter=tracker pr true", "_filter=business-status pr true",
    "tracker:missing=true", "business-status:missing=true",
    "_filter=_has:Communication:part-of[_content match quorum]",
    "_filter=tracker re Basic/a/_history/1", "_filter=status eq |completed",
    "_filter=business-status ne open and status pr true&_filter=summary pr false",
    "_filter=code eq missing", "_filter=_text match minutes", "_filter=not (owner:Practitioner.family eq Smith)",
    "summary:contains=x,y", "summary:contains=minutes", "summary:missing=true",
    "owner=Practitioner/a", "field=urn:example|one",
    "_has:Communication:part-of:_content=quorum",
  ]) expect(compile("status=requested&" + predicate).counts, predicate).toBeUndefined();
});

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
  test("child membership probes cover oversized, repeated, absent and inaccessible terms", async () => {
    const long = "é".repeat(1000);
    const parent = (id: string) => task(id, id, "one", "requested");
    const child = (id: string, ...labels: [string, string][]) => ({
      ...parent(id + "-child"),
      partOf: [{ reference: "Task/" + id }],
      extension: [...parent(id).extension, ...labels.map(([system, code]) => ({ url: EXT.label, valueCoding: { system, code } }))],
    });
    await seed(db, [
      ...pack("term-probe", parent("both"), parent("missing"), parent("other"), parent("restricted"),
        child("both", ["urn:s", "Mixed"], ["urn:s", long]), child("missing"), child("other", ["urn:q", "Mixed"])),
      ...pack("term-private", child("restricted", ["urn:s", "Mixed"])),
    ]);
    const grant = { ...access, scopes: ["term-probe"] };
    const search = async (params: Record<string, string>, who = grant) =>
      ids(await engine.search(who, "Task?" + new URLSearchParams({ ...params, _sort: "_id" })));
    const has = (predicate: string) => ({ _filter: "_has:Task:part-of[" + predicate + "]" });
    const mixed = has("label exact urn:s|Mixed");
    expect(await search(mixed)).toEqual(["both"]);
    expect(await search(mixed, { ...grant, scopes: [...grant.scopes, "term-private"] })).toEqual(["both", "restricted"]);
    expect(await search(has("label exact urn:s|mixed"))).toEqual([]);
    expect(await search(has("label eq urn:s|mixed"))).toEqual(["both"]);
    expect(await search(has("label exact urn:s|" + long))).toEqual(["both"]);
    expect(await search({ "_has:Task:part-of:label": "urn:s|" + long })).toEqual(["both"]);
    expect(await search(has("label ne urn:s|Mixed"))).toEqual(["both", "other"]);
    expect(await search(has("not (label exact urn:s|Mixed)"))).toEqual(["missing", "other"]);
    expect(await search(has("label pr false"))).toEqual(["missing"]);
    const absent = "not (field exact https://stoke.exe.xyz/fhir/field/workgroup|Example)";
    const count = await engine.search(grant, "Task?" + new URLSearchParams({ _filter: absent, _summary: "count" }));
    expect(count.total).toBe(7);
    expect((await search({ _filter: absent })).length).toBe(count.total);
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
      "owner._id eq test", // Ambiguous target.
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
  test("listing counts agree with general facets for repeated codings and private Tasks", async () => {
    for (const reader of [access, publicOnly]) {
      for (const filter of ["", "tracker=Basic/one&", "tracker=Basic/absent&", "status:not=completed&"]) {
        for (const field of ["status", "business-status"]) {
          const path = "Task?" + filter + "_summary=count&_facet=" + field;
          const actual = await engine.search(reader, path);
          // A snapshot with a page always uses the ordinary term aggregation.
          const general = await engine.search(reader, path.replace("_summary=count", "_summary=false"));
          expect(actual.total).toBe(general.total);
          const rows = (bundle: any) => bundle.meta ? buckets(bundle).filter(([code]: string[]) => code === field) : [];
          expect(rows(actual)).toEqual(rows(general));
        }
      }
    }
  });
  test("mixed facets count long and repeated values exactly and respect target visibility", async () => {
    const long = "long-" + "é".repeat(1600);
    const tagged = (id: string, owner: string, labels: string[]) => {
      const item = task(id, id, "one", "requested", owner);
      return { ...item, extension: [...item.extension, ...labels.map(valueCode => ({url: EXT.label, valueCode}))] };
    };
    await seed(db, pack("facet-test",
      tagged("long1", "p", [long, long, "short"]),
      tagged("long2", "hidden", [long]),
      tagged("long3", "hidden", [])
    ));
    const reader = {...access, scopes:["facet-test", "public"]};
    const query = "Task?_id=long1,long2,long3&_facet=status,owner,label,business-status,priority";
    const result = await engine.search(reader, query + "&_summary=count");
    const page = await engine.search(reader, query + "&_count=1");
    expect(result.total).toBe(3);
    expect(result.meta).toEqual(page.meta);
    const values = buckets(result);
    expect(values).toContainEqual(["owner", "Practitioner/p", 1]);
    expect(values).toContainEqual(["owner", "missing", 2]);
    expect(values).toContainEqual(["priority", "missing", 3]);
    expect(values).toContainEqual(["label", long, 2]);
    expect(values).toContainEqual(["label", "short", 1]);
    expect(values).toContainEqual(["label", "missing", 1]);
    expect(values).toContainEqual(["business-status", "urn:status|open", 3]);
    const delegated = {...reader, only:["Task/long3"]};
    const limited = await engine.search(delegated, query + "&_summary=count");
    expect(limited.total).toBe(1);
    expect(buckets(limited)).toContainEqual(["label", "missing", 1]);
    expect(JSON.stringify(limited)).not.toContain(long);
    const absent = await engine.search(publicOnly, query + "&_summary=count");
    expect(absent.total).toBe(0);
    expect(absent.meta).toBeUndefined();
  });
  test("multi-tracker filters match ordinary term queries without duplicating Tasks", async () => {
    for (const reader of [access, publicOnly]) {
      const path = "Task?tracker=Basic/one,Basic/two,Basic/one&status:not=completed,cancelled&_sort=-modified,_id";
      const ordinary = await engine.search(reader, path + "&_summary=false&_facet=business-status");
      const page = await engine.search(reader, path + "&_count=50&_maxresults=50&_total=accurate");
      const count = await engine.search(reader, path + "&_summary=count&_facet=business-status");
      expect(ordinary.total).toBeGreaterThan(0);
      expect(ids(page)).toEqual(ids(ordinary));
      expect(page.total).toBe(ordinary.total);
      expect(count.meta).toEqual(ordinary.meta);
    }
  });
  test("listing complements and presence match the complete authorized term set", async () => {
    for (const grant of [access, publicOnly]) {
      for (const filter of [
        "tracker:not=Basic/one", "tracker:not=Basic/one,Basic/two",
        "tracker:not=Basic/two&status:not=completed,cancelled",
        "field:not=https://stoke.exe.xyz/fhir/field/workgroup|A",
        ...["tracker", "status", "business-status", "modified", "summary", "identifier", "code", "due"]
          .flatMap(code => ["true", "false"].map(value => code + ":missing=" + value)),
      ]) {
        const path = "Task?" + filter + "&_sort=-modified,_id";
        const general = await engine.search(grant, path + "&_summary=false");
        const window = await engine.search(grant, path + "&_count=50&_maxresults=50&_total=accurate");
        expect(ids(window), filter).toEqual(ids(general));
        expect(window.total, filter).toEqual(general.total);
      }
    }
  });
  test("overlapping branches count each visible Task once in the listing", async () => {
    for (const reader of [access, publicOnly]) {
      for (const field of ["status", "business-status"]) {
        const path = "Task/$or?branch=Task?tracker=Basic/one&branch=Task?status=requested&_facet=" + field;
        const page = await engine.search(reader, path);
        const count = await engine.search(reader, path + "&_summary=count");
        expect(count.total).toBe(page.total);
        expect(count.meta).toEqual(page.meta);
      }
    }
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
  test("bounded pages return full-set facets even on an empty window", async () => {
    for (const grant of [publicOnly, access, { ...access, only: ["Task/d"] }]) {
      const url = "Task?_facet=owner,status&_sort=-modified,_id&status=requested";
      const all = await engine.search(grant, url + "&_summary=count");
      expect(all.total).toBe(grant === access ? 3 : grant === publicOnly ? 1 : 2);
      for (const total of ["none", "accurate"]) {
        for (const offset of [0, 10]) {
          const q = url + "&_maxresults=1&_count=1&_offset=" + offset + "&_total=" + total;
          const response = await engine.handle(new Request(base + "/" + q), grant);
          expect(response.status).toBe(200);
          const page: any = await response.json();
          expect(page.entry ?? []).toHaveLength(offset ? 0 : 1);
          expect(page.meta).toEqual(all.meta);
          expect(page.total).toBe(total === "accurate" ? all.total : undefined);
          expect(page.link).toHaveLength(1);
        }
      }
    }
  });
  test("HTTP bookmarks bind scope and pin both old versions and facet counts", async () => {
    const keyset = "Task?_sort=_id&_facet=status&_count=2";
    const ordered = await engine.search(access, keyset);
    expect(ordered.total).toBe(5);
    expect(ids(ordered)).toEqual(["a", "b"]);
    expect(buckets(ordered)).toContainEqual(["status", "requested", 3]);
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
    const second = await engine.search(access, ordered.link[1].url);
    expect(second.meta).toEqual(ordered.meta);
    expect(ids(second)).toEqual(["c", "d"]);
    expect(second.entry[0].resource.status).toBe("requested");
    expect(buckets(await engine.search(access, keyset))).toContainEqual(["status", "requested", 2]);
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
  test("reference facets normalize local base URLs and versioned /_history suffixes", async () => {
    const absRefTask = {
      resourceType: "Task",
      id: "facet-abs",
      status: "requested",
      intent: "order",
      owner: { reference: base + "/Practitioner/p" },
      extension: [{ url: EXT.issueTracker, valueReference: { reference: base + "/Basic/one/_history/1" } }],
    };
    const verRefTask = {
      resourceType: "Task",
      id: "facet-ver",
      status: "requested",
      intent: "order",
      owner: { reference: "Practitioner/p/_history/1" },
      extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/one/_history/1" } }],
    };
    const hiddenAbsTask = {
      resourceType: "Task",
      id: "facet-hidden-abs",
      status: "requested",
      intent: "order",
      owner: { reference: base + "/Practitioner/hidden" },
      extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/secret/_history/1" } }],
    };
    await seed(db, pack("public", absRefTask, verRefTask, hiddenAbsTask));
    const res = await engine.search(
      publicOnly,
      "Task?_id=facet-abs,facet-ver,facet-hidden-abs&_facet=owner,tracker&_summary=count"
    );
    expect(res.total).toBe(3);
    const vals = buckets(res);
    expect(vals).toContainEqual(["owner", "Practitioner/p", 2]);
    expect(vals).toContainEqual(["owner", "missing", 1]);
    expect(vals).toContainEqual(["tracker", "Basic/one", 2]);
    expect(vals).toContainEqual(["tracker", "missing", 1]);
  });
});
