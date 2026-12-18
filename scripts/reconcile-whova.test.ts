import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  WHOVA_JID_SYSTEM,
  WHOVA_PROFILE_SYSTEM,
  collectWhovaObservations,
  enrichTargetsWithCommunityOrgs,
  proposeHighConfidenceDecisions,
  reconcileWhova,
} from "./reconcile-whova";
import { sourceKey } from "../src/port/reconciliation";

function makeFixtureWhovaDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE people (
      event_id TEXT, profile_id TEXT, name TEXT, affiliation TEXT, is_speaker INTEGER, jid TEXT
    );
    CREATE TABLE sessions (
      event_id TEXT, session_id TEXT, speakers_json TEXT
    );
  `);
  // Same jid across two events with slight credential drift
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?)", ["ev1", "101", "Alex Chen", "HL7", 1, "jid-alex"]);
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?)", ["ev2", "201", "Dr. Alex Chen, MD", "HL7 International", 0, "jid-alex"]);
  // Ambiguous collision: Jordan Rivera (2 targets), disambiguated by affiliation
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?)", ["ev1", "102", "Jordan Rivera", "Beacon Clinic", 0, "jid-jordan-beacon"]);
  // Ambiguous collision without affiliation -> held
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?)", ["ev1", "103", "Jordan Rivera", "", 0, "jid-jordan-unknown"]);
  // Unmatched attendee
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?)", ["ev1", "104", "Taylor Unmatched", "Solo Org", 0, "jid-unmatched"]);
  // jid-less profile stub
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?)", ["ev1", "105", "Sam Patel", "Acme", 1, null]);
  // session-only speaker stub (not in people table)
  db.run("INSERT INTO sessions VALUES (?,?,?)", [
    "ev1",
    "s1",
    JSON.stringify([{ label: "Speaker", list: [{ pid: "999", name: "Prof. Casey Lin, PhD", aff: "MIT" }] }]),
  ]);
  return db;
}

test("collectWhovaObservations groups by jid, keeps profile stubs, and catches session-only speakers", () => {
  const db = makeFixtureWhovaDb();
  const obs = collectWhovaObservations(db);
  db.close();

  expect(obs).toHaveLength(6);
  const alex = obs.find((o) => o.key === sourceKey(WHOVA_JID_SYSTEM, "jid-alex"))!;
  expect(alex.names).toEqual(["Alex Chen", "Dr. Alex Chen, MD"]);
  expect(alex.events).toEqual(["ev1", "ev2"]);
  expect(alex.isSpeaker).toBe(true);

  const sam = obs.find((o) => o.key === sourceKey(WHOVA_PROFILE_SYSTEM, "ev1:105"))!;
  expect(sam.names).toEqual(["Sam Patel"]);
  expect(sam.isSpeaker).toBe(true);

  const casey = obs.find((o) => o.key === sourceKey(WHOVA_PROFILE_SYSTEM, "ev1:999"))!;
  expect(casey.names).toEqual(["Prof. Casey Lin, PhD"]);
  expect(casey.contexts).toEqual(["MIT"]);
  expect(casey.isSpeaker).toBe(true);
});

test("reconcileWhova + proposeHighConfidenceDecisions links unique/disambiguated matches and holds collisions", () => {
  const whovaDb = makeFixtureWhovaDb();
  const obs = collectWhovaObservations(whovaDb);
  whovaDb.close();

  const targets = [
    { id: "jira-alex", name: "Alex Chen" },
    { id: "jira-j1", name: "Jordan Rivera", contexts: ["Acme Genomics"] },
    { id: "jira-j2", name: "Jordan Rivera", contexts: ["Beacon Clinic"] },
    { id: "cf-sam", name: "Sam Patel, MD" },
    { id: "leader-casey", name: "Casey Lin" },
  ];

  const policyDb = new Database(":memory:");
  const first = reconcileWhova(policyDb, obs, targets, []);
  expect(first.bindings).toHaveLength(0);
  expect(first.pending).toHaveLength(6);

  const proposed = proposeHighConfidenceDecisions(first.pending, "test-seed");
  const applied = reconcileWhova(policyDb, obs, targets, proposed);

  const byKey = new Map(applied.bindings.map((b) => [b.key, b.target]));
  expect(byKey.get(sourceKey(WHOVA_JID_SYSTEM, "jid-alex"))).toBe("jira-alex");
  expect(byKey.get(sourceKey(WHOVA_JID_SYSTEM, "jid-jordan-beacon"))).toBe("jira-j2");
  expect(byKey.get(sourceKey(WHOVA_PROFILE_SYSTEM, "ev1:105"))).toBe("cf-sam");
  expect(byKey.get(sourceKey(WHOVA_PROFILE_SYSTEM, "ev1:999"))).toBe("leader-casey");
  expect(byKey.has(sourceKey(WHOVA_JID_SYSTEM, "jid-jordan-unknown"))).toBe(false);
  expect(byKey.has(sourceKey(WHOVA_JID_SYSTEM, "jid-unmatched"))).toBe(false);

  expect(applied.held.map((h) => h.source.key)).toEqual([sourceKey(WHOVA_JID_SYSTEM, "jid-jordan-unknown")]);
  expect(applied.pending.map((p) => p.source.key)).toEqual([sourceKey(WHOVA_JID_SYSTEM, "jid-unmatched")]);

  // Idempotent replay produces identical bindings and zero new proposals
  const replay = reconcileWhova(policyDb, obs, targets, []);
  expect(replay.bindings).toEqual(applied.bindings);
  expect(proposeHighConfidenceDecisions(replay.pending, "test-seed")).toHaveLength(0);

  // Minor credential drift on an already-linked whova.com/jid keeps binding without churn
  const drifted = obs.map((o) =>
    o.key === sourceKey(WHOVA_JID_SYSTEM, "jid-alex") ? { ...o, names: ["Alex Chen", "Alex J. Chen, FHL7"] } : o,
  );
  const afterDrift = reconcileWhova(policyDb, drifted, targets, []);
  expect(afterDrift.bindings.find((b) => b.key === sourceKey(WHOVA_JID_SYSTEM, "jid-alex"))?.target).toBe("jira-alex");

  policyDb.close();
});

test("reconcileWhova autoSeed runs single-pass seeding with identical results to two-pass", () => {
  const whovaDb = makeFixtureWhovaDb();
  const obs = collectWhovaObservations(whovaDb);
  whovaDb.close();
  const targets = [
    { id: "jira-alex", name: "Alex Chen" },
    { id: "jira-j1", name: "Jordan Rivera", contexts: ["Acme Genomics"] },
    { id: "jira-j2", name: "Jordan Rivera", contexts: ["Beacon Clinic"] },
    { id: "cf-sam", name: "Sam Patel, MD" },
    { id: "leader-casey", name: "Casey Lin" },
  ];
  const policyDb = new Database(":memory:");
  const seededRun = reconcileWhova(policyDb, obs, targets, [], { autoSeed: { reviewer: "test-seed" } });
  expect(seededRun.seeded).toEqual({ linked: 4, held: 1 });
  expect(seededRun.bindings).toHaveLength(4);
  expect(seededRun.held).toHaveLength(1);
  expect(seededRun.pending).toHaveLength(1);
  // Idempotent second run seeds nothing new
  const second = reconcileWhova(policyDb, obs, targets, [], { autoSeed: { reviewer: "test-seed" } });
  expect(second.seeded).toEqual({ linked: 0, held: 0 });
  expect(second.bindings).toEqual(seededRun.bindings);
  policyDb.close();
});

test("enrichTargetsWithCommunityOrgs attaches directory organizations via community policy bindings", () => {
  const commDb = new Database(":memory:");
  commDb.exec("CREATE TABLE directory_entries (affiliate_code TEXT, source_id TEXT, organization_label TEXT, kind TEXT)");
  commDb.run("INSERT INTO directory_entries VALUES ('HL7INT', '77', 'Beacon Clinic', 'Person')");
  const polDb = new Database(":memory:");
  polDb.exec("CREATE TABLE decisions (seq INTEGER PRIMARY KEY, subject TEXT, event TEXT)");
  polDb.run("INSERT INTO decisions VALUES (1, ?, ?)", [
    sourceKey("hl7.org/directory/HL7INT", "77"),
    JSON.stringify({ action: "link", target: "jira-j2" }),
  ]);

  const enriched = enrichTargetsWithCommunityOrgs([{ id: "jira-j2", name: "Jordan Rivera" }], commDb, polDb);
  commDb.close();
  polDb.close();
  expect(enriched[0]!.contexts).toEqual(["Beacon Clinic"]);
});
