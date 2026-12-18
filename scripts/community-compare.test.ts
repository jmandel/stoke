import { test, expect } from "bun:test";
import {
  addedPeople,
  checkDirectory,
  canonical,
  checkEventLinks,
  checkIssueLinks,
  compareReview,
} from "./community-compare";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { sourceKey } from "../src/port/reconciliation";

test("an additive release preserves every previous attribution and requires exactly the reviewed additions", () => {
  const a = { key: "wiki/1", target: "a", targetName: "Alpha" };
  const b = { key: "jira/2", target: "b", targetName: "Beta" };
  expect(addedPeople([a], [b, a], [b])).toEqual(new Set(["b"]));
  for (const next of [
    [b, b],
    [a],
    [a, b, a],
    [{ ...a, target: "b" }, b],
    [a, { ...b, target: "a" }],
  ])
    expect(() => addedPeople([a], next, [b])).toThrow();
});

test("check listing and multiple appointments, reject missing links and other changes", () => {
  const entry = {
    id: "a",
    name: "A",
    org: "O",
    kind: "Person",
    affiliate: "I",
  };
  const role = {
    id: "b",
    name: "A",
    role: "Co-chair",
    unit: "U",
    term: "2028",
  };
  const before = { entries: [entry], roles: [role, { ...role, unit: "W" }] };
  const after = {
    entries: [{ ...entry, profile: "p" }],
    roles: before.roles.map((r) => ({ ...r, profile: "p" })),
  };
  const added = new Set(["p"]);
  expect(checkDirectory(before, after, added)).toEqual({
    entries: 1,
    roles: 2,
  });
  expect(() =>
    checkDirectory(before, { ...after, roles: before.roles }, added)
  ).toThrow();
  expect(() =>
    checkDirectory(
      before,
      { ...after, entries: [{ ...entry, name: "B", profile: "p" }] },
      added
    )
  ).toThrow();
  expect(() => checkDirectory(before, after, new Set(["q"]))).toThrow();
});

test("only local reference identifiers can change on replay", () => {
  const bundle = (id: string, link = id, name = "A") => ({
    fullUrl: "urn:uuid:" + id,
    resource: { name, subject: { reference: "urn:uuid:" + link } },
  });
  expect(canonical(bundle("a"))).toBe(canonical(bundle("b")));
  expect(canonical(bundle("a"))).not.toBe(canonical(bundle("b", "c")));
  expect(canonical(bundle("a"))).not.toBe(canonical(bundle("a", "a", "B")));
});

function fixture(key: string) {
  const account = {
    key,
    field: 2,
    move: 1,
    missing: 0,
    conflict: 0,
    examples: ["a", "b", "c"],
  };
  const count = (linked: number, blocked: number) => ({
    linked,
    blocked,
    displayOnly: 0,
    unknown: 0,
  });
  const events = (n: number) => ({
    report: { accounts: [account], unknown: 0, ambiguous: 0 },
    summary: {
      field: count(2 * n, 2 - 2 * n),
      move: count(n, 1 - n),
      accounts: n,
      practitioners: n,
      mergedPractitioners: 0,
      blockers: { ambiguous: 0, invalidBinding: 0, unreviewed: 3 - 3 * n },
      unreviewedAccounts: 1 - n,
      rawEvidence: undefined,
    },
  });
  return { account, events };
}

test("Jira review checks the exact event delta and the same source history", () => {
  const { account, events } = fixture("key");
  const batch = [{ key: "key", target: "p", targetName: "A" }];
  expect(checkEventLinks(events(0), events(1), batch)).toEqual({
    field: 2,
    move: 1,
  });
  const primary = { key: "another", target: "p2", targetName: "B" };
  expect(checkIssueLinks(events(0), events(1), [...batch, primary])).toEqual({
    primaryOnly: 1, supplemental: 1, events: { field: 2, move: 1 },
  });
  expect(checkIssueLinks(events(0), events(0), [primary]).primaryOnly).toBe(1);
  expect(() => checkIssueLinks(events(0), events(1), [primary])).toThrow();
  expect(() => checkIssueLinks(events(0), events(0), [...batch, primary])).toThrow();
  const stale = events(1);
  stale.report.accounts = [{ ...account, examples: ["d"] }];
  expect(() => checkEventLinks(events(0), stale, batch)).toThrow();
  expect(() => checkEventLinks(events(0), events(0), batch)).toThrow();
  expect(() =>
    checkEventLinks(events(0), events(1), [{ ...batch[0], key: "another" }])
  ).toThrow();
  account.conflict = 1;
  expect(() => checkEventLinks(events(0), events(1), batch)).toThrow();
});

test("review both keys together, count only Jira events and preserve all previous site facts", () => {
  const jira = { key: sourceKey(jiraAccountSystem, "1"), target: "p", targetName: "A" };
  const wiki = { ...jira, key: sourceKey("confluence.hl7.org", "2") };
  const { events } = fixture(jira.key);
  const existing = { key: sourceKey(jiraAccountSystem, "3"), target: "q", targetName: "B" };
  const role = { id: "r", name: "B", role: "Chair", unit: "WG", term: "2030" };
  const before = {
    bindings: [existing],
    display: { entries: [], roles: [role] },
    profiles: (site: string) => new Map([["q", site]]),
    events: () => events(0),
  };
  const batch = [wiki, jira];
  const pair = batch.map(d => ({ ...d, names: ["A"], handles: ["a-name"] }));
  const after = { ...before, bindings: [existing, ...pair], events: () => events(1) };
  const result = compareReview(before, after, batch);
  expect(result.attribution?.events).toEqual({ field: 2, move: 1 });
  expect(result.sites.map(s => [s.preserved, s.added, s.sources])).toEqual([[1, 0, 2], [1, 0, 2]]);
  expect(() => compareReview(before, after, batch, true)).toThrow();
  expect(() => compareReview(before, { ...after, events: before.events }, batch)).toThrow();
  for (const bindings of [
    [existing, pair[0]],
    [{ ...existing, target: "p" }, ...pair],
    [existing, pair[0], { ...pair[1], handles: ["other"] }],
    [existing, pair[0], { ...pair[1], names: ["Other"] }],
  ]) expect(() => compareReview(before, { ...after, bindings }, batch)).toThrow();
  for (const target of ["q", "other"]) {
    const bindings = [existing, pair[0], { ...pair[1], target }];
    expect(() => compareReview(before, { ...after, bindings }, [wiki, { ...jira, target }])).toThrow();
  }
  const claimed = { ...existing, target: "p" };
  expect(() => compareReview(
    { ...before, bindings: [claimed] },
    { ...after, bindings: [claimed, ...pair] },
    batch,
  )).toThrow("unclaimed");
  const roster = { entries: [], roles: [{ ...role, profile: "p" }] };
  expect(() => compareReview(before, { ...after, display: roster }, batch)).toThrow("directory");
  for (const site of ["stoke", "woodear"]) {
    for (const changed of [new Map<string, string>(), new Map([["q", "changed"]]), new Map([["q", site], ["p", site]])]) {
      const profiles = (name: string) => name === site ? changed : before.profiles(name);
      expect(() => compareReview(before, { ...after, profiles }, batch)).toThrow("profile");
    }
  }
});

test("a reviewed officer still adds a public profile, listing and appointment on each site", () => {
  const officer = { key: sourceKey("hl7.org/leadership", "1"), target: "p", targetName: "A" };
  const entry = { id: "e", name: "A", org: "O", kind: "Person", affiliate: "I" };
  const role = { id: "r", name: "A", role: "Chair", unit: "WG", term: "2030" };
  const before = {
    bindings: [],
    display: { entries: [entry], roles: [role] },
    events: () => { throw Error("No Jira changes"); },
    profiles: () => new Map<string, string>(),
  };
  const after = {
    ...before,
    bindings: [officer],
    display: { entries: [{ ...entry, profile: "p" }], roles: [{ ...role, profile: "p" }] },
    profiles: () => new Map([["p", "profile"]]),
  };
  expect(compareReview(before, after, [officer]).sites.map(s => s.added)).toEqual([1, 1]);
});

test("replay detects contact and profile drift directly from SQLite inputs", async () => {
  const { Database } = await import("bun:sqlite");
  const { createHash } = await import("node:crypto");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { compareSiteReplay } = await import("./community-compare");
  const { buildSiteDirectory } = await import("./community-build");
  const root = mkdtempSync(join(tmpdir(), "community-replay-"));
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  function build(label: string, changed = "") {
    const base = join(root, label);
    const inputs = join(base, "inputs");
    const run = join(base, "runs", label);
    mkdirSync(join(inputs, "board"), { recursive: true });
    mkdirSync(join(run, "review"), { recursive: true });
    const put = (path: string, content: unknown) => {
      const bytes = Buffer.from(JSON.stringify(content));
      writeFileSync(path, bytes);
      return createHash("sha256").update(bytes).digest("hex");
    };
    const db = new Database(join(inputs, "community.db"));
    db.exec(`
      create table raw_items(kind,fetched_at);
      insert into raw_items values('directory-source','2026-04-02T00:00:00.000Z');
      create table spaces(space_key,name,space_type,space_status,default_included,excluded_reason,page_count);
      create table directory_entries(position,kind,affiliate_code,affiliate_name,given_name,family_name,source_id,organization_label);
      insert into directory_entries values(1,'Person','a','Issuer','One','Member','src-1',null);
      create table directory_contacts(position,email,phone);
      insert into directory_contacts values(1,'${changed === "email" ? "other@example.org" : "one@example.org"}',null);
      create table directory_units(path,name);
      insert into directory_units values('/Special/committees/x/','Committee');
      create table directory_roles(unit_path,contact_id,display,role,term_end);
      insert into directory_roles values('/Special/committees/x/','src-1','One Member','Co-Chair','May 2027');
    `);
    db.close();
    put(join(inputs, "board/chairs.json"), { chairs: [] });
    put(join(inputs, "board/observations.json"), { sources: [] });
    put(join(inputs, "board/leaders.fhir.json"), { entry: [] });
    put(join(inputs, "people.json"), [{ id: "p", name: "One Member" }]);
    put(join(inputs, "leaders.json"), {
      "src-1": {
        id: "p",
        name: "One Member",
        accountName: "One Member",
        links: changed === "profile" ? ["https://blog.hl7.org/other"] : ["https://blog.hl7.org/one"],
      },
    });
    put(join(run, "review/eventActors.json"), {});
    put(join(run, "review/eventSummary.json"), {});
    const bindings = put(join(run, "review/bindings.json"), [
      { key: JSON.stringify(["hl7.org/directory/a", "src-1"]), names: ["One Member"], target: "p", targetName: "One Member" },
    ]);
    let displayHash = "";
    const outputs = (["stoke", "woodear"] as const).map((site) => {
      const built = buildSiteDirectory(site, { run });
      displayHash = put(join(run, "display.json"), built.display);
      return {
        site,
        audience: site === "stoke" ? "public" : "tailnet",
        profiles: built.profiles.length,
        hashes: Object.fromEntries(
          built.profiles.map((p) => [p.id, createHash("sha256").update(canonical(built.bundles.get(p.id))).digest("hex")]),
        ),
        index: hash(built.profiles),
        directory: hash(built.directory),
      };
    });
    put(join(run, "manifest.json"), { inputs: {}, policy: "same", eventSummary: {}, bindings, displayHash, outputs });
    return run;
  }
  try {
    const before = build("a");
    expect(await compareSiteReplay(before, build("b"))).toHaveLength(2);
    await expect(compareSiteReplay(before, build("c", "email"))).rejects.toThrow(/directory/);
    await expect(compareSiteReplay(before, build("d", "profile"))).rejects.toThrow(/profile contents/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
