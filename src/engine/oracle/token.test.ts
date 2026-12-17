import { SQL } from "bun";
import { expect, test } from "bun:test";
import { Engine, initialize, seed, type Access } from "../store";

// Keep this evaluator independent of the planner, term extractor and SQL
// projections. Generate the two FHIR representations from the same raw pairs.
type Pair = { system?: string; value?: string };
const members = { system: "urn:members" };
const other = { system: "urn:other", value: "42" };
const complete = { ...members, value: "42" };
const pairs: Record<string, Pair[]> = {
  A: [members],
  B: [members, other],
  C: [complete],
  D: [members],
  E: [],
  F: [other],
  G: [{ value: "42" }],
  H: [complete, complete],
  I: [other, members],
  J: [members, { value: "42" }],
};
const fields = ["identifier", "code", "business-status"] as const;
const base = "http://localhost/fhir";
const reader: Access = { actor: "reader", epoch: "1", scopes: ["public"] };
const delegated: Access = {
  ...reader,
  scopes: ["public", "ops"],
  only: ["Task/D"],
};

function fixture() {
  return Object.entries(pairs).flatMap(([id, values]) => {
    const scope = id === "D" || id === "I" ? "ops" : "public";
    const identifier = values.length ? values : undefined;
    const coding = values.map(({ system, value }) => ({ system, code: value }));
    const concept = values.length ? { coding } : undefined;
    return [
      { scope, resource: { resourceType: "Practitioner", id, identifier } },
      {
        scope,
        resource: {
          resourceType: "Task",
          id,
          status: "requested",
          intent: "order",
          code: concept,
          businessStatus: concept,
        },
      },
    ];
  });
}

function cases(field: string) {
  const inSystem = (p: Pair) => p.system === members.system;
  const hasValue = (p: Pair) => p.value === "42";
  const exact = (p: Pair) => inSystem(p) && hasValue(p);
  const eq = field + ' eq "urn:members|"';
  const rows: [string, string, (values: Pair[]) => boolean][] = [
    [field, "urn:members|", (v) => v.some(inSystem)],
    [field, "urn:members|42", (v) => v.some(exact)],
    [field, "42", (v) => v.some(hasValue)],
    [field, "|42", (v) => v.some((p) => p.system === undefined && hasValue(p))],
    [field + ":missing", "false", (v) => v.length > 0],
    [field + ":not", "urn:members|", (v) => !v.some(inSystem)],
    ["_filter", eq, (v) => v.some(inSystem)],
    ["_filter", "not (" + eq + ")", (v) => !v.some(inSystem)],
    [
      "_filter",
      field + ' ne "urn:members|"',
      (v) => v.some((p) => !inSystem(p)),
    ],
    [
      "_filter",
      eq + " and " + field + ' eq "42"',
      (v) => v.some(inSystem) && v.some(hasValue),
    ],
  ];
  return rows;
}

async function check(engine: Engine, grant: Access) {
  for (const field of fields) {
    const kind = field === "identifier" ? "Practitioner" : "Task";
    for (const [name, value, matches] of cases(field)) {
      const expected = Object.entries(pairs)
        .filter(
          ([id, v]) =>
            (id === "D" || id === "I"
              ? grant.only?.includes(kind + "/" + id)
              : true) && matches(v),
        )
        .map(([id]) => [id, "1"]);
      const label = [kind, name, value, grant.only?.join(",") || "public"].join(
        " ",
      );
      const params = new URLSearchParams({
        [name]: value,
        _sort: "_id",
        _count: "2",
        _total: "accurate",
        _summary: "false",
      });
      const seen: string[][] = [];
      let url: string | undefined = base + "/" + kind + "?" + params;
      for (let page = 0; url; page++) {
        expect(page, label).toBeLessThan(
          Math.max(1, Math.ceil(expected.length / 2)),
        );
        const response = await engine.handle(new Request(url), grant);
        const bundle: any = await response.json();
        expect(response.status, label).toBe(200);
        expect(bundle.total, label).toBe(expected.length);
        const hits = (bundle.entry ?? []).map(({ resource: r }: any) => [
          r.id,
          r.meta.versionId,
        ]);
        expect(hits, label).toEqual(
          expected.slice(seen.length, seen.length + 2),
        );
        seen.push(...hits);
        url = bundle.link.find((link: any) => link.relation === "next")?.url;
      }
      expect(seen, label).toEqual(expected);
      // Form POST with a bounded window also exercises the Task listing.
      params.delete("_summary");
      params.set("_count", "20");
      params.set("_maxresults", "20");
      const response = await engine.handle(
        new Request(base + "/" + kind + "/_search", {
          method: "POST",
          body: params,
        }),
        grant,
      );
      const result: any = await response.json();
      expect(response.status, label).toBe(200);
      expect(result.total, label).toBe(expected.length);
      expect(
        (result.entry ?? []).map(({ resource: r }: any) => [
          r.id,
          r.meta.versionId,
        ]),
        label,
      ).toEqual(expected);
      const count = await engine.search(
        grant,
        kind + "?" + new URLSearchParams({ [name]: value, _summary: "count" }),
      );
      expect(count.total, label).toBe(expected.length);
    }
  }
}

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)(
  "R4 token pairs agree with raw resources across visibility, paging and listing paths",
  async () => {
    const name = "token_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url!);
    await admin.unsafe("create database " + name);
    const target = new URL(url!);
    target.pathname = "/" + name;
    const db = new SQL(target.href);
    try {
      await initialize(db);
      await seed(db, fixture());
      const engine = new Engine(db, base);
      await check(engine, reader);
      await check(engine, delegated);
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name);
      await admin.close();
    }
  },
  20000,
);
