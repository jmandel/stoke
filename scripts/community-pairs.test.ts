import { pairInputFile } from "./community-pair-reads";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { sourceKey } from "../src/port/reconciliation";
import { fieldChangeRecords } from "../src/workflow/source-field";
import { scan } from "./reconcile-people";
import { auditPairs } from "./community-pairs";
import { readJiraExamples } from "./community-pair-reads";

function fixture() {
  const name = "Alex Chen", username = "a-chen";
  const jira = sourceKey(jiraAccountSystem, "100");
  const wiki = sourceKey("confluence.hl7.org", "200");
  const officer = sourceKey("hl7.org/leadership", "300");
  const sources = [wiki, jira, officer].map(key => ({
    key, names: [name], handles: key === officer ? [] : [username], contexts: [],
  }));
  const targets = [{ id: "alex", name }];
  const db = new Database(":memory:");
  const { pending } = scan(db, sources, targets);
  const { bindings } = scan(db, sources, targets, pending.map(({ source, version }) => ({
    key: source.key, version, action: "link", target: "alex", reviewer: "test", reason: "fixture",
  })));
  const ledger = db.serialize();
  db.close();
  const [record] = fieldChangeRecords("Task/jira-fhir-1", {
    id: "12", items: [{ field: "Scheduling", toString: "Monday" }],
  }, "2025-02-01T00:00:00Z");
  const coverage = [{ key: jira, field: 1, move: 0, missing: 0, conflict: 0, examples: [record.id] }];
  const reads = {
    wiki: [{ key: wiki, role: "creator" as const, page: 4, name, username }],
    events: [{ key: jira, kind: "field" as const, name, username, record, id: record.id }],
    markup: ["[~a-chen] and {{[~a-chen]}} and [~other]"],
  };
  return { ledger, sources, bindings, coverage, reads,
    run: () => auditPairs(ledger, sources, targets, bindings, coverage, reads) };
}

test("a split isolates Jira credit, re-merges it and leaves wiki and office links intact", () => {
  const { ledger, run, reads } = fixture();
  const original = structuredClone(reads), copy = Uint8Array.from(ledger);
  const counts = {
    groups: 1, jira: 1, wiki: 1, retained: 2,
    wikiWitnesses: 1, wikiReads: 1, eventActors: 1, events: 1, mentions: 1,
  };
  expect(run()).toEqual(counts);
  expect(run()).toEqual(counts);
  expect(reads).toEqual(original);
  expect(Uint8Array.from(ledger)).toEqual(copy);
});

test("changed or missing witnesses and changed approved links fail the paired audit", () => {
  type Data = ReturnType<typeof fixture>;
  const changes: ((d: Data) => void)[] = [
    d => { d.bindings[0].target = "other"; },
    d => { d.reads.wiki.pop(); },
    d => { d.reads.wiki[0].username = "another"; },
    d => { d.reads.events[0].name = "Different"; },
    d => { d.reads.events[0].record.id = "jira-fhir-1-field-13-0"; },
    d => { d.reads.events.push(d.reads.events[0]); },
    d => { d.reads.events.pop(); },
    d => { d.coverage[0].conflict++; },
    d => { d.coverage[0].move++; },
    d => { d.coverage[0].examples = ["unexpected"]; },
    d => { d.sources.push({ ...d.sources[1], key: sourceKey(jiraAccountSystem, "other") }); },
  ];
  for (const change of changes) {
    const data = fixture();
    change(data);
    expect(data.run).toThrow();
  }
});

test("reconstruct sampled history from the indexed issue and reject mismatches and restricted rows", () => {
  const { reads, coverage } = fixture();
  const db = new Database(":memory:");
  try {
    db.exec("create table issues(key text primary key,data text); create table restricted(key text)");
    const doc = {
      project: "FHIR", key: "FHIR-1", description: "[~a-chen]",
      changelog: { histories: [{
        id: "12", created: "2025-02-01T00:00:00Z",
        author: { name: "Alex Chen", username: "a-chen" },
        items: [{ field: "Scheduling", toString: "Monday" }],
      }] },
    };
    const save = (value: unknown) => db.run("insert or replace into issues values (?,?)", [doc.key, JSON.stringify(value)]);
    save(doc);
    const check = () => readJiraExamples(db, coverage);
    const result = check();
    expect(result.events[0].record.id).toBe(reads.events[0].id);
    expect(result.events[0].username).toBe("a-chen");
    expect(result.markup).toEqual([doc.description]);
    save({ ...doc, changelog: { histories: [] } });
    expect(check).toThrow();
    save({ ...doc, security: "private" });
    expect(check).toThrow();
    save(doc);
    db.run("insert into restricted values (?)", [doc.key]);
    expect(check).toThrow();
  } finally {
    db.close();
  }
});

test("refreshed and replayed audits open the same input paths as the site builder", () => {
  const run = "/private/runs/example";
  expect(pairInputFile(run, true, "community.db")).toBe(run + "/community.db");
  expect(pairInputFile(run, false, "community.db")).toBe("/private/inputs/community.db");
  expect(pairInputFile(run, true, "policy.sqlite")).toBe("/private/inputs/policy.sqlite");
});
