import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matcher, sourceKey } from "../src/port/reconciliation";
import { inspect, stage, officerAuditInputs, verifyOfficerLinks } from "./community-officers";
import { digest } from "./community-resources";

function example(alias = false) {
  const logins = ["alpha", ...(alias ? ["bravo"] : [])];
  const users = logins.map((t) => ({ id: "cf-" + t, name: "Avery Roe" }));
  const review = matcher(users);
  const source = (domain: string, local: string, login?: string) =>
    review.review(
      {
        key: sourceKey(domain, local),
        names: ["Avery Roe"],
        handles: login ? [login] : [],
        contexts: ["unit"],
      },
      [],
    );
  const data: Parameters<typeof inspect>[0] = {
    users,
    rows: [
      source("hl7.org/directory/A", "x"),
      source("hl7.org/leadership", "x"),
      ...logins.flatMap((login, n) => [
        source("jira.hl7.org/account", "account" + n, login),
        source("confluence.hl7.org", "key" + n, login),
      ]),
    ],
    homes: new Map([["unit", "WG"]]),
    claimed: new Set(),
    excluded: new Set(),
    fingerprint: "frozen",
    pages: new Map([["WG", new Map(users.map((u) => [u.id, new Set(["page-1", "page-2", "page-" + u.id])]))]]),
    listings: [{ id: "x", kind: "Person", name: "Avery Roe", affiliate: "A", mailbox: "alpha@example.org" }],
  };
  const member = {
    reports: 0,
    messages: 0,
    pages: 0,
    assigned: 0,
    agents: 0,
    examples: {},
    listings: 0,
    offices: 0,
    state: undefined,
  };
  const cluster: Parameters<typeof inspect>[1][number] = {
    tier: "office",
    accounts: users.length,
    contributors: users.length,
    offices: 1,
    contributions: 3 * users.length,
    assigned: 0,
    agents: 0,
    exactGroups: 1,
    exactExtras: users.length,
    members: [
      { ...member, key: "contact/x", account: false, listings: 1, offices: 1 },
      ...users.map((u) => ({
        ...member,
        key: "profile/" + u.id,
        account: true,
        state: "inactive" as const,
        pages: 3,
      })),
    ],
  };
  return { data, cluster, read: () => inspect(data, [cluster]) };
}
test("a reviewed office selection binds only the specified candidate and frozen inventory", () => {
  const { read, data } = example();
  const rows = read(),
    row = rows[0];
  if (!("stamp" in row)) throw Error("Expected evidence");
  expect(JSON.stringify(rows)).not.toContain("alpha@example.org");
  const choice = {
    stamp: row.stamp,
    target: "cf-alpha",
    reviewer: "reader",
    reason: "Checked independent bylines",
  };
  expect(stage(rows, [choice])).toHaveLength(4);
  expect(stage(rows, [choice]).every(d => !d.reason.includes("shared-officer"))).toBeTrue();
  const defer = { stamp: row.stamp, action: "hold" as const, reviewer: "offline", reason: "Competing identity" };
  const holds = stage(rows, [defer]);
  expect(holds).toHaveLength(4);
  expect(holds.every(h => h.action === "hold" && !("target" in h) && !("targetName" in h))).toBe(true);
  expect(() => stage(rows, [defer, choice])).toThrow();
  expect(() => stage(rows, [defer, defer])).toThrow();
  expect(() => stage(rows, [{ ...defer, target: choice.target } as any])).toThrow();
  expect(() => stage(rows, [{ ...choice, target: "cf-other" }])).toThrow();
  expect(() => stage(rows, [choice, choice])).toThrow();
  expect(() => stage(rows, [])).toThrow();
  data.fingerprint = "contact changed";
  expect(() => stage(read(), [choice])).toThrow();
});
test("two contributing aliases require evidence from both systems for each, and repeated shared home bylines", () => {
  const { read, data } = example(true);
  const rows = read(),
    row = rows[0];
  if (!("stamp" in row)) throw Error("Expected evidence");
  const decisions = stage(rows, [
    { stamp: row.stamp, target: "cf-bravo", reviewer: "offline", reason: "Reviewed each alias" },
  ]);
  expect(decisions.length).toBe(6);
  expect(decisions.every((d) => d.target === "cf-bravo")).toBeTrue();
  data.pages.get("WG")!.get("cf-alpha")!.delete("page-1");
  expect(read()[0]).toHaveProperty("reason");
  data.pages.get("WG")!.get("cf-alpha")!.add("page-1");
  data.rows.pop();
  expect(read()[0]).toHaveProperty("reason");
});
test("conflicting evidence and prior decisions survive fresh ranking", () => {
  const changes: Array<(x: ReturnType<typeof example>) => unknown> = [
    (x) => (x.data.rows[0].status = "held"),
    (x) => x.data.excluded.add(x.data.rows[0].source.key),
    (x) => (x.data.rows[3].version = "stale"),
    (x) => x.data.claimed.add("cf-alpha"),
    (x) => (x.cluster.members[1].state = "active"),
    (x) => x.data.pages.clear(),
    (x) => (x.data.rows[0].source.names[0] = "Avery Moe"),
    (x) => x.data.listings.push({ ...x.data.listings[0], id: "other", kind: "Organization" }),
    (x) =>
      x.data.rows.push({
        ...x.data.rows[2],
        source: {
          key: sourceKey("jira.hl7.org/account", "other"),
          handles: ["alpha@example.org"],
          names: ["Different Person"],
          contexts: [],
        },
      }),
  ];
  for (const mutate of changes) {
    const x = example();
    mutate(x);
    expect(x.read()[0]).toHaveProperty("reason");
  }
});

function imported(id = "cf-alpha", key = "key0", login = "alpha", active = false) {
  const body = JSON.stringify({
    resourceType: "Practitioner", id, active, name: [{ text: "Avery Roe" }],
    identifier: [
      { system: "https://confluence.hl7.org/user-key", value: key },
      { system: "https://confluence.hl7.org/username", value: login },
    ],
  });
  return { scope: "public", version: 1, key: "Practitioner/" + id, body };
}
function organizationExample() {
  const x = example();
  const listing = x.data.listings[0];
  listing.organization = "Example Org";
  listing.issuer = "Issuer";
  x.data.listings.push({ ...listing, id: "org", kind: "Organization", name: "" });
  x.data.rows[0].source.contexts = [listing.organization];
  x.data.imported = [imported()];
  return x;
}

test("an officer who is also an organization contact needs independent literal account evidence", () => {
  const { data, read } = organizationExample();
  const cases = read(), row = cases[0];
  if (!("stamp" in row)) throw Error("Expected a reviewable case");
  expect(row.links).toHaveLength(1);
  expect(row.links[0].mailbox).toBe("organization contact ignored");
  expect(JSON.stringify(row)).not.toContain("alpha@example.org");
  const choices = [{ stamp: row.stamp, reviewer: "reviewer", target: "cf-alpha", reason: "Checked sources" }];
  expect(stage(cases, choices).map(d => d.key).sort()).toEqual(data.rows.map(r => r.source.key).sort());
  data.fingerprint = "different directory";
  expect(() => stage(read(), choices)).toThrow();
});

test("ambiguous organization contacts, name variation and missing home evidence stay on hold", () => {
  const changes: Array<(x: ReturnType<typeof organizationExample>) => unknown> = [
    x => { x.data.listings[1].kind = "Person"; },
    x => { x.data.listings[1].affiliate = "B"; },
    x => { x.data.listings[1].issuer = "Other"; },
    x => { x.data.listings[1].organization = "Other"; },
    x => { x.data.listings.forEach(d => { d.organization = ""; }); },
    x => { x.data.listings.push({ ...x.data.listings[1], id: "another" }); },
    x => { x.data.listings.push({ ...x.data.listings[1], id: "another", mailbox: "else@example.org" }); },
    x => { x.data.rows[0].source.contexts.push("Other"); },
    x => { x.data.rows[1].source.names = ["Avery Roe MD"]; },
    x => { x.data.pages.clear(); },
    x => { x.data.excluded.add(x.data.rows[2].source.key); },
    x => { x.data.rows.pop(); },
    x => { x.data.imported = []; },
    x => { x.data.imported = [imported("cf-alpha", "another")]; },
    x => { x.data.imported = [imported("cf-alpha", "key0", "renamed")]; },
    x => { x.data.imported = [imported("cf-alpha", "key0", "alpha", true)]; },
    x => { x.data.imported!.push(imported("cf-other")); },
    x => { x.data.users.push({ id: "cf-avery", name: "A. Roe" }); },
  ];
  for (const mutate of changes) {
    const x = organizationExample();
    mutate(x);
    const review = matcher(x.data.users);
    x.data.rows = x.data.rows.map(r => review.review(r.source, []));
    expect(x.read()[0]).toHaveProperty("reason");
  }
});

test("matching keyed accounts with a normalized legacy slug cannot qualify via the organization", () => {
  const { data, cluster, read } = organizationExample();
  data.users[0].id = "cf-a-roe";
  data.imported = [imported("cf-a-roe", "key0", "a.roe")];
  cluster.members[1].key = "profile/cf-a-roe";
  data.pages.get("WG")!.set("cf-a-roe", new Set(["1", "2", "3"]));
  const review = matcher(data.users);
  data.rows = data.rows.map(({ source }) => review.review({
    ...source, handles: source.handles.length ? ["a.roe"] : [],
  }, []));
  expect(read()[0]).toHaveProperty("reason", "organization contact requires independent evidence");
});

test("adopted links retain the original account key and byline checks without a duplicate queue", () => {
  const dir = mkdtempSync(join(tmpdir(), "officer-review-"));
  try {
    const { data, read } = organizationExample();
    const target = data.users[0].id;
    data.pages.get("WG")!.set(target, new Set(["Composition/cf-2", "Composition/cf-3"]));
    const cases = read(), row = cases[0];
    if (!("stamp" in row)) throw Error("Expected a reviewable case");
    const selected = stage(cases, [{ stamp: row.stamp, reviewer: "fixture", target, reason: "Verified" }]);
    expect(selected.every(d => d.reason.includes("[shared-officer-v1 "))).toBeTrue();
    const match = matcher(data.users);
    const events = data.rows.map(r => match.decide(r.source, [], selected.find(d => d.key === r.source.key)!));
    const resolved = data.rows.map((r, n) => match.review(r.source, [events[n]]));
    const policy = join(dir, "policy.sqlite"), dbPath = join(dir, "community.db");
    const policyDb = new Database(policy);
    policyDb.exec("create table decisions(seq integer primary key,subject text,event text)");
    policyDb.close();
    const append = (event: typeof events[number]) => {
      const db = new Database(policy);
      db.run("insert into decisions(subject,event) values(?,?)", [event.key, JSON.stringify(event)]);
      db.close();
    };
    expect(officerAuditInputs(policy)).toEqual([]);
    expect(verifyOfficerLinks(dir, dbPath, dir, {})).toBe(0);
    events.forEach(append);
    expect(officerAuditInputs(policy)).toContain("confluence-practitioners.ndjson");
    const db = new Database(dbPath);
    db.exec(`
      create table directory_entries(position,source_id,kind,affiliate_code,affiliate_name,given_name,family_name,organization_label);
      create table directory_contacts(position,email);
      create table pages(id,space_key,is_deleted);
      insert into directory_entries values (1,'x','Person','A','Issuer','Avery','Roe','Example Org'),
        (2,'org','Organization','A','Issuer',null,null,'Example Org');
      insert into directory_contacts values (1,'alpha@example.org'),(2,'alpha@example.org');
      insert into pages values (1,'WG',0),(2,'WG',0),(3,'WG',0),(4,'WG',0);
    `);
    db.close();
    const put = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
    const lines = (file: string, values: unknown[]) =>
      writeFileSync(join(dir, file), values.map(v => JSON.stringify(v)).join("\n") + "\n");
    mkdirSync(join(dir, "units"));
    put("people.json", data.users);
    put("reserved.json", []);
    put("leaders.json", {});
    put("units/review.json", { units: [{ path: "unit", home: "WG" }] });
    put("resolved.json", resolved);
    put("held.json", []);
    put("pending.json", []);
    put("counts.json", { linked: 4 });
    const bindings = resolved.map(r => ({ ...r.source, target, targetName: data.users[0].name }));
    put("bindings.json", bindings);
    const originals = "confluence-practitioners.ndjson";
    lines(originals, data.imported!);
    const bylines = (...ids: number[]) => lines("public-heads.ndjson", [
      imported(),
      ...ids.map(id => ({
        key: "Composition/cf-" + id, scope: "public", version: 1,
        body: JSON.stringify({ resourceType: "Composition", id: "cf-" + id,
          author: [{ reference: "Practitioner/" + target }] }),
      })),
    ]);
    const check = () => verifyOfficerLinks(dir, dbPath, dir,
      Object.fromEntries(["policy.sqlite", ...officerAuditInputs(policy)].map(f => [f, digest(join(dir, f))])));
    bylines(2, 3);
    expect(check()).toBe(1);
    // An unrelated, reviewed chair has no imported account. Its binding
    // still participates in the complete packet checked by continuity.
    const source = { key: sourceKey("hl7.org/leadership", "new"), names: ["Taylor Example"], handles: [], contexts: [] };
    const event = match.decide(source, [], {
      key: source.key, version: match.review(source, []).version, action: "new", reviewer: "fixture", reason: "Verified",
    });
    const reservation = { resourceType: "Practitioner", id: event.target, active: false, name: [{ text: source.names[0] }] };
    put("resolved.json", [...resolved, match.review(source, [event])]);
    put("counts.json", { linked: 4, new: 1 });
    put("bindings.json", [...bindings, { ...source, target: event.target, targetName: source.names[0] }]);
    expect(check).toThrow("binding");
    put("reserved.json", [reservation]);
    expect(check()).toBe(1);
    put("reserved.json", [{ ...reservation, active: true }]);
    expect(check).toThrow("reservation");
    put("reserved.json", []);
    put("resolved.json", resolved);
    put("counts.json", { linked: 4 });
    put("bindings.json", [...bindings, bindings[0]]);
    expect(check).toThrow("Repeated");
    put("bindings.json", [{ ...bindings[0], handles: ["other"] }, ...bindings.slice(1)]);
    expect(check).toThrow("Changed");
    put("bindings.json", bindings);
    bylines(1, 2, 3, 4);
    expect(check()).toBe(1);
    bylines(1, 3, 4);
    expect(check).toThrow("byline");
    bylines(2, 3);
    lines(originals, [imported(target, "other-key")]);
    expect(check).toThrow("independent evidence");
    lines(originals, []);
    expect(check).toThrow();
    lines(originals, data.imported!);
    const extra = match.review({ ...data.rows[2].source, key: sourceKey("jira.hl7.org/account", "extra") }, []);
    put("pending.json", [extra]);
    put("counts.json", { linked: 4, open: 1 });
    expect(check).toThrow("extra source accounts");
    put("pending.json", []);
    put("counts.json", { linked: 4 });
    put("resolved.json", resolved.slice(1));
    put("counts.json", { linked: 3 });
    expect(check).toThrow();
    put("resolved.json", resolved);
    put("counts.json", { linked: 4 });
    const reopens = events.map((e, n) => match.decide(data.rows[n].source, [e], {
      key: e.key, version: resolved[n].version, action: "reopen", reviewer: "fixture", reason: "Changed sources",
    }));
    append(reopens[0]);
    expect(check).toThrow("Incomplete");
    reopens.slice(1).forEach(append);
    expect(officerAuditInputs(policy)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
