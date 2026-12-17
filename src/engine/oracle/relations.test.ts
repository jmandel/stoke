import { SQL } from "bun";
import { expect, test } from "bun:test";
import { Engine, initialize, seed, type Access } from "../store";

// A small Cartesian fixture gives every owner both same-comment and
// split-comment cases. Evaluate the source JSON without the engine's
// extractor, traversal helpers, query compiler or count definitions.
const base = "http://localhost/fhir";
const people = ["Patel", "Smith", "Smythe", "Smithson"].map((family, i) => ({
  resourceType: "Practitioner",
  id: "p" + i,
  name: [{ family }],
}));
const tasks = Array.from({ length: 24 }, (_, i) => ({
  resourceType: "Task",
  id: "t" + String(i).padStart(2, "0"),
  intent: "order",
  status: i % 3 === 0 ? "completed" : "requested",
  lastModified: "2026-01-0" + (1 + (i % 3)) + "T00:00:00Z",
  ...(i % 6 === 5 ? {} : { owner: { reference: "Practitioner/p" + (i % 6) } }),
  text: {
    status: "generated",
    div: '<div xmlns="http://www.w3.org/1999/xhtml">quorum for ' + i + "</div>",
  },
  note: [{ text: "quorum for " + i }],
}));
const comments = tasks.flatMap((t, i) =>
  [0, 1].map((j) => ({
    resourceType: "Communication",
    id: t.id + "-" + j,
    status: "completed",
    partOf: [{ reference: "Task/" + t.id }],
    sender: { reference: "Practitioner/p" + j },
    payload: [{ contentString: j === 0 && i % 4 < 2 ? "agenda" : "quorum" }],
  })),
);
const key = (r: { resourceType: string; id: string }) =>
  r.resourceType + "/" + r.id;
const fixture = [
  ...people.map((resource, i) => ({
    resource,
    scope: i === 3 ? "ops" : "public",
  })),
  ...tasks.map((resource, i) => ({
    resource,
    scope: i % 5 === 0 ? "ops" : "public",
  })),
  ...comments.map((resource, i) => ({
    resource,
    scope: i % 7 === 0 ? "ops" : "public",
  })),
];
const publicOnly: Access = { actor: "reader", scopes: ["public"], epoch: "1" };
const full = { ...publicOnly, scopes: ["public", "ops"] };
const selected = {
  ...full,
  only: ["Task/t00", "Task/t15", "Communication/t07-0"],
};
type Task = (typeof tasks)[number];
type Comment = (typeof comments)[number];
type Case = {
  params: Record<string, string>;
  matches: (
    owner: (typeof people)[number] | undefined,
    children: Comment[],
  ) => boolean;
};
const smith = (owner: (typeof people)[number] | undefined) =>
  !!owner?.name[0].family.startsWith("Smith");
const byPatel = (c: Comment) => c.sender.reference === "Practitioner/p0";
const quorum = (c: Comment) =>
  c.payload.some((p) => p.contentString === "quorum");
const correlated =
  "_has:Communication:part-of[sender re Practitioner/p0 and _content match quorum]";
const same = (children: Comment[]) =>
  children.some((c) => byPatel(c) && quorum(c));
const cases: Case[] = [
  { params: { "owner:Practitioner.family": "Smith" }, matches: smith },
  {
    params: { _filter: "not (owner:Practitioner.family sw Smith)" },
    matches: (o) => !smith(o),
  },
  {
    params: {
      "_has:Communication:part-of:sender": "Practitioner/p0",
      "_has:Communication:part-of:_content": "quorum",
    },
    matches: (_, cc) => cc.some(byPatel) && cc.some(quorum),
  },
  { params: { _filter: correlated }, matches: (_, cc) => same(cc) },
  {
    params: { _filter: "not (" + correlated + ")" },
    matches: (_, cc) => !same(cc),
  },
];
function expected(grant: Access, query: Case) {
  const visible = new Set(
    fixture
      .filter(
        ({ scope, resource }) =>
          scope === "public" ||
          (grant.scopes.includes(scope) &&
            (!grant.only || grant.only.includes(key(resource)))),
      )
      .map(({ resource }) => key(resource)),
  );
  const owner = (t: Task) =>
    people.find((p) => visible.has(key(p)) && key(p) === t.owner?.reference);
  const children = (t: Task) =>
    comments.filter(
      (c) => visible.has(key(c)) && c.partOf[0].reference === key(t),
    );
  const matches = tasks
    .filter((t) => visible.has(key(t)) && query.matches(owner(t), children(t)))
    .sort(
      (a, b) =>
        Date.parse(b.lastModified) - Date.parse(a.lastModified) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  const counts = new Map<string, number>();
  for (const t of matches) {
    const p = owner(t);
    for (const value of [
      "owner=" + (p ? key(p) : "missing"),
      "status=" + t.status,
    ])
      counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return {
    matches,
    owner,
    children,
    buckets: [...counts].map(([k, n]) => k + ":" + n).sort(),
  };
}
const size = 4;
function verify(
  bundle: any,
  expectedRows: ReturnType<typeof expected>,
  start: number,
  label: string,
  bounded: boolean,
) {
  const { matches, owner, children, buckets } = expectedRows;
  const page = matches.slice(start, start + size);
  const wanted = new Set<string>();
  for (const t of page) {
    const p = owner(t);
    if (p) wanted.add(key(p));
    for (const c of children(t)) wanted.add(key(c));
  }
  const rows = bundle.entry ?? [];
  const ids = (mode: string) =>
    rows
      .filter((e: any) => e.search.mode === mode)
      .map((e: any) => key(e.resource) + "@" + e.resource.meta.versionId);
  expect(bundle.total, label).toBe(matches.length);
  expect(ids("match"), label).toEqual(page.map((t) => key(t) + "@1"));
  expect(ids("include").sort(), label).toEqual(
    [...wanted].map((k) => k + "@1").sort(),
  );
  const counts = (bundle.meta?.extension ?? [])
    .map((b: any) => {
      const [field, value, count] = b.extension;
      return (
        field.valueCode +
        "=" +
        (value.valueReference?.reference ??
          value.valueCoding?.code ??
          "missing") +
        ":" +
        count.valueInteger
      );
    })
    .sort();
  expect(counts, label).toEqual(buckets);
  const next = bundle.link.find((l: any) => l.relation === "next")?.url;
  expect(!!next, label).toBe(!bounded && start + size < matches.length);
  return next;
}
async function checkExcerpts(engine: Engine, grant: Access) {
  const path =
    "Task?_text=quorum&_sort=-modified,_id&_count=30&_maxresults=30&_total=none&_elements=id&_stoke-excerpt=true";
  const visible = expected(grant, { params: {}, matches: () => true });
  const response = await engine.handle(new Request(base + "/" + path), grant);
  expect(response.status).toBe(200);
  const data: any = await response.json();
  expect(data.total).toBeUndefined();
  expect(
    data.entry.map((e: any) => {
      expect(e.resource.note).toBeUndefined();
      expect(e.resource.text).toBeUndefined();
      return [
        e.resource.id,
        e.search.extension.find((x: any) => x.url.endsWith("/search-excerpt"))
          ?.valueString,
      ];
    }),
  ).toEqual(visible.matches.map((t) => [t.id, t.note[0].text]));
}
function batch(paths: string[]) {
  return new Request(base, {
    method: "POST",
    headers: { "content-type": "application/fhir+json" },
    body: JSON.stringify({
      resourceType: "Bundle",
      type: "batch",
      entry: paths.map((url) => ({ request: { method: "GET", url } })),
    }),
  });
}
const dsn = process.env.ENGINE_TEST_DB;
test.skipIf(!dsn)(
  "generated owner and comment searches agree with the visible graph on every page",
  async () => {
    const name = "relations_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(dsn!);
    const url = new URL(dsn!);
    url.pathname = "/" + name;
    await admin.unsafe("create database " + name);
    const db = new SQL(url.href);
    try {
      await initialize(db);
      await seed(db, fixture);
      const engine = new Engine(db, base);
      for (const grant of [publicOnly, selected, full]) {
        await checkExcerpts(engine, grant);
        const paths = cases.map(
          (q) =>
            "Task?" +
            new URLSearchParams({
              ...q.params,
              _sort: "-modified,_id",
              _count: String(size),
              _facet: "owner,status",
              _include: "Task:owner",
              _total: "accurate",
            }),
        );
        const response = await engine.handle(batch(paths), grant);
        expect(response.status).toBe(200);
        const bundled: any = await response.json();
        expect(bundled.entry).toHaveLength(paths.length);
        for (const [i, direct] of paths.entries()) {
          const rows = expected(grant, cases[i]);
          const label = JSON.stringify([grant, cases[i].params]);
          const path = direct + "&_revinclude=Communication:part-of";
          expect(bundled.entry[i].response.status, label).toBe("200 OK");
          verify(
            bundled.entry[i].resource,
            { ...rows, children: () => [] },
            0,
            label + " batch",
            false,
          );
          let href: string | undefined = base + "/" + path + "&_summary=false";
          for (let start = 0; href; start += size) {
            const get = await engine.handle(new Request(href), grant);
            expect(get.status, label).toBe(200);
            href = verify(
              await get.json(),
              rows,
              start,
              label + " general " + start,
              false,
            );
            const form = new URLSearchParams(path.slice(5));
            form.set("_offset", String(start));
            form.set("_maxresults", String(size));
            const post = await engine.handle(
              new Request(base + "/Task/_search", {
                method: "POST",
                body: form,
              }),
              grant,
            );
            expect(post.status, label).toBe(200);
            verify(
              await post.json(),
              rows,
              start,
              label + " window " + start,
              true,
            );
            if (href && start === 0) {
              const stale = await engine.handle(new Request(href), {
                ...publicOnly,
                epoch: "2",
              });
              expect(stale.status).toBe(410);
            }
          }
        }
      }
      // Introduce a new matching parent, a previously unresolved owner and
      // a same-comment match in a scope that none of the readers can see.
      const path =
        "Task?_sort=-modified,_id&_count=4&_facet=status,owner&_include=Task:owner&_revinclude=Communication:part-of";
      const requests = cases.map(
        (c) => base + "/" + path + "&" + new URLSearchParams(c.params),
      );
      const snapshot = async (grant: Access) =>
        Promise.all(
          requests.map(async (href) => {
            const result = await engine.handle(new Request(href), grant);
            expect(result.status).toBe(200);
            const body: any = await result.json();
            // Cursor bytes are randomized per request. Keep link relations.
            return { ...body, link: body.link.map((l: any) => l.relation) };
          }),
        );
      const grants = [publicOnly, selected, full];
      const before = await Promise.all(grants.map(snapshot));
      await seed(
        db,
        [
          { ...people[1], id: "p4" },
          {
            ...tasks[2],
            id: "before",
            owner: { reference: "Practitioner/p4" },
          },
          {
            ...comments[0],
            id: "extra",
            partOf: [{ reference: "Task/t01" }],
            payload: [{ contentString: "quorum" }],
          },
        ].map((resource) => ({ scope: "other", resource })),
      );
      for (const [i, grant] of grants.entries()) {
        expect(await snapshot(grant)).toEqual(before[i]);
        await checkExcerpts(engine, grant);
      }
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name);
      await admin.close();
    }
  },
  30000,
);
