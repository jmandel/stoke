import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { propose } from "../../scripts/community-continuity";
import { scan } from "../../scripts/reconcile-people";
import { continuity } from "./communityContinuity";
import { matcher, sourceKey, type Observation } from "./reconciliation";
import { jiraAccountSystem, jiraHandleSystem } from "./jiraAccounts";

const name = "Taylor Example";
const person = { id: "cf-texample", name };
const jira = { id: "jira-texample", name };
const cf: Observation = {
  key: sourceKey("confluence.hl7.org", "wiki-key"),
  names: [name],
  handles: ["texample"],
  contexts: [],
};
const account = { ...cf, key: sourceKey(jiraAccountSystem, "issue-key") };
function report(sources: Observation[], people = [person]) {
  const match = matcher(people);
  return continuity(
    people,
    sources.map((s) => match.review(s, [])),
    []
  );
}
test("a shared original handle corroborates only the native import, never a cross-product merge", () => {
  const r = report([cf, account]);
  expect(r.highConfidence).toEqual([
    { key: cf.key, version: expect.any(String), target: person.id, targetName: name, corroborated: true },
  ]);
  expect(r.held[0].key).toBe(account.key);
  expect(r.held[0].reasons).toContain("missing-native-id");
  expect(JSON.stringify(r)).not.toMatch(/"action"|"reviewer"/);
  expect(report([account, cf])).toEqual(r);
  expect(report([cf, account], [jira]).highConfidence[0].key).toBe(account.key);
  expect(report([cf], [jira]).highConfidence).toEqual([]);
  expect(report([cf, account], [jira, person]).highConfidence).toEqual([]);
  expect(report([{ ...cf, key: sourceKey("hl7.org/directory/affiliate", "id") }]).highConfidence).toEqual(
    []
  );
});
test("username-only, abbreviated, masked and normalized handles stay out", () => {
  for (const handles of [
    ["TexAmple"],
    ["texample", "alias"],
    ["user@example.invalid"],
    ["member-" + "a".repeat(24)],
    ["abc"],
    ["t.example"],
    ["t_example"],
    ["t-example "],
    ["a".repeat(52)],
    [],
  ]) {
    const result = report(
      [{ ...cf, handles }],
      [{ id: "cf-" + (handles[0] || "none").toLowerCase().replace(/[.@_ ]/g, "-").slice(0, 50), name }]
    );
    expect(result.highConfidence).toEqual([]);
    expect(result.held[0].reasons.some((r) => r.includes("handle"))).toBe(true);
  }
  expect(
    report([{ ...account, key: sourceKey(jiraHandleSystem, "texample") }], [jira]).held[0].reasons
  ).toContain("username-only");
  for (const names of [
    ["Taylor"],
    ["T Example"],
    ["Former User"],
    ["Taylor Example", "Tyler Example"],
    ["taylor example"],
  ]) {
    expect(report([{ ...cf, names }]).highConfidence).toEqual([]);
  }
});
test("competing aliases, divergent accounts and compact names veto the entire ambiguous group", () => {
  for (const peer of [
    { ...cf, key: sourceKey("confluence.hl7.org", "second") },
    { ...account, names: ["Someone Else"] },
    { ...account, handles: ["other"] },
    { ...account, handles: ["t.example"], names: ["Different Person"] },
    { ...account, handles: ["texample", "new"] },
    { ...account, key: sourceKey(jiraHandleSystem, "texample") },
  ]) {
    expect(report([cf, peer]).highConfidence).toEqual([]);
  }
  for (const other of [
    { id: "p-other", name: "TaylorExample" },
    { id: "cf-texample-123456", name: "Other Account" },
    { id: "jira-t-example", name: "Another Person" },
  ])
    expect(report([cf], [person, other]).highConfidence).toEqual([]);
});
test("a prior review, changed snapshot or existing binding vetoes apparent continuity", () => {
  const match = matcher([person]);
  const row = match.review(cf, []);
  for (const action of ["reject", "hold", "reopen"] as const) {
    const event = match.decide(cf, [], {
      key: cf.key,
      action,
      version: row.version,
      reviewer: "test",
      reason: "synthetic",
      ...(action === "reject" ? { target: person.id } : {}),
    });
    expect(continuity([person], [match.review(cf, [event])], []).held[0].reasons).toContain(
      "review-history-or-drift"
    );
  }
  for (const old of [
    { ...row, status: "changed" as const },
    { ...row, version: "stale" },
    { ...row, candidates: [] },
  ]) {
    expect(continuity([person], [old], []).highConfidence).toEqual([]);
  }
  const peer = { ...match.review(account, []), status: "held" as const };
  expect(continuity([person], [row, peer], []).highConfidence).toEqual([]);
  const linked = { ...match.review(account, []), status: "linked" as const, target: person.id };
  const binding = {
    key: account.key,
    target: person.id,
    targetName: name,
    names: [name],
    handles: account.handles,
  };
  expect(continuity([person], [row, linked], [binding]).held[0].reasons).toContain("bound-target");
  expect(() => continuity([person], [row, linked], [])).toThrow("binding");
  expect(() => continuity([person], [row, linked], [{ ...binding, targetName: "changed" }])).toThrow(
    "binding"
  );
  expect(() => continuity([person], [row, row], [])).toThrow("Duplicate");
});
test("CLI writes private non-overwriting proposals from a complete packet", () => {
  const root = mkdtempSync(join(tmpdir(), "continuity-"));
  try {
    const write = (key: string, value: unknown) =>
      writeFileSync(join(root, key + ".json"), JSON.stringify(value), { mode: 0o600 });
    write("people", [person]);
    write("pending", [matcher([person]).review(cf, [])]);
    for (const k of ["held", "resolved", "bindings", "reserved"]) write(k, []);
    const run = () => propose(root, join(root, "people.json"), root, "report");
    write("counts", { open: 2 });
    expect(run).toThrow("Incomplete");
    write("counts", { open: 1 });
    chmodSync(root, 0o750);
    expect(run).toThrow("private");
    chmodSync(root, 0o700);
    expect(run().proposals).toBe(1);
    expect(statSync(join(root, "report.json")).mode & 0o777).toBe(0o600);
    expect(run).toThrow();
    expect(readFileSync(join(root, "bindings.json"), "utf8")).toBe("[]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("continuity approvals recheck destination and peers atomically under the ledger lock", () => {
  const db = new Database(":memory:");
  const extra = {
    key: sourceKey(jiraAccountSystem, "other"),
    names: ["Alex Coordinator"],
    handles: ["alexco"],
    contexts: [],
  };
  const people = [person, { id: "jira-alexco", name: "Alex Coordinator" }];
  const sources = [cf, account, extra];
  const first = scan(db, sources, people);
  const decisions = continuity(people, first.pending, []).highConfidence.map(({ key, target, version }) => ({
    key, target, version, action: "link" as const, reviewer: "steward", reason: "Verified original account",
  }));
  expect(decisions).toHaveLength(2);
  const wiki = decisions.find((d) => d.key === cf.key)!;
  const second = decisions.find((d) => d.key === extra.key)!;
  const manual = { ...wiki, key: account.key, version: matcher(people).review(account, []).version };
  expect(() => scan(db, sources, people, [manual, wiki])).toThrow("continuity");
  expect(() => scan(db, sources, people, [wiki, wiki])).toThrow("continuity");
  expect(() => scan(db, sources, people, [{ ...wiki, target: second.target }])).toThrow("continuity");
  expect(() => scan(db, [cf, extra], people, [wiki])).toThrow("continuity");
  expect(() => scan(db, [...sources, { ...account, key: sourceKey(jiraAccountSystem, "new") }], people, [wiki]))
    .toThrow("continuity");
  expect(scan(db, sources, people).bindings).toHaveLength(0);
  scan(db, sources, people, [manual]);
  expect(() => scan(db, sources, people, [second, wiki])).toThrow("continuity");
  expect(scan(db, sources, people).bindings.map((b) => b.key)).toEqual([account.key]);
  // A removed source still owns the prior decision, even when absent at proposal time.
  const solo = report([cf]).highConfidence[0];
  expect(() => scan(db, [cf, extra], people, [{ ...wiki, version: solo.version }])).toThrow("continuity");
  const result = scan(db, sources, people, [second]);
  expect(result.bindings).toHaveLength(2);
  expect(scan(db, sources, people).bindings).toEqual(result.bindings);
  expect(() => scan(db, sources, people, [second])).toThrow("continuity");
  // A separately reviewed merge remains an explicit option.
  const merge = { ...wiki, version: matcher(people).review(cf, []).version };
  expect(scan(db, sources, people, [merge]).merges).toEqual([{ target: person.id, keys: [cf.key, account.key] }]);
  db.close();
});
