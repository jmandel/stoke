import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { preview } from "../../scripts/community-organizations";
import { inventory, prepareUnits, reviewHash, type IssueRoute } from "./communityOrganizations";
import { NS } from "../model";
import { useContentFixture } from "../../scripts/fixtures/content";

useContentFixture();

const directory = [{ path: "/pc", name: "Patient Care" }];
const spaces = [
  { key: "PC", name: "Patient Care" },
  { key: "TEST", name: "Project" },
];
const source = inventory(directory, spaces);
const unit = {
  id: "u1",
  name: "Patient Care",
  kind: "workgroup",
  path: "/pc",
  home: "PC",
  routes: [{ tracker: "FHIR", code: "pc" }],
};
const review = {
  version: source.version,
  reviewer: "synthetic",
  reason: "Fixture only",
  units: [unit],
};
const issue = { key: "FHIR-1", project: "FHIR", work_group: ["pc"] };

test("suggestions have no authority and single assignments require eligible tracker and evidence", () => {
  expect(source.codes.find((c) => c.code === "pc")).toMatchObject({ paths: ["/pc"], home: "PC" });
  const draft = prepareUnits(source);
  expect(draft.organizations).toHaveLength(0);
  expect(draft.issue(issue, "1").status).toBe("review");
  const plan = prepareUnits(source, review);
  expect(plan.homes).toEqual([
    {
      subject: "Group/cf-pc",
      home: { url: NS + "/StructureDefinition/home-unit", valueReference: { reference: "Organization/u1" } },
    },
  ]);
  expect(plan.issue(issue, "1")).toMatchObject({
    status: "assigned",
    subject: "Task/jira-fhir-1",
    tracker: { valueReference: { reference: "Basic/tracker-fhir" } },
    responsibility: {
      url: NS + "/StructureDefinition/responsible-unit",
      valueReference: { reference: "Organization/u1" },
    },
  });
  expect(plan.issue({ ...issue, project: "CDA", key: "CDA-1" }, "1").status).toBe("ineligible");
  expect(plan.issue(issue).status).toBe("identity-review");
  for (const [value, status] of [
    [null, "unassigned"],
    ["director", "title"],
    [["pc", "pc"], "multiple"],
    ["Patient Care", "unknown"],
    ["__proto__", "unknown"],
  ] as const) {
    const row = plan.issue({ ...issue, work_group: value }, "1");
    expect(row.status).toBe(status);
    expect(row.responsibility).toBeUndefined();
  }
});

test("committee assignment needs no home and project space stays independent", () => {
  const plan = prepareUnits(source, {
    ...review,
    units: [
      unit,
      {
        id: "u2",
        kind: "committee",
        name: "Committee",
        parent: "u1",
        routes: [{ tracker: "FHIR", code: "fmg" }],
      },
    ],
  });
  expect(plan.homes).toHaveLength(1);
  expect(plan.organizations[1].partOf?.reference).toBe("Organization/u1");
  expect(plan.issue({ ...issue, work_group: "fmg" }, "1").responsibility?.valueReference.reference).toBe(
    "Organization/u2"
  );
});

test("reject stale reviews, duplicate routes and homes, cycles, title routes and missing required homes", () => {
  expect(() => prepareUnits(inventory(directory, [spaces[0]]), review)).toThrow("stale");
  expect(() => inventory(directory, [...spaces, { key: "pc", name: "Other" }])).toThrow("ambiguous");
  const other = { ...unit, id: "u2", path: undefined, home: "TEST" };
  for (const units of [
    [unit, other],
    [unit, { ...other, path: unit.path, routes: [] }],
    [unit, { ...other, id: unit.id, routes: [] }],
    [unit, { ...other, home: "UNKNOWN", routes: [] }],
    [
      { ...unit, parent: "u2" },
      { ...other, parent: "u1", routes: [] },
    ],
    [unit, { ...other, home: "PC", routes: [] }],
    [{ ...unit, parent: "u1" }],
    [{ ...unit, parent: "missing" }],
    [{ ...unit, routes: [{ code: "director", tracker: "FHIR" }] }],
    [{ ...unit, kind: "accelerator", home: undefined }],
    [{ ...unit, home: undefined }],
  ])
    expect(() => prepareUnits(source, { ...review, units })).toThrow();
});

test("private rehearsal filters restriction vetoes, holds ambiguous IDs and replays byte-for-byte", () => {
  const root = mkdtempSync(join(tmpdir(), "organization-test-"));
  const path = join(root, "example.db");
  try {
    const db = new Database(path);
    db.exec(`create table directory_units(path text, name text);
      insert into directory_units values('/pc','Patient Care');
      create table spaces(space_key text,name text,space_type text,space_status text,default_included integer,excluded_reason text,page_count integer);
      insert into spaces values ('PC','Patient Care','global','current',1,null,1),('TEST','Project','global','current',1,null,1);
      create table restricted(key text);
      insert into restricted values('FHIR-2');
      create table issues(key text primary key,data text);
      create table raw(id integer primary key,kind text,body blob);`);
    const raw = [];
    for (let n = 1; n <= 7; n++) {
      const key = "FHIR-" + n;
      db.query("insert into issues values (?,?)").run(
        key,
        JSON.stringify({
          ...issue,
          key,
          updated_at: "v1",
          summary: "PRIVATE",
          security_level: n === 3 ? "private" : undefined,
        })
      );
      raw.push({
        key,
        id: String(n === 7 ? 6 : n),
        fields: {
          updated: n === 5 ? "v0" : "v1",
          security: n === 4 ? { id: "x" } : undefined,
        },
      });
    }
    db.query("insert into raw values(1,'search',?)").run(gzipSync(JSON.stringify({ issues: raw })));
    db.close();
    const policy = join(root, "review.json");
    writeFileSync(policy, JSON.stringify(review));
    const before = readFileSync(path);
    const results = preview(root, path, "first", policy);
    expect(results.statuses).toEqual({ assigned: 1, "identity-review": 3 });
    expect(results.excludedKeys).toBe(3);
    expect(preview(root, path, "repeat", policy)).toEqual(results);
    const read = (run: string) => readFileSync(join(root, run, "issues.ndjson"), "utf8");
    expect(read("first")).toBe(read("repeat"));
    expect(read("first")).not.toContain("PRIVATE");
    expect(statSync(join(root, "first", "issues.ndjson")).mode & 0o077).toBe(0);
    expect(() => preview(root, path, "first")).toThrow();
    expect(() => preview(root, path, "../unsafe")).toThrow();
    writeFileSync(policy, JSON.stringify({ ...review, version: "stale" }));
    expect(() => preview(root, path, "bad", policy)).toThrow("stale");
    expect(existsSync(join(root, "bad"))).toBeFalse();
    expect(readFileSync(path)).toEqual(before);
    const changed = new Database(path);
    changed.exec("delete from raw");
    changed.close();
    expect(() => preview(root, path, "missing")).toThrow("Missing raw search evidence");
    expect(existsSync(join(root, "missing"))).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a renamed unit can use independent mission evidence without relabeling or rerouting other codes", () => {
  const src = inventory(
    [{ path: "/soa", name: "Orchestration Services and Architecture" }],
    [{ key: "SOA", name: "Orchestration, Services, and Architecture" }]
  );
  expect(src.codes.find((c) => c.code === "soa")!.home).toBeUndefined();
  const plan = prepareUnits(src, {
    ...review,
    version: src.version,
    units: [
      {
        ...unit,
        name: src.units[0].name,
        path: "/soa",
        home: "SOA",
        routes: [{ tracker: "FHIR", code: "soa" }],
      },
    ],
  });
  const old = { ...issue, work_group: ["soa"] };
  expect(plan.issue(old, "1")).toMatchObject({
    values: ["soa"],
    status: "assigned",
    responsibility: { valueReference: { reference: "Organization/u1" } },
  });
  expect(plan.issue({ ...old, key: "CDA-1", project: "CDA" }, "2").status).toBe("ineligible");
  expect(plan.issue({ ...old, work_group: ["mnm"] }, "3").responsibility).toBeUndefined();
});

test("pin evidence to the current home and supporting page revisions even if space names stay unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "organization-proof-"));
  const path = join(root, "example.db");
  const policy = join(root, "review.json");
  const db = new Database(path);
  try {
    db.exec(`create table directory_units(path text, name text);
      insert into directory_units values('/pc','Patient Care');
      create table spaces(space_key text,name text,space_type text,space_status text,default_included integer,excluded_reason text,page_count integer,homepage_id integer);
      insert into spaces values ('PC','Patient Care','global','current',1,null,1,10),('TEST','Project','global','current',1,null,1,20);
      create table pages(id integer primary key,space_key text,version_number integer,content_hash text,is_deleted integer);
      create table restricted(key text);
      create table issues(key text primary key,data text);
      create table raw(id integer primary key,kind text,body blob);`);
    const hash = "a".repeat(64);
    const home = { space: "PC", page: "10", version: 1, hash, isHome: true };
    const charter = { ...home, space: "TEST", page: "21", isHome: false };
    db.query("insert into pages values (10,'PC',1,?,0),(21,'TEST',1,?,0)").run(hash, hash);
    db.query("insert into issues values (?,?)").run(
      issue.key,
      JSON.stringify({ ...issue, updated_at: "v1" })
    );
    db.query("insert into raw values(1,'search',?)").run(
      gzipSync(
        JSON.stringify({
          issues: [{ key: issue.key, id: "1", fields: { updated: "v1" } }],
        })
      )
    );
    const run = (sources: unknown, name = "bad") => {
      writeFileSync(policy, JSON.stringify({ ...review, sources }));
      return preview(root, path, name, policy);
    };
    expect(run([home, charter], "first").statuses).toEqual({ assigned: 1 });
    for (const invalid of [
      [],
      [charter],
      [home, home],
      [home, { ...charter, version: 2 }],
      [home, { ...charter, hash: "b".repeat(64) }],
      [home, { ...charter, space: "PC" }],
      [{ ...home, isHome: false }],
    ]) {
      expect(() => run(invalid)).toThrow("evidence");
      expect(existsSync(join(root, "bad"))).toBeFalse();
    }
    db.exec("update spaces set homepage_id=11 where space_key='PC'");
    expect(() => run([home, charter])).toThrow("evidence");
    db.exec(
      "update spaces set homepage_id=10 where space_key='PC'; update pages set is_deleted=1 where id=21"
    );
    expect(() => run([home, charter])).toThrow("evidence");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reviewed final status must survive the restricted, version-matched raw and flattened source scan", () => {
  const root = mkdtempSync(join(tmpdir(), "final-status-"));
  const path = join(root, "example.db");
  const db = new Database(path);
  try {
    db.exec(`create table directory_units(path text, name text);
      insert into directory_units values('/pc','Patient Care');
      create table spaces(space_key text,name text,space_type text,space_status text,default_included integer,excluded_reason text,page_count integer);
      insert into spaces values ('PC','Patient Care','global','current',1,null,1),('TEST','Project','global','current',1,null,1);
      create table restricted(key text);
      create table issues(key text primary key,data text);
      create table raw(id integer primary key,kind text,body blob);`);
    const updated = "2024-06-01T12:00:00.000Z";
    const key = "FHIR-1", code = "director";
    const history = { id: "11", created: updated, items: [{ field: "Status", toString: "Published" }] };
    const doc = { ...issue, updated_at: updated, status: "Published", status_category: "done",
      work_group: [code], resolution: "Considered for Future Use", changelog: { histories: [history] } };
    const raw = { key, id: "100", fields: { project: { key: "FHIR" }, updated, customfield_11400: [code],
      status: { name: doc.status, statusCategory: { key: "done" } }, resolution: { name: doc.resolution },
      comment: { startAt: 0, total: 0, comments: [] } },
      changelog: { ...doc.changelog, startAt: 0, total: 1 } };
    const sha = (r: unknown) => createHash("sha256").update(JSON.stringify(r)).digest("hex");
    const finalStatus = { state: "published", resolution: "considered-for-future-use", version: 1,
      reviewer: "R", reason: "reviewed", docSHA256: sha(doc), rawSHA256: sha(raw) };
    let n = 0;
    function run(changed = {}, extra: unknown[] = []) {
      db.query("insert or replace into issues values(?,?)").run(key, JSON.stringify(doc));
      db.query("insert or replace into raw values(1,'search',?)").run(gzipSync(JSON.stringify({ issues: [raw, ...extra] })));
      const file = join(root, "review.json");
      writeFileSync(file, JSON.stringify({ ...review, historyOnly: { reviewer: "R", reason: "Retired",
        issues: [{ key, jiraId: raw.id, updated, code, headSHA256: "c".repeat(64), finalStatus: { ...finalStatus, ...changed } }] } }));
      return preview(root, path, "trial" + n++, file);
    }
    expect(run({}, [raw]).statuses).toEqual({ title: 1 });
    expect(() => run({}, [{ ...raw, different: true }])).toThrow("stale final status");
    for (const change of [{ rawSHA256: "d".repeat(64) }, { docSHA256: "d".repeat(64) },
        { state: "duplicate" }, { resolution: "persuasive" }])
      expect(() => run(change)).toThrow("final status");
    history.items[0].toString = "Applied";
    expect(() => run({ docSHA256: sha(doc), rawSHA256: sha(raw) })).toThrow("inconsistent final status");
    history.items[0].toString = "Published";
    raw.fields.status.statusCategory.key = "indeterminate";
    expect(() => run({ rawSHA256: sha(raw) })).toThrow("inconsistent final status");
    db.exec("insert into restricted values('FHIR-1')");
    expect(() => run()).toThrow("stale final status");

    db.exec("delete from restricted");
    raw.fields.status.statusCategory.key = "done";
    raw.fields.status.name = doc.status = history.items[0].toString = "Applied";
    doc.resolution = raw.fields.resolution.name = "Persuasive";
    const route: IssueRoute = { key, code, jiraId: raw.id, updated, headSHA256: "d".repeat(64),
      state: "applied", resolution: "persuasive", version: 1, rawSHA256: sha(raw), docSHA256: sha(doc),
      reviewer: "Fixture", reason: "Reviewed", decisionReference: "Approval 1", unit: unit.id, unitSHA256: sha(unit) };
    function routePreview(change = {}, extra: unknown[] = []) {
      db.query("insert or replace into issues values(?,?)").run(key, JSON.stringify(doc));
      db.query("insert or replace into raw values(1,'search',?)").run(gzipSync(JSON.stringify({ issues: [raw, ...extra] })));
      const file = join(root, "review.json");
      writeFileSync(file, JSON.stringify({ ...review, issueRoutes: [{ ...route, ...change }] }));
      return preview(root, path, "route" + n++, file);
    }
    // The actual source mapping stays a title. Only placement may bind the
    // selected Task after proving its original head and parent tracker.
    expect(routePreview().statuses).toEqual({ title: 1 });
    for (const stale of [{ rawSHA256: "a".repeat(64) }, { docSHA256: "a".repeat(64) },
      { updated: "2024-06-02" }, { jiraId: "101" }, { code: "mnm" },
      { resolution: "duplicate" }, { state: "triaged" }])
      expect(() => routePreview(stale)).toThrow("issue route");
    expect(() => routePreview({}, [{ ...raw, extra: true }])).toThrow("stale issue route");
    history.items[0].toString = "Published";
    expect(() => routePreview({ docSHA256: sha(doc), rawSHA256: sha(raw) })).toThrow("inconsistent issue route");
    history.items[0].toString = "Applied";
    db.exec("insert into restricted values('FHIR-1')");
    expect(() => routePreview()).toThrow("stale issue route");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a private route needs independent FHIR eligibility and cannot override any existing approval", () => {
  const pin = { key: issue.key, jiraId: "100", updated: "2024-06-01T12:00:00.000Z", code: "director",
    headSHA256: "a".repeat(64) };
  const route: IssueRoute = { ...pin, state: "applied", resolution: "persuasive", version: 1,
    reviewer: "Fixture", reason: "Reviewed", decisionReference: "Test 1", unit: unit.id,
    rawSHA256: "b".repeat(64), docSHA256: "c".repeat(64), unitSHA256: reviewHash(unit) };
  const reviewed = { ...review, issueRoutes: [route] };
  const approved = { reviewer: "A", reason: "Closed", issues: [{ ...pin, key: "FHIR-2", jiraId: "200" }] };
  const run = () => prepareUnits(source, { ...reviewed, historyOnly: approved });
  expect(run().organizations).toEqual(prepareUnits(source, review).organizations);
  for (const stale of [{ key: pin.key }, { jiraId: pin.jiraId }]) {
    const copy = { ...approved, issues: [{ ...approved.issues[0], ...stale }] };
    expect(() => prepareUnits(source, { ...reviewed, historyOnly: copy })).toThrow("conflicting");
  }
  expect(() => prepareUnits(source, { ...reviewed, issueRoutes: [route, route] })).toThrow("conflicting");
  for (const change of [{ unit: "other" }, { unitSHA256: "d".repeat(64) }, { decisionReference: " " },
    { reviewer: "" }, { reason: "" }, { state: "published" }, { version: 2 }, { rawSHA256: "missing" }])
    expect(() => prepareUnits(source, { ...review, issueRoutes: [{ ...route, ...change } as IssueRoute] })).toThrow("issue route");
  const cda = { ...unit, routes: [{ code: "pc", tracker: "CDA" }] };
  expect(() => prepareUnits(source, { ...review, units: [cda], issueRoutes: [{ ...route, unitSHA256: reviewHash(cda) }] }))
    .toThrow("issue route");
  const restricted = { ...unit, newHome: { scope: "restricted" as const, organization: "restricted" as const, reason: "Private" } };
  expect(() => prepareUnits(source, { ...review, units: [restricted],
    sources: [{ page: "1", version: 1, space: "PC", hash: "b".repeat(64), isHome: true }],
    issueRoutes: [{ ...route, unitSHA256: reviewHash(restricted) }] })).toThrow("issue route");
  expect(() => prepareUnits(source, { ...reviewed, units: [{ ...unit, name: "Renamed" }] })).toThrow("issue route");
});
