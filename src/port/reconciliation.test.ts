import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { scan } from "../../scripts/reconcile-people";
import { communityRoles } from "./communityRoles";
import { attributionResolver } from "./reviewedPeople";
import { sourceKey } from "./reconciliation";
import type { Decision, Observation, Review } from "./reconciliation";

function observation(handle: string, display = "Alex Chen", system = "jira.hl7.org"): Observation {
  return { key: sourceKey(system, handle), names: [display], handles: [handle], contexts: [] };
}
const targets = [{ id: "p-alex", name: "Alex Chen" }];
const actors = targets.map((t) => ({ id: t.id, name: [{ text: t.name }] }));
const decision = (review: Review, action: Decision["action"], target?: string): Decision => ({
  action,
  key: review.source.key,
  version: review.version,
  target,
  reviewer: "test steward",
  reason: "Checked against independent test evidence",
});
const aliases = [
  observation("old"),
  observation("new"),
  observation("old", "Alex Chen", "confluence.hl7.org"),
];

test("two Jira accounts and a wiki account can converge and split without touching the original records", () => {
  const db = new Database(":memory:");
  const initial = scan(db, aliases, targets);
  expect(initial.bindings).toHaveLength(0);
  const approved = scan(
    db,
    aliases,
    targets,
    initial.pending.map((row) => decision(row, "link", "p-alex")),
  );
  expect(approved.merges).toEqual([{ target: "p-alex", keys: aliases.map((o) => o.key) }]);
  const resolve = attributionResolver(approved.bindings, actors);
  expect(resolve("jira.hl7.org", "old", "Alex Chen").id).toBe("p-alex");
  expect(resolve("jira.hl7.org", "new", "Alex Chen").id).toBe("p-alex");
  expect(resolve("confluence.hl7.org", "old", "Alex Chen").id).toBe("p-alex");
  expect(() => resolve("confluence.hl7.org", "new", "Alex Chen")).toThrow("Unreviewed");
  expect(() => resolve("jira.hl7.org", "old", "New person")).toThrow("changed");
  const replay = scan(db, [...aliases].reverse(), targets);
  expect(replay.delta).toHaveLength(0);
  expect(replay.bindings).toHaveLength(3);
  const changed = scan(db, [{ ...aliases[0], names: ["Frank Example"] }, ...aliases.slice(1)], targets);
  expect(changed.delta.map((r) => r.status)).toEqual(["changed"]);
  expect(changed.bindings).toHaveLength(2);
  expect(() => scan(db, aliases, targets, [decision(initial.pending[0], "link", "p-alex")])).toThrow("Stale");
  db.close();
});

test("stable opaque identities can be reused by another alias and a correction affects only one source", () => {
  const db = new Database(":memory:");
  const fresh = scan(db, aliases, []);
  const result = scan(db, aliases, [], [decision(fresh.pending[0], "new")]);
  const id = result.reserved[0].id;
  expect(id).toMatch(/^p-/);
  expect(result.reserved[0].active).toBe(false);
  const replay = scan(db, aliases, []);
  expect(replay.reserved).toEqual(result.reserved);
  expect(replay.delta).toHaveLength(0);
  expect(replay.pending).toEqual(result.pending);
  const both = scan(db, aliases, [], [decision(replay.pending[0], "link", id)]);
  expect(both.merges).toHaveLength(1);
  expect(() => attributionResolver(both.bindings, [])("jira.hl7.org", "new")).toThrow("Missing");
  const linked = scan(db, aliases, [], [decision(both.resolved[1], "reopen")]);
  expect(linked.bindings).toHaveLength(1);
  expect(linked.bindings[0].target).toBe(id);
  expect(linked.delta[0].source.key).toBe(aliases[1].key);
  db.close();
});

test("dismissed candidates and deferred records survive reruns until new evidence arrives", () => {
  const db = new Database(":memory:");
  const first = scan(db, aliases, targets);
  const next = scan(db, aliases, targets, [
    decision(first.pending[0], "reject", "p-alex"),
    decision(first.pending[1], "hold"),
  ]);
  expect(next.pending[0].candidates).toHaveLength(0);
  expect(next.counts.held).toBe(1);
  const source = aliases.map((a) => ({ ...a, contexts: ["New appointment"] }));
  expect(scan(db, source, targets).delta).toHaveLength(0);
  const more = scan(db, source, [...targets, { id: "p-alex2", name: "Alex Chen" }]);
  expect(more.delta).toHaveLength(3);
  expect(more.delta[0].candidates.map((c) => c.id)).toEqual(["p-alex2"]);
  expect(more.delta[1].status).toBe("changed");
  expect(more.delta[2].candidates).toHaveLength(2);
  expect(more.bindings).toHaveLength(0);
  db.close();
});

test("a stale batch rolls back entirely, and a missing target or changed display prevents silent reuse", () => {
  const db = new Database(":memory:");
  const first = scan(db, aliases, targets);
  const event = decision(first.pending[0], "link", "p-alex");
  expect(() => scan(db, aliases, targets, [event, event])).toThrow("Stale");
  expect(scan(db, aliases, targets).bindings).toHaveLength(0);
  const approved = scan(db, aliases, targets, [event]);
  expect(() =>
    attributionResolver(approved.bindings, [{ id: "p-alex", name: [{ text: "Other" }] }])(
      "jira.hl7.org",
      "old",
    ),
  ).toThrow("changed");
  expect(scan(db, aliases, []).counts.changed).toBe(1);
  expect(scan(db, aliases.slice(1), targets).removed).toEqual([aliases[0].key]);
  db.close();
});

import { reviewedJira } from "./reviewedPeople";
import { factsOf } from "../workflow/replay";
test("replay keeps distinct source comments when two Jira actors become one Practitioner", () => {
  const db = new Database(":memory:");
  const initial = scan(db, aliases, targets);
  const decisions = initial.pending.slice(0, 2).map((row) => decision(row, "link", "p-alex"));
  const approved = scan(db, aliases, targets, decisions);
  const people = reviewedJira(attributionResolver(approved.bindings, actors), "unknown");
  const old = { username: "old", name: "Alex Chen" },
    current = { username: "new", name: "Alex Chen" };
  const at = "2026-11-20T12:00:00Z";
  const facts = factsOf(
    {
      key: "FHIR-1234",
      created_at: at,
      reporter: old,
      assignee: current,
      comments: [old, current].map((author) => ({ author, body: "Example", created_at: at })),
      changelog: {
        histories: [
          {
            author: old,
            id: "1",
            created: at,
            items: [{ field: "status", fromString: "Open", toString: "Closed" }],
          },
        ],
      },
    },
    people,
    (s) => s ?? "",
  );
  expect(facts.reporter).toBe("p-alex");
  expect(facts.assignee).toBe("p-alex");
  expect(facts.comments.map((c) => c.who)).toEqual(["p-alex", "p-alex"]);
  expect(new Set(facts.comments.map((c) => c.id)).size).toBe(2);
  expect(facts.history?.[0].who).toBe("p-alex");
  expect(people.handle("OLD")).toBe("p-alex");
  expect(people.id({ name: "old" })).toBeUndefined();
  expect(() => people.handle("new-unknown")).toThrow("Unreviewed");
  db.close();
});

test("a reserved person survives losing or splitting off its first account", () => {
  const db = new Database(":memory:");
  const first = scan(db, aliases, []);
  const made = scan(db, aliases, [], [decision(first.pending[0], "new")]);
  const id = made.reserved[0].id;
  const next = scan(db, aliases, []);
  scan(db, aliases, [], [decision(next.pending[0], "link", id)]);
  const absent = scan(db, aliases.slice(1), []);
  expect(absent.reserved).toEqual(made.reserved);
  expect(absent.bindings.map((r) => r.target)).toEqual([id]);
  const back = scan(db, aliases, []);
  const split = scan(db, aliases, [], [decision(back.resolved[0], "reopen")]);
  expect(split.reserved).toEqual(made.reserved);
  expect(split.bindings.map((r) => r.key)).toEqual([aliases[1].key]);
  const changed = scan(db, aliases, [], [decision(split.pending[0], "new")]);
  expect(changed.reserved).toHaveLength(2);
  expect(changed.bindings[0].target).not.toBe(id);
  expect(changed.bindings[1].target).toBe(id);
  db.close();
});

import { gzipSync } from "node:zlib";
import { JiraAccounts, jiraAccountSystem } from "./jiraAccounts";
import { collect } from "../../scripts/community-sources";

test("raw Jira keys distinguish renamed accounts, reviewed aliases and mention-only users", () => {
  const source = new Database(":memory:");
  source.exec(`
    create table users(user_key,username,display_name);
    create table directory_entries(affiliate_code,source_id,given_name,family_name,organization_label,kind);
    create table directory_roles(contact_id,display,unit_path);
    create table issues(key,data);
    create table raw(id integer primary key, kind, body);
  `);
  const at = "2026-12-01T00:00:00Z";
  const actor = (username: string) => ({ username, name: "Alex Chen" });
  const issue = {
    key: "FHIR-99",
    created_at: at,
    updated_at: at,
    reporter: actor("old"),
    assignee: actor("current"),
    description: "[~mention-only] {{[~code-example]}}",
    comments: [{ author: actor("other"), body: "[~current]", created_at: at }],
  };
  const raw = {
    key: issue.key,
    fields: {
      updated: at,
      reporter: { name: "old", key: "one" },
      assignee: { name: "current", key: "one" },
      comment: { comments: [{ author: { name: "other", key: "two" } }] },
    },
  };
  source.run("insert into issues values (?,?)", [issue.key, JSON.stringify(issue)]);
  source.run("insert into raw(kind,body) values ('search',?)", [
    gzipSync(
      JSON.stringify({
        issues: [
          raw,
          { key: issue.key, fields: { updated: "stale", reporter: { name: "old", key: "stale" } } },
        ],
      }),
    ),
  ]);
  const input = collect(source);
  expect(input).toHaveLength(3);
  const accounts = input.filter((s) => s.key.startsWith('["jira.hl7.org/account"'));
  expect(accounts.map((s) => s.handles)).toEqual([["current", "old"], ["other"]]);
  expect(input.find((s) => s.names.length === 0)?.handles).toEqual(["mention-only"]);
  const db = new Database(":memory:");
  const first = scan(db, input, targets);
  const approved = scan(
    db,
    input,
    targets,
    first.pending.filter((r) => r.source.names.length).map((r) => decision(r, "link", "p-alex")),
  );
  const ids = new JiraAccounts();
  ids.observe(raw);
  const resolver = attributionResolver(approved.bindings, actors);
  const people = reviewedJira(resolver, "unknown", ids);
  expect(people.id(issue.reporter)).toBe("p-alex");
  expect(people.id(issue.assignee)).toBe("p-alex");
  expect(people.handle("other")).toBe("p-alex");
  expect(resolver.jiraMention("CURRENT")).toBe("p-alex");
  expect(() => people.handle("mention-only")).toThrow("Unreviewed");
  const replacement = new JiraAccounts();
  const reused = { fields: { reporter: { name: "old", key: "three" } } };
  replacement.observe(reused);
  expect(replacement.identity("old")).toEqual([jiraAccountSystem, "three"]);
  expect(() => reviewedJira(resolver, "unknown", replacement).id(issue.reporter)).toThrow("Unreviewed");
  ids.observe(reused);
  expect(() => people.id(issue.reporter)).toThrow("Ambiguous");
  db.close();
  source.close();
});

import { Planner, planIssue, simulate, taskIdOf } from "../workflow/replay";
import { FHIR_FEEDBACK } from "../workflow/hl7";

test("unidentified authors never inherit the reporter or creator's identity", () => {
  const db = new Database(":memory:");
  const initial = scan(db, aliases, targets);
  const approved = scan(db, aliases, targets, [decision(initial.pending[0], "link", "p-alex")]);
  const people = reviewedJira(attributionResolver(approved.bindings, actors), "jira-unknown");
  const reporter = { username: "old", name: "Alex Chen" };
  const unknown = { name: "Former User" };
  const doc = {
    key: "FHIR-99",
    project: "FHIR",
    created_at: "2025-02-01T00:00:00Z",
    summary: "Check attribution",
    reporter,
    creator: reporter,
    issue_type: "Change Request",
    status: "Submitted",
    comments: [{ author: unknown, created_at: "2025-02-02T00:00:00Z", body: "independent comment" }],
  };
  const text = (s?: string | null) => s ?? "";
  expect(factsOf({ ...doc, reporter: unknown }, people, text).reporter).toBe("jira-unknown");
  const planner = new Planner(FHIR_FEEDBACK, "tracker-fhir", "FHIR");
  const plan = planIssue(planner, factsOf(doc, people, text));
  const { resources } = simulate(
    planner,
    plan,
    { spaceId: "fhiri", trackerId: "tracker-fhir", names: (id) => id, issueIdOf: taskIdOf },
    "2026-12-12",
  );
  const comment = resources.find((r) => r.resourceType === "Communication");
  const proof = resources.find((r) => r.target?.[0]?.reference === "Communication/" + comment.id);
  expect(comment.sender.reference).toBe("Practitioner/jira-unknown");
  expect(proof.agent[0].who.reference).toBe("Practitioner/jira-unknown");
  const anon = [observation("anon", "Former User")];
  const row = scan(db, anon, []).pending[0];
  expect(() => scan(db, anon, [], [decision(row, "new")])).toThrow("Review person name");
  db.close();
});

import { jiraEvidence } from "./jiraEvidence";
import { useContentFixture } from "../../scripts/fixtures/content";

useContentFixture();
test("work history identifies review cases even without a unique destination and never emits comment text", () => {
  const one = { username: "old" },
    two = { username: "new" };
  const evidence = jiraEvidence(aliases, new JiraAccounts(), [
    {
      key: "FHIR-1",
      reporter: one,
      created_at: "2020-02-01",
      specification: ["spec-1"],
      comments: [{ author: two, created_at: "2021-04-03", body: "private prose" }],
    },
    { key: "FHIR-2", assignee: one, changelog: { histories: [{ author: two, created: "2021-08-04" }] } },
  ]);
  expect(evidence).toHaveLength(1);
  expect(evidence[0].sharedExamples).toEqual(["FHIR-1"]);
  expect(evidence[0].members[0]).toMatchObject({ reports: 1, comments: 0, changes: 0, issueCount: 1 });
  expect(evidence[0].members[1]).toMatchObject({ reports: 0, comments: 1, changes: 1, issueCount: 2 });
  expect(JSON.stringify(evidence)).not.toContain("private prose");
});

test("officer attributions survive a roster change and stop on identity drift", () => {
  const db = new Database(":memory:");
  const roster = ["first", "second"].map((id) => ({
    key: sourceKey("hl7.org/leadership", id),
    names: ["Alex Chen"],
    handles: [],
    contexts: ["/unit"],
  }));
  const initial = scan(db, roster, targets);
  const batch = [decision(initial.pending[0], "link", "p-alex"), decision(initial.pending[1], "hold")];
  const reviewed = scan(db, roster, targets, batch);
  const moved = roster.map((s) => ({ ...s, contexts: ["/committee"] }));
  const replay = scan(db, moved, targets);
  expect(replay.bindings).toEqual(reviewed.bindings);
  expect(replay.delta).toEqual([]);
  expect(replay.held.map((h) => h.source.key)).toEqual([roster[1].key]);
  const project = (packet: typeof replay) =>
    communityRoles({
      observed: "2026-12-15T00:00:00.000Z",
      practitioners: actors,
      bindings: packet.bindings,
      listings: [],
      units: [{ id: "c", kind: "committee", path: "/committee", name: "Committee", routes: [] }],
      offices: moved.map((s) => ({
        contact_id: JSON.parse(s.key)[1],
        display: s.names[0],
        unit_path: s.contexts[0],
        role: "Chair",
        term_end: null,
      })),
    });
  const projected = project(replay);
  expect(projected.rows.map((r) => r.resource)).toMatchObject([
    { resourceType: "PractitionerRole", practitioner: { reference: "Practitioner/p-alex" } },
  ]);
  expect(projected.held.map((r) => r.reason)).toEqual(["unbound-officer"]);
  const renamed = scan(db, moved, [{ ...targets[0], name: "New name" }]);
  expect(renamed.delta.map((r) => r.status)).toContain("changed");
  expect(project(renamed).rows).toHaveLength(0);
  moved[0].names = ["Different officer"];
  expect(() => project(replay)).toThrow("changed");
  const refreshed = scan(db, moved, targets);
  expect(refreshed.delta.map((r) => r.source.key)).toEqual([roster[0].key]);
  expect(project(refreshed).rows).toHaveLength(0);
  expect(() => scan(db, moved, targets, batch)).toThrow("Stale");
  db.close();
});

test("a reviewed chair follows the same contact through display changes without matching namesakes", () => {
  for (const system of ["hl7.org/leadership", "hl7.org/board", "hl7.org/directory/INT", "whova.com/jid"]) {
    const db = new Database(":memory:");
    const chair = { key: sourceKey(system, "42"), names: ["Aléx Chen"], handles: [], contexts: ["FHIR"] };
    const first = scan(db, [chair], targets);
    scan(db, [chair], targets, [decision(first.pending[0], "link", "p-alex")]);
    const updated = { ...chair, names: ["Dr. Alex J. Chen (He/Him), PhD"], contexts: ["CDA"] };
    const other = { ...updated, key: sourceKey(system, "43") };
    const current = [{ id: "p-alex", name: "Alex Chen, MD" }, { id: "p-other", name: "Alex Chen" }];
    const refreshed = scan(db, [updated, other], current);
    expect(refreshed.bindings.map(b => [b.key, b.target])).toEqual([[chair.key, "p-alex"]]);
    expect(refreshed.pending.map(p => p.source.key)).toEqual([other.key]);
    expect(scan(db, [{ ...updated, names: ["Alex Chen Jr"] }], current).bindings).toHaveLength(0);
    expect(scan(db, [updated], [current[1]]).bindings).toHaveLength(0);
    db.close();
  }
});

import { matcher, stripNameDecorations } from "./reconciliation";

test("matcher strips honorifics and parentheticals and adds shared affiliation signal", () => {
  expect(stripNameDecorations("Dr. Jordan Rivera (They/Them), MD, FHL7")).toBe("jordan rivera");
  expect(stripNameDecorations("Prof. Jordan Rivera, PhD")).toBe("jordan rivera");
  expect(stripNameDecorations("Jordan Rivera Jr")).toBe("jordan rivera jr");
  const m = matcher([
    { id: "jira-j1", name: "Jordan Rivera", contexts: ["Acme Genomics"] },
    { id: "jira-j2", name: "Jordan Rivera", contexts: ["Beacon Clinic"] },
    { id: "jira-s1", name: "Sam Patel, MD", contexts: ["HL7 International"] },
  ]);
  const obs = {
    key: sourceKey("whova.com/jid", "opaque-jid-1"),
    names: ["Dr. Jordan Rivera (He/Him), PhD"],
    handles: [],
    contexts: ["Beacon Clinic Inc."],
  };
  const rev = m.review(obs, []);
  expect(rev.candidates[0].id).toBe("jira-j2");
  expect(rev.candidates[0].signals).toContain("same normalized name");
  expect(rev.candidates[0].signals).toContain("shared affiliation");
  expect(rev.candidates[1].id).toBe("jira-j1");
  expect(rev.candidates[1].signals).not.toContain("shared affiliation");

  const doc = m.review(
    { key: sourceKey("whova.com/jid", "opaque-jid-2"), names: ["Prof. Sam Patel"], handles: [], contexts: [] },
    [],
  );
  expect(doc.candidates).toEqual([{ id: "jira-s1", name: "Sam Patel, MD", signals: ["same normalized name"] }]);
});
