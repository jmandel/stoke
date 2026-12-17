import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { gzipSync } from "node:zlib";
import { Planner, simulate, planIssue, factsOf, IMPORTER } from "../src/workflow/replay";
import { jiraTemplates } from "../src/workflow/jira-projects";
import { reconstruct } from "./recover-jira-parents";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

function fixture() {
  const db = new Database(":memory:");
  const actor = { name: "Avery Example", id: "cf-example" };
  const people = [IMPORTER, actor];
  const day = "2026-11-30",
    date = "2026-11-29T07:30:00.000Z";
  const doc = {
    project: "BALDEF",
    key: "BALDEF-7",
    url: "https://jira.hl7.org/browse/BALDEF-7",
    summary: "Example specification",
    issue_type: "Ballot Definition",
    status: "Draft",
    created_at: date,
    updated_at: date,
    creator: { name: actor.name, username: "example" },
    unmapped_custom_fields: { customfield_11704: "Cycle" },
  };
  const product = "Example product";
  db.exec(
    "create table issues(key text primary key,data text); create table restricted(key text); create table raw(id integer primary key,kind text,body blob)"
  );
  db.run("insert into issues values(?,?)", [doc.key, JSON.stringify(doc)]);
  const raw = (updated: string, restricted = false) =>
    db.run("insert into raw(kind,body) values('search',?)", [
      gzipSync(
        JSON.stringify({
          issues: [
            {
              key: doc.key,
              fields: {
                updated,
                security: restricted ? "internal" : null,
                customfield_11704: { child: { value: product } },
              },
            },
          ],
        })
      ),
    ]);
  raw(date);
  const planner = new Planner(jiraTemplates.BALDEF, "tracker-baldef", "BALDEF");
  const facts = factsOf(
    { ...doc, unmapped_custom_fields: { ...doc.unmapped_custom_fields, "customfield_11704-child": product } },
    { id: (u) => (u ? actor.id : undefined), handle: (s) => s, fallback: "jira-unknown" },
    (s) => s ?? ""
  );
  const sim = simulate(
    planner,
    planIssue(planner, facts),
    { spaceId: "jira-other", trackerId: planner.tracker.id, names: () => actor.name, issueIdOf: () => undefined },
    day
  );
  const meta = { versionId: "1", lastUpdated: day + "T00:00:00.000Z" };
  const children = JSON.parse(
    JSON.stringify(
      sim.resources.map((r, n) => ({
        ...r,
        id: r.id || "prov-" + n,
        meta: { ...r.meta, ...meta },
        target: r.target?.map((t: any) => ({ reference: t.reference + "/_history/1" })),
      }))
    )
  );
  const owners = ["Task/jira-baldef-7"];
  const heads = ["Basic/tracker-baldef", "Group/jira-other"].map((key) => ({ scope: "public", key }));
  return {
    db,
    raw,
    people,
    owners,
    children,
    heads,
    read: () => reconstruct(db, people, owners, children, heads),
    expected: JSON.parse(JSON.stringify({ ...sim.task, meta })),
  };
}

test("recover the bulk Task from an exact Jira revision and retained records", () => {
  const x = fixture();
  try {
    expect(x.read()).toEqual([x.expected]);
    expect(x.expected.status).toBe("draft");
    expect(x.expected.text.div).toContain("Example specification");
    x.db.run("delete from raw");
    x.raw("2026-01-01T00:00:00.000Z");
    expect(() => x.read()).toThrow();
  } finally {
    x.db.close();
  }
});

test("restriction, target or attribution drift and inconsistent transaction evidence block recovery", () => {
  const cases: Array<(x: ReturnType<typeof fixture>) => unknown> = [
    (x) => x.db.run("insert into restricted values('BALDEF-7')"),
    (x) => x.raw("earlier", true),
    (x) => x.db.run("update issues set data=json_set(data,'$.security_level','private')"),
    (x) => x.heads.push({ scope: "public", key: x.owners[0] }),
    (x) => (x.heads[0].scope = "private"),
    (x) => x.people.push({ name: "Avery Example", id: "other" }),
    (x) => (x.children[0].author.reference = "Practitioner/other"),
    (x) =>
      (x.children[1].target[1].reference = x.children[1].target[1].reference.replace(
        "/_history/1",
        "/_history/2"
      )),
    (x) => (x.children[2].meta.lastUpdated = "2026-12-01T00:00:00.000Z"),
    (x) => x.children.pop(),
    (x) => (x.children[0].item[0].text = "Different form"),
  ];
  for (const mutate of cases) {
    const x = fixture();
    try {
      mutate(x);
      expect(() => x.read()).toThrow();
    } finally {
      x.db.close();
    }
  }
});
