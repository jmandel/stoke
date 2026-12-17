// Private attribution rehearsal. Never create bindings from a ranked list.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { matcher, sourceKey, type Decision, type Recorded, type Review } from "../src/port/reconciliation";
import { continuity } from "../src/port/communityContinuity";
import type { Head } from "../src/port/communityResources";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { digest, records } from "./community-resources";
import type { auditDuplicates } from "./community-duplicates";
import type { Data } from "../client/communityDirectory";

type Cluster = ReturnType<typeof auditDuplicates>["duplicates"][number];
type Person = { id: string; name: string };
type Listing = {
  id: string; kind: string; affiliate: string; name: string; mailbox?: string;
  issuer?: string; organization?: string;
};
type Source = { key: string; version: string };
type Input = {
  users: Person[];
  rows: Review[];
  listings: Listing[];
  bindings?: Parameters<typeof continuity>[2];
  reserved?: Parameters<typeof continuity>[3];
  imported?: Head[];
  homes: Map<string, string>;
  // Public byline references only. An assignment or an invitation is not authorship.
  pages: Map<string, Map<string, Set<string>>>;
  claimed: Set<string>;
  excluded: Set<string>;
  fingerprint: string;
};
const wiki = "confluence.hl7.org";
const fold = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, "");
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const kind = (row: Review) => JSON.parse(row.source.key)[0] as string;
const system = "hl7.org/directory/";
const office = "hl7.org/leadership";
const originals = "confluence-practitioners.ndjson";
const sharedContact = "organization contact ignored";
const marker = "[shared-officer-v1 ";
const witness = (home: string, page: string) => sha([home, page]);

// A matching legacy handle alone cannot prove which account a byline came
// from. Check the original import's stable key and inverse uniqueness too.
function importedAccounts(heads: Head[]) {
  const byId = new Map<string, { key: string; handle: string; name: string } | null>();
  const owners = new Map<string, number>();
  for (const row of heads) {
    const p = JSON.parse(row.body);
    if (row.scope !== "public" || p.resourceType !== "Practitioner" || !p.id ||
        row.key !== "Practitioner/" + p.id || byId.has(p.id))
      throw Error("Expected unique original Practitioner heads");
    const values = (path: string) => (p.identifier ?? [])
      .filter((i: any) => i.system === "https://" + wiki + "/" + path).map((i: any) => i.value);
    const keys = values("user-key"), handles = values("username");
    for (const key of keys) owners.set(key, 1 + (owners.get(key) ?? 0));
    if (keys.length === 1 && handles.length === 1 && p.active === false && !p._active && !p.implicitRules &&
      !p.modifierExtension && !p.meta?.tag?.some((t: any) => t.code === "SUBSETTED")) {
      byId.set(p.id, { key: keys[0], handle: handles[0], name: p.name?.[0]?.text });
    } else byId.set(p.id, null);
  }
  return (target: string, r: Review) => {
    const original = byId.get(target);
    return original && owners.get(original.key) === 1 &&
      original.key === JSON.parse(r.source.key)[1] && original.handle === r.source.handles[0] &&
      original.name === r.source.names[0];
  };
}

// A person can also be the contact on their organization's listing. Never use
// that mailbox to identify them. Require a unique listing in the same issuer
// and check the independent source-account and authorship evidence below.
function organizationContact(listings: Listing[], person: Listing, shared: Listing[]) {
  const org = shared.find(d => d.kind === "Organization");
  const { affiliate, issuer, organization } = person;
  return shared.length === 2 && org && org.id?.trim() && affiliate?.trim() && issuer?.trim() &&
    organization?.trim() && org.affiliate === affiliate && org.issuer === issuer &&
    org.organization === organization &&
    listings.filter(d => d.id === org.id).length === 1 &&
    listings.filter(d => d.kind === "Organization" && d.affiliate === affiliate &&
      fold(d.organization ?? "") === fold(organization)).length === 1;
}

function officerReview(input: Input) {
  const packet = new Map(input.rows.map((r) => [r.source.key, r]));
  if (packet.size !== input.rows.length) throw Error("Repeated review key");
  const people = new Map(input.users.map((p) => [p.id, p.name]));
  const match = matcher(input.users);
  const originalAccount = importedAccounts(input.imported ?? []);
  let literal: ReturnType<typeof continuity>["highConfidence"] | undefined;
  const accounts = input.rows.filter((r) => [wiki, jiraAccountSystem, "jira.hl7.org"].includes(kind(r)));
  const handles = new Map<string, Set<string>>();
  for (const r of accounts) {
    for (const v of r.source.handles) {
      const login = v.trim().toLowerCase();
      if (!handles.has(login)) handles.set(login, new Set());
      handles.get(login)!.add(r.source.key);
    }
  }
  const legacy = new Map(
    accounts.map((r) => [
      r,
      match
        .review(r.source, [])
        .candidates.filter((c) => c.signals.includes("legacy handle"))
        .map((c) => c.id),
    ]),
  );
  return (contact: string, targets: string[], rank: number, group?: Cluster) => {
    const hold = (reason: string) => ({ rank, reason });
    const listed = input.listings.filter((d) => d.id === contact);
    if (listed.length !== 1 || listed[0].kind !== "Person")
      return hold("missing or repeated listing");
    const { affiliate, name, mailbox, organization } = listed[0];
    const label = fold(name);
    const shared = input.listings.filter((d) => d.mailbox === mailbox);
    const organizationOnly = shared.length > 1;
    if (
      !mailbox ||
      !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(mailbox) ||
      (organizationOnly && !organizationContact(input.listings, listed[0], shared))
    )
      return hold("shared or absent mailbox");
    if (
      !/^\p{L}[\p{L}\p{M}’'-]+(?: [\p{L}\p{M}’'-]+)+$/u.test(name) ||
      input.listings.filter((d) => d.kind === "Person" && fold(d.name) === label).length !== 1
    )
      return hold("ambiguous person name");
    const officer = packet.get(sourceKey(office, contact));
    const entry = packet.get(sourceKey(system + affiliate, contact));
    if (
      !entry ||
      !officer ||
      entry.source.names.length !== 1 ||
      entry.source.names[0] !== name ||
      officer.source.names.length !== 1 ||
      !(officer.source.names[0] === name || officer.source.names[0].startsWith(name + " "))
    )
      return hold("roster or listing mismatch");
    if (
      !targets.length ||
      targets.length > 2 ||
      (group && (group.members.length !== targets.length + 1 ||
        group.members.some((m) => m.account && (m.state !== "inactive" || m.listings || m.offices)))) ||
      targets.some((t) => !/^(cf|jira)-/.test(t) || fold(people.get(t) ?? "") !== label || input.claimed.has(t)) ||
      input.users.filter((p) => fold(p.name) === label).length !== targets.length
    )
      return hold("competing, active or prior target");

    // Demand both stable-key systems for EACH account. Never infer a peer
    // from a role, a first initial, an address fragment or the slug alone.
    const peers = accounts.filter(
      (r) => r.source.names.some((n) => fold(n) === label) || legacy.get(r)!.some((t) => targets.includes(t)),
    );
    if (peers.length !== targets.length * 2) return hold("missing or extra source accounts");
    if ([...(handles.get(mailbox) ?? [])].some((key) => !peers.some((r) => r.source.key === key)))
      return hold("mailbox belongs to another source");
    const references = [entry, officer, ...peers];
    if (
      references.some(
        (r) =>
          r.status !== "open" ||
          r.target ||
          input.excluded.has(r.source.key) ||
          match.review(r.source, []).version !== r.version,
      )
    )
      return hold("prior review or drift");
    if (organizationOnly) {
      // The original handle must survive the import literally, with one keyed
      // peer in the other system. A normalized slug or coauthor is insufficient.
      literal ??= continuity(input.users, input.rows, input.bindings ?? [], input.reserved).highConfidence;
      if (targets.length !== 1 || people.get(targets[0]) !== name || officer.source.names[0] !== name ||
        entry.source.contexts.length !== 1 || entry.source.contexts[0] !== organization ||
        !literal.some(c => c.corroborated && c.target === targets[0] && c.targetName === name &&
          peers.some(r => kind(r) === wiki && r.source.key === c.key && originalAccount(c.target, r))))
        return hold("organization contact requires independent evidence");
    }
    const links = [];
    for (const target of targets) {
      const pair = peers.filter((r) => legacy.get(r)!.includes(target));
      if (
        pair.length !== 2 ||
        ![wiki, jiraAccountSystem].every((s) => pair.some((r) => kind(r) === s)) ||
        pair.some(
          (r) =>
            legacy.get(r)!.length !== 1 ||
            r.source.names.length !== 1 ||
            fold(r.source.names[0]) !== label ||
            r.source.handles.length !== 1 ||
            !r.source.handles[0].trim(),
        )
      )
        return hold("legacy key collision or name variation");
      const handle = pair[0].source.handles[0];
      if (handle !== pair[1].source.handles[0] || handles.get(handle.toLowerCase())?.size !== 2)
        return hold("shared or inconsistent login");
      links.push({
        target,
        targetName: people.get(target)!,
        mailbox: organizationOnly ? sharedContact :
          handle.toLowerCase() === mailbox
            ? "exact"
            : handle.toLowerCase() === mailbox.split("@")[0]
              ? "local part"
              : "different",
        sources: pair.map((r) => r.source.key).sort(),
      });
    }
    const evidence = officer.source.contexts.flatMap((path) => {
      const home = input.homes.get(path);
      if (!home) return [];
      const credits = targets.map((t) => input.pages.get(home)?.get(t) ?? new Set<string>());
      if (credits.some((p) => p.size < 2)) return [];
      const common = credits.length === 2 ? [...credits[0]].filter((id) => credits[1].has(id)).sort() : [];
      if (credits.length === 2 && common.length < 2) return [];
      return [
        {
          home,
          bylines: credits.map((p) => ({ count: p.size, examples: [...p].sort().slice(0, 3) })),
          shared: common.slice(0, 3),
        },
      ];
    });
    if (!evidence.length) return hold("insufficient shared home authorship");
    const sources = references
      .map((r) => ({ key: r.source.key, version: r.version }))
      .sort((a, b) => a.key.localeCompare(b.key));
    const body = { rank, links, sources, evidence };
    return { ...body, stamp: sha([input.fingerprint, body]) };
  };
}

export function inspect(input: Input, clusters: Cluster[]) {
  const examine = officerReview(input);
  return clusters.map((g, index) => {
    if (g.tier !== "office") return null;
    const rank = index + 1;
    const staff = g.members.filter((m) => m.offices);
    if (staff.length !== 1 || !staff[0].key.startsWith("contact/"))
      return { rank, reason: "profile or multiple officers" };
    if (staff[0].listings !== 1) return { rank, reason: "missing or repeated listing" };
    const targets = g.members.filter((m) => m.account).map((m) => m.key.slice("profile/".length)).sort();
    return examine(staff[0].key.slice("contact/".length), targets, rank, g);
  }).filter((v) => v !== null);
}

type Choice = { stamp: string; reviewer: string; reason: string } &
  ({ target: string; action?: never } | { action: "hold"; target?: never });
export function stage(cases: ReturnType<typeof inspect>, choices: Choice[]): Decision[] {
  const used = new Set<string>();
  const targets = new Set<string>();
  if (!Array.isArray(choices) || !choices.length) throw Error("Empty selection");
  return choices.flatMap((choice) => {
    const { stamp, target, reviewer, reason } = choice;
    const hold = choice.action === "hold";
    const row = cases.find((r) => "stamp" in r && r.stamp === stamp);
    if (
      !stamp ||
      !row ||
      !("links" in row) ||
      Object.keys(choice).sort().join() !== (hold ? "action,reason,reviewer,stamp" : "reason,reviewer,stamp,target") ||
      !reviewer?.trim() ||
      !reason?.trim() ||
      (!hold && (!target || targets.has(target)))
    )
      throw Error("Missing, unreviewed or changed evidence");
    const selected = row.links.find((t) => t.target === target);
    if (!hold) {
      if (!selected) throw Error("Review target first");
      targets.add(selected.target);
    }
    // A reviewed pair of home bylines must still exist after adoption. Pin
    // the witnesses, not their rank, so later additions do not cause drift.
    let guard = "";
    if (selected?.mailbox === sharedContact) {
      const { home, bylines } = row.evidence[0];
      const pages = bylines[0].examples.slice(0, 2);
      if (pages.length !== 2 || row.sources.length !== 4) throw Error("Incomplete shared officer evidence");
      guard = " " + marker + pages.map(page => witness(home, page)).join(" ") + "]";
    }
    return row.sources.map(({ key, version }: Source) => {
      if (used.has(key)) throw Error("Conflicting source");
      used.add(key);
      return {
        key,
        version,
        ...(hold ? { action: "hold" as const } :
          { action: "link" as const, target: selected!.target, targetName: selected!.targetName }),
        reviewer,
        reason: reason + guard + " [evidence " + stamp + "]",
      };
    });
  });
}

function read<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8"));
}
function privateDir(path: string) {
  const dir = realpathSync(path),
    repo = realpathSync(join(import.meta.dir, "..")),
    st = statSync(dir);
  if (
    dir === repo ||
    dir.startsWith(repo + sep) ||
    !st.isDirectory() ||
    st.uid !== process.getuid?.() ||
    st.mode & 0o077
  )
    throw Error("Expected private working directory");
  return dir;
}

type OfficerManifest = {
  inputs: Record<string, string>;
  displayHash?: string;
  bindings: string;
  options: { refresh: boolean };
};
export function evaluate(root: string, run: string, draft?: OfficerManifest) {
  if (!/^[a-zA-Z0-9_-]+$/.test(run)) throw Error("Unexpected run name");
  const input = privateDir(join(privateDir(root), "inputs")),
    snapshot = privateDir(join(root, "runs", run));
  const manifest = draft ?? read<OfficerManifest>(join(snapshot, "manifest.json"));
  if (typeof manifest.options?.refresh !== "boolean") throw Error("Missing snapshot options");
  const source = (file: string) => join(file === "community.db" && manifest.options.refresh ? snapshot : input, file);
  const report = read<
    ReturnType<typeof auditDuplicates> & { inputs: { heads: string; people: string; directory: string } }
  >(join(snapshot, "duplicates.json"));
  const check = () => {
    for (const name of ["community.db", "policy.sqlite"])
      if (["-wal", "-journal"].some((s) => existsSync(source(name) + s) || existsSync(realpathSync(source(name)) + s)))
        throw Error("Expected closed snapshot");

    for (const path of [
      "community.db",
      "leaders.json",
      "policy.sqlite",
      "people.json",
      "public-heads.ndjson",
      "units/review.json",
      ...(manifest.inputs[originals] ? [originals] : []),
    ])
      if (digest(source(path)) !== manifest.inputs[path]) throw Error("Input drift");
    if (
      digest(join(snapshot, "review/bindings.json")) !== manifest.bindings ||
      digest(join(snapshot, "display.json")) !== manifest.displayHash ||
      report.inputs.heads !== manifest.inputs["public-heads.ndjson"] ||
      report.inputs.people !== manifest.inputs["people.json"] ||
      report.inputs.directory !== manifest.displayHash
    )
      throw Error("Mismatched review packet");
  };
  check();
  const policy = decisions(source("policy.sqlite"));
  const data = evidence(input, source("community.db"), join(snapshot, "review"), manifest.inputs, policy);
  const display = read<Data>(join(snapshot, "display.json"));
  const { listings } = data;
  // Recover private source keys only after checking the exact snapshot order,
  // row type, issuer and name. Public join keys expire with the snapshot.
  if (listings.length !== display.entries.length) throw Error("Incomplete directory contacts");
  const local = new Map<string, string>();
  for (const [n, entry] of display.entries.entries()) {
    const source = listings[n];
    if (
      entry.kind !== source.kind ||
      entry.affiliate !== source.issuer ||
      (entry.kind === "Person" && entry.name !== source.name) ||
      (local.has(entry.id) && local.get(entry.id) !== source.id)
    )
      throw Error("Mismatched snapshot order");
    local.set(entry.id, source.id);
  }
  for (const g of report.duplicates)
    for (const m of g.members) {
      if (!m.key.startsWith("contact/")) continue;
      m.key = "contact/" + (local.get(m.key.slice("contact/".length)) ?? "");
    }
  const fingerprint = sha([manifest.inputs, manifest.displayHash, manifest.bindings]);
  const cases = inspect({ ...data, fingerprint }, report.duplicates);
  check();
  return cases;
}

function decisions(policy: string): Recorded[] {
  if (["-journal", "-wal"].some(s => existsSync(policy + s) || existsSync(realpathSync(policy) + s)))
    throw Error("Expected a closed officer policy");
  const ledger = new Database(policy, { readonly: true });
  try {
    if (!ledger.query("select 1 from sqlite_master where type='table' and name='decisions'").get()) return [];
    return ledger.query<{ subject: string; event: string }, []>(
      "select subject,event from decisions order by seq"
    ).all().map(row => {
      const event: Recorded = JSON.parse(row.event);
      if (row.subject !== event.key) throw Error("Invalid decision subject");
      return event;
    });
  } finally {
    ledger.close();
  }
}

const auditFiles = ["public-heads.ndjson", "units/review.json", originals];
function activeGroups(events: Recorded[]) {
  const current = new Map<string, Recorded>();
  for (const e of events) {
    if (e.action === "reopen") current.delete(e.key);
    if (e.action === "link" && e.reason.includes(marker)) current.set(e.key, e);
  }
  const groups = new Map<string, { witnesses: string[]; links: Recorded[] }>();
  for (const e of current.values()) {
    const match = /\[shared-officer-v1 ([a-f0-9]{64}) ([a-f0-9]{64})\] \[evidence ([a-f0-9]{64})\]$/.exec(e.reason);
    if (!match || match[1] === match[2]) throw Error("Malformed officer evidence");
    const [, a, b, stamp] = match;
    if (!groups.has(stamp)) groups.set(stamp, { witnesses: [a, b], links: [] });
    const group = groups.get(stamp)!;
    if (group.witnesses[0] !== a || group.witnesses[1] !== b) throw Error("Inconsistent officer evidence");
    group.links.push(e);
  }
  return groups;
}

export function officerAuditInputs(policy: string) {
  return activeGroups(decisions(policy)).size ? [...auditFiles] : [];
}

// The duplicate queue no longer contains the officer once their four
// observations share a target. Start from the accepted decisions instead.
// Set aside only these marked links in memory for the original checks.
// Never reopen, mutate or resolve an observation in the policy database.
export function verifyOfficerLinks(source: string, db: string, packet: string, inputs: Record<string, string>) {
  const policy = join(source, "policy.sqlite");
  const events = decisions(policy);
  const groups = activeGroups(events);
  if (!groups.size) return 0;
  if (digest(policy) !== inputs["policy.sqlite"] || auditFiles.some(f => !inputs[f]))
    throw Error("Missing or changed officer audit inputs");
  const accepted = new Set([...groups.values()].flatMap(g => g.links));
  const data = evidence(source, db, packet, inputs, events.filter(e => !accepted.has(e)));
  const guarded = new Map([...accepted].map(e => [e.key, e]));
  const bindings = new Map(data.bindings.map(b => [b.key, b]));
  if (bindings.size !== data.bindings.length) throw Error("Repeated source binding");
  const match = matcher(data.users);
  const rows = data.rows.map(r => {
    const e = guarded.get(r.source.key);
    if (!e) return r;
    const fresh = match.review(r.source, []);
    const binding = bindings.get(e.key);
    if (r.status !== "linked" || r.target !== e.target || !binding || binding.target !== e.target ||
      !isDeepStrictEqual(binding.names, r.source.names) || !isDeepStrictEqual(binding.handles, r.source.handles) ||
      e.targetName !== binding.targetName || fresh.version !== e.version)
      throw Error("Changed shared officer attribution. Review the four sources together.");
    return fresh;
  });
  const examine = officerReview({
    ...data, rows, bindings: data.bindings.filter(b => !guarded.has(b.key)), fingerprint: "",
  });
  const destinations = new Set<string>();
  for (const [stamp, { links, witnesses }] of groups) {
    const target = links[0].target;
    const contact = links.map(e => JSON.parse(e.key)).find(([type]) => type === office)?.[1];
    if (links.length !== 4 || !target || !contact || links.some(e => e.target !== target) || destinations.has(target))
      throw Error("Incomplete or conflicting officer decisions. Review the four sources together.");
    destinations.add(target);
    const review = examine(contact, [target], 0);
    const fail = (why: string) => Error("Recheck officer evidence " + stamp.slice(0, 12) + " (" + why + ")");
    if ("reason" in review) throw fail(review.reason);
    if (review.links[0].mailbox !== sharedContact ||
      links.some(e => !review.sources.some(s => s.key === e.key && s.version === e.version)))
      throw fail("source or organization changed");
    if (!review.evidence.some(({ home }) => {
      const available = new Set([...data.pages.get(home)!.get(target)!].map(p => witness(home, p)));
      return witnesses.every(w => available.has(w));
    })) throw fail("reviewed home byline changed");
  }
  return groups.size;
}

function evidence(input: string, dbPath: string, packet: string, inputs: Record<string, string>, events: Recorded[]) {
  const users = read<Person[]>(join(input, "people.json"));
  const rows = ["pending", "resolved", "held"].flatMap((file) =>
    read<Review[]>(join(packet, file + ".json")),
  );
  const counts = read<Record<string, number>>(join(packet, "counts.json"));
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) - 1;
  if (Object.values(counts).some((v) => v !== 0)) throw Error("Incomplete review");
  const homes = new Map<string, string>();
  for (const unit of read<{ units: { path?: string; home: string }[] }>(join(input, "units/review.json")).units) {
    if (!unit.path) continue;
    if (homes.has(unit.path) || !unit.home) throw Error("Ambiguous unit");
    homes.set(unit.path, unit.home);
  }
  const claimed = new Set(
    Object.values(read<Record<string, { id: string }>>(join(input, "leaders.json"))).map((r) => r.id),
  );
  const excluded = new Set<string>();
  for (const e of events) {
    excluded.add(e.key);
    if (e.target) claimed.add(e.target);
  }
  const db = new Database(dbPath, { readonly: true });
  let listings: (Listing & { issuer: string })[];
  const byPage = new Map<number, string>();
  try {
    listings = db
      .query<Listing & { issuer: string }, []>(
        `select source_id id, kind, affiliate_code affiliate, affiliate_name issuer,
      trim(coalesce(given_name,'')||' '||coalesce(family_name,'')) name, organization_label organization,
      lower(trim(email)) mailbox
      from directory_entries left join directory_contacts using(position) order by organization_label,family_name`,
      )
      .all();
    for (const page of db
      .query<{ id: number; space_key: string }, []>("select id,space_key from pages where is_deleted=0")
      .iterate())
      byPage.set(page.id, page.space_key);
  } finally {
    db.close();
  }
  const pages: Input["pages"] = new Map();
  const inactive = new Set<string>();
  for (const row of records(join(input, "public-heads.ndjson"))) {
    if (row.key.startsWith("Practitioner/")) {
      const resource = JSON.parse(row.body);
      if (row.scope !== "public" || resource.resourceType + "/" + resource.id !== row.key)
        throw Error("Unexpected account head");
      if (resource.active !== false) claimed.add(resource.id);
      else inactive.add(resource.id);
    }
    if (!/^Composition\/cf-\d+$/.test(row.key)) continue;
    const body = JSON.parse(row.body),
      home = byPage.get(Number(body.id.slice(3)));
    if (row.scope !== "public" || body.resourceType + "/" + body.id !== row.key)
      throw Error("Unexpected page head");
    if (!home) continue;
    if (!pages.has(home)) pages.set(home, new Map());
    const authors = pages.get(home)!;
    for (const who of body.author ?? []) {
      const actor = /^Practitioner\/([A-Za-z0-9.-]{1,64})$/.exec(who.reference)?.[1];
      if (!actor) continue;
      if (!authors.has(actor)) authors.set(actor, new Set());
      authors.get(actor)!.add(row.key);
    }
  }
  for (const p of users) if (!inactive.has(p.id)) claimed.add(p.id);
  const bindings = read<Parameters<typeof continuity>[2]>(join(packet, "bindings.json"));
  const imported = inputs[originals] ? [...records(join(input, originals))] : [];
  const reserved = read<NonNullable<Parameters<typeof continuity>[3]>>(join(packet, "reserved.json"));
  return { users, rows, listings, bindings, reserved, imported, homes, pages, claimed, excluded };
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [, , root, run, out, stem, choices, ...more] = process.argv;
    if (!stem || more.length || !/^[a-zA-Z0-9_-]+$/.test(stem)) throw Error("Expected run and fresh stem");
    const dir = privateDir(out);
    const cases = evaluate(root, run);
    const payload = choices ? stage(cases, read<Choice[]>(choices)) : cases;
    writeFileSync(join(dir, stem + ".json"), JSON.stringify(payload, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    const held: Record<string, number> = {};
    for (const r of cases) if ("reason" in r) held[r.reason] = (held[r.reason] ?? 0) + 1;
    console.log({
      examined: cases.length,
      review: cases.filter((r) => "stamp" in r).length,
      held,
      staged: choices ? payload.length : 0,
    });
  } catch {
    console.error("Could not rehearse. Check the closed full build, review selections and fresh private output.");
    process.exitCode = 1;
  }
}
