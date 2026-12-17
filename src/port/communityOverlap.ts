// Private offline matching only. This module never records a decision.
import { matcher, sourceKey } from "./reconciliation";
import type { Review } from "./reconciliation";
import { jiraAccountSystem, jiraHandleSystem } from "./jiraAccounts";

export type Listing = {
  kind: string;
  affiliate: string;
  id: string;
  name: string;
  email: string | null;
};

type Target = { id: string; name: string };
type Proposal = {
  target: string;
  targetName: string;
  reason: string;
  sources: { key: string; version: string; explicit: boolean; weakAlternative: boolean }[];
};
const wiki = "confluence.hl7.org";
const directory = "hl7.org/directory/";
const normal = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
const compact = (s: string) => normal(s).replaceAll(" ", "");
const address = (s: string) => /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/u.test(s);
const add = (index: Map<string, Set<string>>, key: string, value: string) => {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key)!.add(value);
};
const single = (set?: Set<string>) => (set?.size === 1 ? [...set][0] : undefined);

export function overlap(targets: Target[], packet: Review[], listings: Listing[]): Proposal[] {
  const people = new Map(targets.map((p) => [p.id, p.name]));
  const match = matcher(targets);
  const profiles = new Map<string, Set<string>>();
  for (const p of targets) {
    if (!/^(?:u-|sim-|jira-unknown$)/.test(p.id)) add(profiles, compact(p.name), p.id);
  }
  const observations = new Map<string, Review>();
  const accounts = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  const byHandle = new Map<string, Set<string>>();
  const linked = new Set<string>();
  const systems = new Map<string, string>();
  for (const row of packet) {
    const { key, names, handles } = row.source;
    const [system, local] = JSON.parse(key);
    if (observations.has(key) || sourceKey(system, local) !== key)
      throw Error("Duplicate or malformed source");
    observations.set(key, row);
    systems.set(key, system);
    if (row.target) linked.add(row.target);
    if (![wiki, jiraAccountSystem, jiraHandleSystem].includes(system)) continue;
    for (const handle of handles) if (address(handle)) add(accounts, handle.toLowerCase(), key);
    for (const name of names) add(byName, compact(name), key);
    // Reconstruct all legacy collisions, including rejected candidates.
    for (const c of match.review(row.source, []).candidates) {
      if (c.signals.includes("legacy handle")) add(byHandle, c.id, key);
    }
  }

  const owners = new Map<string, Set<string>>();
  const directoryNames = new Map<string, Set<string>>();
  const listingsByName = new Map<string, Set<string>>();
  const contacts = new Map<string, Set<string>>();
  for (const row of listings) {
    const person = row.kind === "Person";
    const key = sourceKey((person ? directory : "organization/") + row.affiliate, row.id);
    const email = row.email?.trim();
    if (email) {
      add(contacts, key, email);
      // Even a non-person listing sharing this mailbox vetoes the proposal.
      if (address(email)) add(owners, email.toLowerCase(), key);
    }
    if (!person) continue;
    add(directoryNames, key, normal(row.name));
    add(listingsByName, compact(row.name), key);
  }
  for (const [key, system] of systems) {
    if (system.startsWith(directory) && !directoryNames.has(key)) throw Error("Directory and packet differ");
  }
  const proposals: Proposal[] = [];
  for (const [key, names] of directoryNames) {
    const listing = observations.get(key);
    const fromPacket = new Set(listing?.source.names.map(normal));
    if (!listing || names.size !== fromPacket.size || [...names].some((n) => !fromPacket.has(n)))
      throw Error("Directory and packet differ");
    const name = single(names);
    const email = single(contacts.get(key));
    if (!name?.includes(" ") || /@|%40/i.test(name) || !email || !address(email)) continue;
    const label = compact(name);
    if (["formeruser", "deleteduser"].includes(label)) continue;
    const person = single(profiles.get(label));
    if (
      !person ||
      linked.has(person) ||
      single(listingsByName.get(label)) !== key ||
      single(owners.get(email.toLowerCase())) !== key
    )
      continue;
    const cohort = accounts.get(email.toLowerCase());
    if (!cohort?.size) continue;
    const origins = new Set([...cohort].map((k) => systems.get(k)));
    if (origins.has(jiraHandleSystem) || origins.size !== cohort.size) continue;
    // Additional accounts pointing to the same profile or compact name need review.
    const extra = [...(byName.get(label) ?? []), ...(byHandle.get(person) ?? [])];
    if (extra.some((k) => !cohort.has(k))) continue;
    const targetName = people.get(person)!;
    const sources: Proposal["sources"] = [];
    let removedSpaces = normal(targetName) !== name;
    for (const k of [key, ...[...cohort].sort()]) {
      const row = observations.get(k)!;
      if (row.status !== "open" || row.target) break;
      const current = match.review(row.source, []);
      // A rejected or reopened observation can be open but has decision history.
      if (current.version !== row.version || current.candidates.length > 1) break;
      const candidate = current.candidates[0];
      const explicit = candidate?.id !== person;
      const weakAlternative = explicit && !!candidate;
      if (weakAlternative && candidate.signals.some((s) => s !== "initial and family")) break;
      if (k !== key) {
        const { handles, names } = row.source;
        if (
          handles.length !== 1 ||
          handles[0] !== email ||
          !names.length ||
          names.some((n) => compact(n) !== label) ||
          explicit ||
          !candidate.signals.includes("legacy handle")
        )
          break;
        if (names.some((n) => normal(n) !== name)) removedSpaces = true;
      }
      sources.push({ key: k, version: row.version, explicit, weakAlternative });
    }
    if (sources.length !== cohort.size + 1) continue;
    const method = removedSpaces ? "case and whitespace removal" : "case and whitespace normalization";
    proposals.push({
      target: person,
      targetName,
      sources,
      reason:
        "A unique personal directory address matches the exact account handle. " +
        "The full names agree after " +
        method +
        ". One workspace profile matches the name and legacy handle. " +
        (sources.some((s) => s.weakAlternative)
          ? "Inspect a different initial-and-family suggestion. "
          : "") +
        "For attribution review only.",
    });
  }
  return proposals.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
}
