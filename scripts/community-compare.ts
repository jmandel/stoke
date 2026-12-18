// Read-only check for reviewed officer, Jira event or paired Jira/Confluence links on a fixed snapshot.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { Decision } from "../src/port/reconciliation";
import type { supplementalJira } from "../src/port/supplementalJira";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { assertSiteName } from "../src/port/sitePolicy";
import type { Data } from "../client/communityDirectory";
import { buildSiteDirectory } from "./community-build";

type Binding = Pick<Decision, "key" | "target" | "targetName"> & {
  names?: string[];
  handles?: string[];
};
export function addedPeople(
  before: Binding[],
  after: Binding[],
  decisions: Binding[]
) {
  const rows = new Map(after.map((row) => [row.key, row]));
  assert(
    rows.size === after.length &&
      after.length === before.length + decisions.length,
    "Binding count mismatch"
  );
  for (const row of before) {
    assert(equal(row, rows.get(row.key)), "Existing attribution changed");
    rows.delete(row.key);
  }
  const targets = new Set<string>();
  for (const { key, target, targetName } of decisions) {
    const row = rows.get(key);
    assert(
      target &&
        targetName &&
        row?.target === target &&
        row.targetName === targetName,
      "Unexpected attribution"
    );
    rows.delete(key);
    targets.add(target);
  }
  assert(!rows.size && targets.size, "Unexpected binding set");
  return targets;
}

type Events = ReturnType<ReturnType<typeof supplementalJira>["diagnostic"]>;

// A primary issue author need not have performed any supplemental field
// moves. Verify the intersection separately and surface the uncovered count.
// The default supplemental-only release still requires complete coverage.
export function checkIssueLinks(before: Events, after: Events, decisions: Binding[]) {
  const accounts = new Set(before.report.accounts.map(row => row.key));
  const supplemental = decisions.filter(row => accounts.has(row.key));
  if (!supplemental.length) assert(equal(before, after), "Unexpected supplemental change");
  return {
    primaryOnly: decisions.length - supplemental.length,
    supplemental: supplemental.length,
    events: supplemental.length ? checkEventLinks(before, after, supplemental) : { field: 0, move: 0 },
  };
}

// A Jira-only review must leave every roster row and profile intact. Verify
// the exact increase in linked field changes and status moves independently.
export function checkEventLinks(
  before: Events,
  after: Events,
  decisions: Binding[]
) {
  const report = before.report;
  assert(
    equal(report, after.report) && !report.ambiguous && !report.dropped,
    "Source events changed or ambiguous"
  );
  const keys = new Set(decisions.map((d) => d.key));
  const delta = { field: 0, move: 0 };
  for (const row of report.accounts) {
    assert(
      !row.missing && !row.conflict,
      "Missing or contradictory source history"
    );
    if (!keys.delete(row.key)) continue;
    delta.field += row.field;
    delta.move += row.move;
  }
  assert(
    !keys.size && delta.field + delta.move > 0,
    "Missing events for reviewed account"
  );
  const a = before.summary,
    b = after.summary;
  for (const kind of ["field", "move"] as const) {
    assert(
      equal(
        {
          ...a[kind],
          linked: a[kind].linked + delta[kind],
          blocked: a[kind].blocked - delta[kind],
        },
        b[kind]
      ),
      "Incorrect change in reviewed events"
    );
  }
  assert(
    !a.rawEvidence &&
      !b.rawEvidence &&
      !b.blockers.ambiguous &&
      !b.blockers.invalidBinding &&
      b.unreviewedAccounts === a.unreviewedAccounts - decisions.length &&
      b.accounts === a.accounts + decisions.length &&
      b.blockers.unreviewed ===
        a.blockers.unreviewed - delta.field - delta.move,
    "Incorrect change in event authors"
  );
  return delta;
}

export function checkDirectory(
  before: Data,
  after: Data,
  additions: Set<string>
) {
  const counts = { entries: 0, roles: 0 };
  for (const field of ["entries", "roles"] as const) {
    const seen = new Set<string>();
    assert(
      before[field].length === after[field].length,
      "Directory count changed"
    );
    after[field].forEach((row, index) => {
      const old = before[field][index];
      if (equal(old, row)) return;
      assert(
        !old.profile &&
          row.profile &&
          additions.has(row.profile) &&
          equal({ ...old, profile: row.profile }, row),
        "Unexpected directory change"
      );
      seen.add(row.profile);
      counts[field]++;
    });
    assert(seen.size === additions.size, "Missing directory or roster link");
  }
  return counts;
}

// Collection-local UUIDs may differ. Preserve every reference and literal.
export function canonical(bundle: unknown) {
  const ids = new Map<string, number>();
  return JSON.stringify(bundle, (key, value) => {
    if (
      (key !== "fullUrl" && key !== "reference") ||
      typeof value !== "string" ||
      !value.startsWith("urn:uuid:")
    )
      return value;
    if (!ids.has(value)) ids.set(value, ids.size);
    return ids.get(value);
  });
}

function read(path: string, hash?: string) {
  const data = readFileSync(path);
  if (hash !== undefined)
    assert(
      createHash("sha256").update(data).digest("hex") === hash,
      "Artifact checksum mismatch"
    );
  return JSON.parse(data.toString());
}

function load(path: string) {
  const manifest = read(join(path, "manifest.json"));
  const { inputs, policy, bindings, displayHash } = manifest;
  const cache = new Map<string, ReturnType<typeof buildSiteDirectory>>();
  const projected = (site: string) => {
    if (!cache.has(site)) cache.set(site, buildSiteDirectory(assertSiteName(site), { run: path }));
    return cache.get(site)!;
  };
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return {
    policy,
    inputs,
    bindings: read(join(path, "review/bindings.json"), bindings),
    display: read(join(path, "display.json"), displayHash),
    events(): Events {
      const summary = read(join(path, "review/eventSummary.json"));
      assert(equal(summary, manifest.eventSummary), "Event summary mismatch");
      return { summary, report: read(join(path, "review/eventActors.json")) };
    },
    directory(site: string) {
      const out = manifest.outputs.find((s: { site: string }) => s.site === site);
      assert(out && (out.audience === "public" || out.audience === "tailnet"), "Missing site directory");
      const built = projected(site);
      assert(digest(built.directory) === out.directory, "Directory projection checksum mismatch");
      assert(digest(built.profiles) === out.index, "Profile index checksum mismatch");
      return {
        audience: out.audience,
        origin: out.origin,
        contacts: out.directoryContacts,
        data: built.directory,
        index: built.profiles,
      };
    },
    profiles(site: string) {
      const out = manifest.outputs.find((s: { site: string }) => s.site === site);
      assert(out && out.profiles === Object.keys(out.hashes).length, "Expected complete site output");
      const built = projected(site);
      return new Map(
        Object.keys(out.hashes).map((id) => {
          assert(/^[a-zA-Z0-9.-]{1,64}$/.test(id));
          const bundle = built.bundles.get(id);
          const norm = bundle && canonical(bundle);
          assert(norm && createHash("sha256").update(norm).digest("hex") === out.hashes[id], "Profile checksum mismatch");
          assert(bundle.entry[0].resource.id === id, "Unexpected Practitioner");
          return [id, norm];
        }),
      );
    },
  };
}

type Snapshot = {
  bindings: Binding[];
  display: Data;
  events(): Events;
  profiles(site: string): Map<string, string>;
};

// Each reviewed pair attributes two source accounts to the same existing
// Practitioner. Both public profile sets should remain unchanged.
function checkPairs(before: Binding[], after: Binding[], jira: Binding[], wiki: Binding[]) {
  const byTarget = new Map(wiki.map(d => [d.target, d]));
  const claimed = new Set(before.map(b => b.target));
  const rows = new Map(after.map(b => [b.key, b]));
  assert(byTarget.size === wiki.length && wiki.length === jira.length, "Incomplete source pairs");
  for (const account of jira) {
    const peer = byTarget.get(account.target);
    assert(
      peer && peer.targetName === account.targetName && !claimed.has(account.target),
      "Expected a pair on one unclaimed Practitioner"
    );
    byTarget.delete(account.target);
    const left = rows.get(account.key)!;
    const right = rows.get(peer.key)!;
    assert(
      equal(left.names, [account.targetName]) && equal(left.names, right.names) &&
        left.handles?.length === 1 && left.handles[0].trim() && equal(left.handles, right.handles),
      "Source pair evidence changed"
    );
  }
}

export function compareReview(a: Snapshot, b: Snapshot, decisions: Binding[], primary = false) {
  const additions = addedPeople(a.bindings, b.bindings, decisions);
  const system = (d: Binding) => JSON.parse(d.key)[0];
  const jira = decisions.filter(d => system(d) === jiraAccountSystem);
  const wiki = decisions.filter(d => system(d) === "confluence.hl7.org");
  assert(!primary || jira.length === decisions.length, "Expected only Jira source decisions");
  const paired = jira.length > 0 && wiki.length > 0 && jira.length + wiki.length === decisions.length;
  if (paired) checkPairs(a.bindings, b.bindings, jira, wiki);
  let attribution;
  if (paired || jira.length === decisions.length) {
    attribution = primary ? checkIssueLinks(a.events(), b.events(), jira) :
      { events: checkEventLinks(a.events(), b.events(), jira) };
    additions.clear();
    assert(equal(a.display, b.display), "Unexpected directory change");
  }
  const changes = checkDirectory(a.display, b.display, additions);
  const sites = ["stoke", "woodear"].map(site => {
    const previous = a.profiles(site),
      next = b.profiles(site);
    for (const [id, value] of previous)
      assert(next.get(id) === value, "An earlier profile changed");
    assert(
      next.size === previous.size + additions.size &&
        [...additions].every((id) => next.has(id) && !previous.has(id)),
      "Unexpected profile additions"
    );
    return { site, preserved: previous.size, added: additions.size, sources: decisions.length, changes };
  });
  return { attribution, sites };
}

// Compare in-memory site projections across two builds (ignoring bundle-local UUIDs).
// Report counts only, never contact values.
export async function compareSiteReplay(baseline: string, candidate: string) {
  const a = load(baseline), b = load(candidate);
  assert(a.policy === b.policy && equal(a.inputs, b.inputs), "Source or policy differs");
  assert(equal(a.bindings, b.bindings) && equal(a.events(), b.events()) && equal(a.display, b.display),
    "Reviewed identity data differs");
  const results = [];
  for (const site of ["stoke", "woodear"]) {
    const prior = a.directory(site), next = b.directory(site);
    assert(equal(prior, next), "Site directory or profile index differs");
    const profiles = a.profiles(site);
    assert(equal(profiles, b.profiles(site)), "Site profile contents differ");
    results.push({ site, profiles: profiles.size, entries: next.data.entries.length, roles: next.data.roles.length });
  }
  return results;
}

if (import.meta.main && process.argv[2] === "--replay") {
  const [, , , previous, current, ...extra] = process.argv;
  assert(previous && current && !extra.length, "Supply the two audited site runs");
  console.log(await compareSiteReplay(previous, current));
} else if (import.meta.main) {
  const [, , baseline, candidate, staged, ...extra] = process.argv;
  assert(
    baseline && candidate && staged && (!extra.length || equal(extra, ["--jira-issues"])),
    "Supply previous run, new run and staged decisions"
  );
  const a = load(baseline),
    b = load(candidate);
  assert(a.policy === b.policy, "Site policy changed");
  // Recovery files can be absent from a replay. They only affect issue conversion.
  for (const key of new Set([
    ...Object.keys(a.inputs),
    ...Object.keys(b.inputs),
  ]))
    if (key !== "policy.sqlite" && !key.startsWith("recovery/"))
      assert(a.inputs[key] === b.inputs[key], "Source snapshot changed");
  const decisions: Decision[] = read(staged);
  assert(
    decisions.every((row) => row.action === "link"),
    "Only link additions are supported"
  );
  const { attribution, sites } = compareReview(a, b, decisions, Boolean(extra.length));
  if (attribution) console.log(attribution);
  for (const site of sites) console.log(site);
}
