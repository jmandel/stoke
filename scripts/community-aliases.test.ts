import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { auditAliases } from "./community-aliases";
import { scan } from "./reconcile-people";
import { JiraAccounts, jiraAccountSystem } from "../src/port/jiraAccounts";
import { sourceKey } from "../src/port/reconciliation";

test("audit splits only siblings, restores all aliases and never writes a trial decision to the ledger", () => {
  const db = new Database(":memory:");
  const targets = [{ id: "p1", name: "Alex Chen" }];
  const users = ["legacy", "current", "third"].map((username) => ({ username, name: "Alex Chen" }));
  const accounts = new JiraAccounts();
  const observations = users.map(({ username, name }) => {
    const key = "id-" + username;
    accounts.observe({ fields: { reporter: { name: username, key } } });
    return { key: sourceKey(jiraAccountSystem, key), names: [name], handles: [username], contexts: [] };
  });
  const initial = scan(db, observations, targets);
  const baseline = scan(
    db,
    observations,
    targets,
    initial.pending.map((row) => ({
      action: "link",
      key: row.source.key,
      version: row.version,
      target: "p1",
      reviewer: "reviewer",
      reason: "test",
    })),
  );
  const snapshot = db.serialize();
  const issue = {
    key: "FHIR-1",
    reporter: users[0],
    assignee: users[1],
    comments: [{ author: users[2], body: "[~current] {{[~legacy]}}" }, { author: { username: "unknown" } }],
    changelog: { histories: [{ id: "123", author: users[1], items: [] }] },
  };
  const mention = { key: "FHIR-2", description: "[~legacy]" };
  const run = () =>
    auditAliases(
      db,
      observations,
      targets,
      baseline,
      accounts,
      [issue, mention],
      new Set(["FHIR-1", "FHIR-2"]),
    );
  try {
    expect(run()).toEqual({
      groups: 1,
      accounts: 3,
      issues: 2,
      reports: 1,
      assignments: 1,
      comments: 1,
      changes: 1,
      mentions: 2,
    });
    expect(db.serialize()).toEqual(snapshot);
    issue.reporter = { ...users[0], name: "Someone Else" };
    expect(run).toThrow("Source account changed");
    expect(db.serialize()).toEqual(snapshot);
  } finally {
    db.close();
  }
});
