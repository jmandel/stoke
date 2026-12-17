import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { propose } from "../../scripts/community-overlap";
import { overlap } from "./communityOverlap";
import { matcher, sourceKey } from "./reconciliation";
import type { Observation, Review } from "./reconciliation";
import { importIdentity } from "./importIdentity";

const address = "case@example.test";
const key = sourceKey("hl7.org/directory/A", "d1");
const jira = sourceKey("jira.hl7.org/account", "k1");
const wiki = sourceKey("confluence.hl7.org", "w1");
const person = { id: "cf-" + importIdentity(true).label(address), name: "TaylorExample" };
const people = [person];
const listing = { kind: "Person", affiliate: "A", id: "d1", name: "Taylor Example", email: address };
const observed: Observation[] = [
  { key, names: ["Taylor  Example"], handles: [], contexts: [] },
  { key: jira, names: ["TaylorExample"], handles: [address], contexts: [] },
  { key: wiki, names: ["TAYLOREXAMPLE"], handles: [address], contexts: [] },
];
const match = matcher(people);
const inspect = (s: Observation) => match.review(s, []);
const fresh = () => observed.map(inspect);

test("one proposal carries explicit target and all three unreviewed versions without contacts or actions", () => {
  const rows = fresh();
  const result = overlap(people, rows, [listing]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ target: person.id, targetName: person.name });
  expect(result[0].sources.find((s) => s.key === key)).toMatchObject({ explicit: true });
  expect(new Set(result[0].sources.map((s) => s.version))).toEqual(new Set(rows.map((r) => r.version)));
  expect(JSON.stringify(result)).not.toContain(address);
  expect(JSON.stringify(result)).not.toContain('"action"');
  expect(overlap(people, [...rows].reverse(), [listing])).toEqual(result);
});

test("shared addresses, inconsistent names, stale listings or ambiguous identities cannot propose a link", () => {
  const duplicate = { ...listing, id: "d2" };
  const extra = inspect({ ...observed[0], key: sourceKey("hl7.org/directory/A", "d2") });
  expect(overlap(people, fresh(), [listing, { ...duplicate, kind: "Organization" }])).toEqual([]);
  expect(overlap(people, [...fresh(), extra], [listing, duplicate])).toEqual([]);
  expect(overlap(people, fresh(), [listing, { ...listing, email: "other@example.test" }])).toEqual([]);
  expect(() => overlap(people, fresh(), [{ ...listing, name: "New name" }])).toThrow("differ");
  expect(overlap([...people, { id: "p2", name: "Taylor Example" }], fresh(), [listing])).toEqual([]);
  expect(overlap([{ ...person, id: "p3" }], fresh(), [listing])).toEqual([]);
  for (const changed of [
    { names: ["Taylor Another"] },
    { names: [] },
    { handles: ["CASE@example.test"] },
    { handles: [address, "two@example.test"] },
    { key: sourceKey("jira.hl7.org", "legacy") },
  ]) {
    const rows = fresh();
    rows[1] = inspect({ ...observed[1], ...changed });
    expect(overlap(people, rows, [listing])).toEqual([]);
  }
  const collision = inspect({ ...observed[1], key: sourceKey("jira.hl7.org/account", "k2") });
  expect(overlap(people, [...fresh(), collision], [listing])).toEqual([]);
});

test("held, rejected, changed, reopened, linked and reserved destinations stay out of fresh proposals", () => {
  for (const action of ["hold", "link", "reject", "reopen"] as const) {
    const rows = fresh();
    const r = rows[1];
    const event = match.decide(r.source, [], {
      action,
      key: r.source.key,
      version: r.version,
      target: action === "link" || action === "reject" ? person.id : undefined,
      reviewer: "test",
      reason: "synthetic",
    });
    rows[1] = match.review(r.source, [event]);
    expect(overlap(people, rows, [listing])).toEqual([]);
  }
  const changed = fresh();
  changed[0].status = "changed";
  expect(overlap(people, changed, [listing])).toEqual([]);
  const linked: Review = {
    ...inspect({ ...observed[0], key: sourceKey("hl7.org/leadership", "lead") }),
    status: "linked",
    target: person.id,
  };
  expect(overlap(people, [...fresh(), linked], [listing])).toEqual([]);
  expect(overlap(people, [...fresh(), { ...linked, status: "new" }], [listing])).toEqual([]);
});

test("private CLI reads all statuses without changing the snapshot or overwriting output", () => {
  const dir = mkdtempSync(join(tmpdir(), "private-overlap-"));
  const dbPath = join(dir, "community.db"),
    peoplePath = join(dir, "people.json");
  try {
    const db = new Database(dbPath);
    db.exec(`create table directory_entries(position integer,kind text,affiliate_code text,source_id text,given_name text,family_name text);
     create table directory_contacts(position integer,email text);
     insert into directory_entries values(1,'Person','A','d1','Taylor','Example');`);
    db.query("insert into directory_contacts values(1,?)").run(address);
    db.close();
    const before = readFileSync(dbPath);
    mkdirSync(join(dir, "review"), { mode: 0o700 });
    writeFileSync(peoplePath, JSON.stringify(people));
    const write = (name: string, data: unknown) =>
      writeFileSync(join(dir, "review", name + ".json"), JSON.stringify(data));
    write("counts", { open: 3 });
    write("pending", fresh());
    write("held", []);
    write("resolved", []);
    const run = (out: string) => propose(dir, dbPath, peoplePath, "review", out);
    expect(run("first")).toMatchObject({ people: 1, sources: 3, explicit: 1 });
    expect(statSync(join(dir, "first.json")).mode & 0o077).toBe(0);
    expect(() => run("first")).toThrow();
    expect(() => run("../escape")).toThrow();
    write("counts", { open: 3, linked: 1 });
    expect(() => run("bad")).toThrow("Incomplete");
    expect(readFileSync(dbPath)).toEqual(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sole initial-only alternative is disclosed while conflicting exact candidates block the proposal", () => {
  const alternatives = [...people, { id: "other", name: "Terry Example" }];
  const inspect = (targets: typeof people) => {
    const current = matcher(targets);
    return overlap(
      targets,
      observed.map((s) => current.review(s, [])),
      [listing]
    );
  };
  expect(inspect(alternatives)[0].sources.find((s) => s.key === key)).toMatchObject({
    explicit: true,
    weakAlternative: true,
  });
  expect(inspect([...alternatives, { id: "third", name: "Taylor Example" }])).toEqual([]);
  expect(inspect([...alternatives, { id: "third", name: "Tina Example" }])).toEqual([]);
});
