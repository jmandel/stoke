import { contentFixture } from "../../scripts/fixtures/content";
import { JiraEventCoverage } from "./jiraEventCoverage";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { gzipSync } from "node:zlib";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidence, policyOf, policyResource } from "../engine/access/policy";
import { fieldChangeRecords } from "../workflow/source-field";
import { sourceMoveRecord } from "../workflow/source-move";
import { attributionResolver } from "./reviewedPeople";
import { jiraAccountSystem, JiraAccounts } from "./jiraAccounts";
import { jiraEventActors, sameEventActor } from "./jiraEventActors";
import { sourceKey } from "./reconciliation";

const target = "Task/jira-fhir-1";
const time = "2026-12-15T00:00:00Z";
const author = (username: string) => ({ username, name: "Example Reviewer" });
const history = (id: string, username: string) => ({
  id,
  author: author(username),
  created: time,
  items: [{ field: "Scheduling", toString: "Quarter 1" }],
});
const field = (id: string, username: string) => fieldChangeRecords(target, history(id, username), time)[0];
const move = () => sourceMoveRecord({ target, history: "13", at: time, from: "Draft", to: "Triaged" });
const bindings = ["former", "current"].map((handle) => ({
  key: sourceKey(jiraAccountSystem, "id-" + handle),
  names: ["Example Reviewer"],
  handles: [handle],
  target: "person-1",
  targetName: "Reviewer",
}));
const practitioners = [{ id: "person-1", name: [{ text: "Reviewer" }] }];
const raw = (name: string, key = "id-" + name) => ({ name, key, displayName: "Example Reviewer" });
function accounts() {
  const ids = new JiraAccounts();
  ids.observe({ fields: { reporter: raw("current"), creator: raw("former") } });
  return ids;
}
const resolver = attributionResolver(bindings, practitioners);

test("two accounts converge without collapsing field and status events or changing read authority", () => {
  const actors = jiraEventActors(resolver, accounts(), "strict");
  const records = [field("11", "former"), field("12", "current"), move()];
  const original = structuredClone(records);
  actors.attribute("field", records[0], author("former"));
  actors.attribute("field", records[1], author("current"));
  actors.attribute("move", records[2], author("former"));
  expect(new Set(records.map((r) => r.id)).size).toBe(3);
  const principals = ["Practitioner/person-1", "Practitioner/reader"];
  const policy = {
    key: "Basic/reader",
    version: 1,
    body: policyResource({
      id: "reader",
      root: "Basic/tracker-fhir",
      scope: "limited",
      managers: ["Practitioner/manager"],
      readers: [{ kind: "person", reference: principals[1] }],
    }),
  };
  const visibility = (rs: any[]) => {
    const facts = rs.map((body) => ({ key: "Provenance/" + body.id, body, version: 1 }));
    expect(facts.some((r) => !!policyOf(r))).toBeFalse();
    return principals.map((p) => !!evidence(policy, new Map(facts.map((f) => [f.key, f])), p, time));
  };
  expect(visibility(original)).toEqual([false, true]);
  expect(visibility(records)).toEqual(visibility(original));
  for (const [index, r] of records.entries()) {
    expect({ ...r, agent: original[index].agent }).toEqual(original[index]);
    expect(r.agent[0].who).toEqual({ reference: "Practitioner/person-1", display: "Example Reviewer" });
    expect(r.agent[0].extension[0].valueCoding.code).toBe("import");
    expect(sameEventActor(structuredClone(r), r)).toBeTrue();
    expect(sameEventActor(original[index], r)).toBeFalse();
    const swapped = structuredClone(r);
    swapped.agent[0].who.reference = "Practitioner/another";
    expect(sameEventActor(swapped, r)).toBeFalse();
    swapped.agent[0].who.reference = "Practitioner/person-1";
    delete swapped.agent[0].extension;
    expect(sameEventActor(swapped, r)).toBeFalse();
  }
  expect(actors.report()).toMatchObject({
    accounts: 2,
    practitioners: 1,
    mergedPractitioners: 1,
    field: { linked: 2 },
    move: { linked: 1 },
  });
});

test("display text cannot claim a Practitioner and an account-only event does not expose the login", () => {
  const actors = jiraEventActors(resolver, accounts(), "strict");
  const records = [move(), move(), move(), move()];
  actors.attribute("move", records[0], { name: "Example Reviewer" });
  actors.attribute("move", records[1], { username: "current" });
  actors.attribute("move", records[2], { name: "private@example.test" });
  actors.attribute("move", records[3], undefined);
  expect(records.map((r) => r.agent[0].who as { reference?: string; display: string })).toEqual([
    { display: "Example Reviewer" },
    { reference: "Practitioner/person-1", display: "Jira account" },
    { display: "HL7 Jira" },
    { display: "HL7 Jira" },
  ]);
  expect(actors.report().move).toEqual({ linked: 1, displayOnly: 1, unknown: 2, blocked: 0 });
});

test("strict import refuses unresolved, ambiguous or stale actors while diagnosis counts blockers", () => {
  const ambiguous = accounts();
  ambiguous.observe({ fields: { reporter: raw("former", "reused") } });
  for (const [actors, user] of [
    [jiraEventActors(resolver, accounts(), "strict"), author("unknown")],
    [jiraEventActors(resolver, ambiguous, "strict"), author("former")],
    [jiraEventActors(resolver, accounts(), "strict"), { username: "current", name: "Other" }],
    [jiraEventActors(attributionResolver(bindings, []), accounts(), "strict"), author("current")],
  ] as const)
    expect(() => actors.attribute("move", move(), user)).toThrow();
  const diagnostic = jiraEventActors(resolver, ambiguous, "diagnostic");
  diagnostic.attribute("move", move(), author("former"));
  diagnostic.attribute("move", move(), author("unknown"));
  diagnostic.attribute("move", move(), { username: "current", name: "Changed" });
  expect(diagnostic.report().move.blocked).toBe(3);
  expect(diagnostic.report().blockers).toEqual({ unreviewed: 1, ambiguous: 1, invalidBinding: 1 });
  expect(diagnostic.report().unreviewedAccounts).toBe(1);
});

test("offline diagnostic vetoes raw restrictions, counts partial coverage and leaves input untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "jira-events-test-"));
  try {
    const path = join(dir, "community.db");
    const db = new Database(path);
    db.exec(`create table issues(key text primary key,data text);
      create table restricted(key text primary key);
      create table raw(id integer primary key,kind text,body blob);`);
    const rows = [];
    for (const key of ["FHIR-1", "FHIR-2"]) {
      const changelog = {
        histories: [
          history("21", "former"),
          history("22", "current"),
          {
            id: "23",
            created: time,
            items: [{ field: "Link", toString: "This issue is voted on by BALLOT-41" }],
          },
        ],
      };
      db.query("insert into issues values(?,?)").run(
        key,
        JSON.stringify({ key, project: "FHIR", updated_at: time, changelog })
      );
      rows.push({
        key,
        fields: {
          updated: time,
          reporter: raw("former"),
          assignee: raw("current"),
          security: key === "FHIR-2" ? { id: "1" } : null,
        },
      });
    }
    db.query("insert into raw values(1,'search',?)").run(gzipSync(JSON.stringify({ issues: rows })));
    db.close();
    const source = readFileSync(path);
    const mapping = join(dir, "bindings.json"),
      people = join(dir, "people.json");
    writeFileSync(mapping, JSON.stringify(bindings.slice(0, 1)));
    writeFileSync(people, JSON.stringify([{ id: "person-1", name: "Reviewer" }]));
    const stub = join(dir, "stub.js");
    writeFileSync(
      stub,
      `
      globalThis.fetch = async (url,options) => {
        if (process.argv.includes("--diagnose-people")) throw Error("Unexpected network access");
        if (options.method==="POST") {
          const batch=JSON.parse(options.body);
          console.log("MOCK-TRANSACTION",JSON.stringify(batch.entry.map(e=>[e.resource.resourceType, e.resource.agent[0].who.reference])));
          return Response.json({entry:batch.entry.map(()=>({response:{status:"201"}}))});
        }
        const entry=url.includes("Practitioner?")?[{resource:{resourceType:"Practitioner",id:"person-1",name:[{text:"Reviewer"}]}}]:[];
        return Response.json({resourceType:"Bundle",entry,total:entry.length});
      };
    `
    );
    const run = (...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--preload",
          stub,
          join(import.meta.dir, "../../scripts/import-jira-events.ts"),
          ...args,
        ],
        {
          env: { STOKE_EXPORTS: dir, STOKE_REVIEWED_PEOPLE: mapping, STOKE_CONTENT_DECISIONS: contentFixture },
        }
      );
    const output = join(dir, "coverage.json");
    const result = run("--diagnose-people", people, output);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      field: { linked: 1, blocked: 1 },
      move: { linked: 0, blocked: 0 },
      practitioners: 1,
      accounts: 1,
      rawEvidence: { missing: 2, conflict: 0 },
    });
    expect(result.stdout.toString()).not.toContain("Reviewer");
    const rowsByAccount = JSON.parse(readFileSync(output, "utf8")).accounts;
    expect(rowsByAccount).toHaveLength(2);
    expect(rowsByAccount.map((row: any) => row.missing)).toEqual([1, 1]);
    expect(readFileSync(output, "utf8")).not.toContain("Reviewer");
    expect(run("--diagnose-people", people, output).exitCode).not.toBe(0);
    const absent = run("--apply");
    expect(absent.exitCode).not.toBe(0);
    expect(absent.stderr.toString()).toContain("Missing or conflicting raw Jira history author");
    expect(absent.stdout.toString()).not.toContain("MOCK-TRANSACTION");
    const [baseRow, restrictedRow] = rows;
    const replaceHistory = (handle: string) => {
      const db = new Database(path);
      const histories = ["former", handle].map((name, index) => ({
        id: String(21 + index),
        author: raw(name),
        items: [{ field: "Scheduling" }],
      }));
      const first = { ...baseRow, changelog: { histories } };
      db.query("update raw set body=? where id=1").run(
        gzipSync(JSON.stringify({ issues: [first, restrictedRow] }))
      );
      db.close();
    };
    replaceHistory("former");
    const mismatch = run("--apply");
    expect(mismatch.exitCode).not.toBe(0);
    expect(mismatch.stderr.toString()).toContain("Missing or conflicting raw Jira history author");
    expect(mismatch.stdout.toString()).not.toContain("MOCK-TRANSACTION");
    replaceHistory("current");
    const restored = readFileSync(path);
    const blocked = run("--apply");
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr.toString()).toContain("Unreviewed source identity");
    expect(blocked.stdout.toString()).not.toContain("MOCK-TRANSACTION");
    writeFileSync(mapping, JSON.stringify(bindings));
    const reviewed = run("--apply");
    expect(reviewed.exitCode).toBe(0);
    expect(reviewed.stdout.toString()).toContain(
      'MOCK-TRANSACTION [["Provenance","Practitioner/person-1"],["Provenance","Practitioner/person-1"],["Provenance",null]]'
    );
    expect(readFileSync(path)).toEqual(restored);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("strict moves require matching raw issue, history, kind and unique source key", () => {
  const c = new JiraEventCoverage("strict");
  const observe = (id: string, key?: string, field = "status") =>
    c.observe({
      key: "FHIR-1",
      fields: { reporter: raw("former") },
      changelog: {
        histories: [
          { id, author: key ? raw(key === "other" ? "other" : "former", key) : {}, items: [{ field }] },
        ],
      },
    });
  observe("1", "id-former");
  observe("2");
  observe("3", "id-former");
  observe("3", "other");
  observe("4", "id-former", "Scheduling");
  const check = (id: string, issue = "FHIR-1") => c.record(issue, history(id, "former"), "move", id);
  expect(() => check("1")).not.toThrow();
  expect(() => check("1", "FHIR-2")).toThrow("raw Jira history");
  for (const id of ["2", "3", "4", "5"]) expect(() => check(id)).toThrow("raw Jira history");
});

test("coverage distinguishes exact history evidence from a reused or missing account key", () => {
  const coverage = new JiraEventCoverage();
  const observe = (key: string, id: string, handle: string) =>
    coverage.observe({
      key,
      fields: {},
      changelog: { histories: [{ id, author: raw(handle), items: [{ field: "status" }] }] },
    });
  observe("FHIR-1", "21", "former");
  observe("FHIR-2", "21", "other");
  observe("FHIR-1", "22", "former");
  observe("FHIR-1", "22", "other");
  coverage.record("FHIR-1", history("21", "former"), "move", "a");
  coverage.record("FHIR-2", history("21", "former"), "move", "b");
  coverage.record("FHIR-1", history("22", "former"), "move", "c");
  coverage.record("FHIR-1", history("23", "former"), "field", "d");
  coverage.record("FHIR-1", { id: "24" }, "field", "e");
  expect(coverage.report()).toEqual({
    unknown: 1,
    ambiguous: 0,
    accounts: [
      {
        key: sourceKey(jiraAccountSystem, "id-former"),
        field: 1,
        move: 3,
        missing: 1,
        conflict: 2,
        examples: ["a", "b", "c"],
      },
    ],
  });
});

test("raw event evidence binds the exact observed handle and display even for one account key", () => {
  const issue = (name: string, displayName = "Example Reviewer") => ({
    key: "FHIR-1",
    fields: { reporter: raw("former") },
    changelog: {
      histories: [
        {
          id: "1",
          author: { name, displayName, key: "id-former" },
          items: [{ field: "Scheduling" }],
        },
      ],
    },
  });
  const c = new JiraEventCoverage("strict");
  const record = (h: unknown) => c.record("FHIR-1", h, "field", "x");
  c.observe(issue("former"));
  expect(() => record(history("1", "former"))).not.toThrow();
  expect(() => record(history("1", "FORMER"))).toThrow("raw Jira history");
  expect(() => record({ id: "1", author: { username: "former", name: "Different" } })).toThrow(
    "raw Jira history"
  );
  expect(() => record({ id: "1" })).toThrow("lost its raw Jira history author");
  c.observe(issue("former", "Different"));
  expect(() => record(history("1", "former"))).toThrow("raw Jira history");
  const diagnostic = new JiraEventCoverage();
  diagnostic.observe(issue("former"));
  diagnostic.record("FHIR-1", { id: "1" }, "field", "x");
  expect(diagnostic.report()).toMatchObject({ unknown: 1, dropped: 1 });
});
