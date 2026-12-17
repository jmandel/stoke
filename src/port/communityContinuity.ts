// Offline attribution review only. A legacy slug cannot establish identity.
import { isDeepStrictEqual as same } from "node:util";
import { createHash } from "node:crypto";
import { importIdentity } from "./importIdentity";
import { jiraAccountSystem, jiraHandleSystem } from "./jiraAccounts";
import { matcher, sourceKey, type Decision, type Review } from "./reconciliation";
import type { attributionResolver } from "./reviewedPeople";

type Target = { id: string; name: string };
type Binding = Parameters<typeof attributionResolver>[0][number];
const wiki = "confluence.hl7.org";
const prefix = "continuity-v1:";
const mask = importIdentity(true);
const compact = (s: string) =>
  s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]/gu, "");
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
const opaque = (s: string) => mask.masked(s) || /^member-[a-f0-9]{24}$/i.test(s);
const nameOK = (s: string) =>
  /^[\p{L}][\p{L}\p{M}'’-]+(?: [\p{L}][\p{L}\p{M}'’-]+)+$/u.test(s) &&
  !/\b(?:anonymous|deleted|former|unknown|user|account|test|hl7|support|admin|team|bot|service|group|office)\b/i.test(
    s
  );

// Include both legacy spellings in veto checks, even if the source is held,
// masked, renamed, or too long to qualify for a positive match.
function aliases(handle: string) {
  const keys = new Set<string>();
  for (const s of [handle, mask.label(handle)]) {
    const token = slug(s);
    keys.add(token.slice(0, 50).replace(/-+$/, ""));
    keys.add(token.slice(0, 60));
    keys.add(compact(s));
  }
  keys.delete("");
  return keys;
}
function index() {
  const groups = new Map<string, Set<string>>();
  return {
    add(label: string, id: string) {
      if (!label) return;
      if (!groups.has(label)) groups.set(label, new Set());
      groups.get(label)!.add(id);
    },
    get: (label: string) => groups.get(label) ?? new Set<string>(),
  };
}

type Reservation = { resourceType: "Practitioner"; id: string; active: false; name: { text: string }[] };
export function continuity(users: Target[], packet: Review[], bindings: Binding[], reserved: Reservation[] = []) {
  // Reproduce the ledger's name inventory for validation and collision checks.
  // Only literal cf-/jira- accounts can be proposed, never a reservation.
  const targets = [...users];
  const ids = new Set(users.map(t => t.id));
  for (const p of reserved) {
    const name = p.name?.[0]?.text;
    if (p.resourceType !== "Practitioner" || p.active !== false || !/^p-[a-z0-9.-]+$/i.test(p.id) ||
        typeof name !== "string" || !name.trim() || ids.has(p.id))
      throw Error("Invalid Practitioner reservation");
    ids.add(p.id);
    targets.push({ id: p.id, name });
  }
  const match = matcher(targets);
  const people = new Map(targets.map((t) => [t.id, t.name]));
  const profiles = index(),
    handles = index(),
    labels = index(),
    legacy = index();
  const known = new Map(bindings.map((b) => [b.key, b]));
  const claimed = new Set(bindings.map((b) => b.target));
  if (known.size !== bindings.length) throw Error("Duplicate binding");
  for (const t of targets) {
    profiles.add(compact(t.name), t.id);
    if (/^(cf|jira)-/.test(t.id)) legacy.add(compact(t.id.replace(/^(cf|jira)-/, "")), t.id);
    // The wiki importer appends six key characters to disambiguate a collision.
    const collision = /^cf-(.+)-[a-z0-9.-]{6}$/i.exec(t.id);
    if (collision) legacy.add(compact(collision[1]), t.id);
  }
  const accounts = new Map<string, { row: Review; system: string; current: Review }>();
  const keys = new Set<string>();
  for (const row of packet) {
    const { source, status, target } = row;
    const { key, names, handles: original } = source;
    const [system, id] = JSON.parse(key);
    if (sourceKey(system, id) !== key || keys.has(key)) throw Error("Duplicate or malformed source key");
    keys.add(key);
    const binding = known.get(key);
    if (status === "linked" || status === "new") {
      if (
        !binding ||
        binding.target !== target ||
        binding.targetName !== people.get(binding.target) ||
        !same(names, binding.names) ||
        !same(original, binding.handles)
      )
        throw Error("Stale or missing reviewed binding");
    } else if (binding || target !== undefined || !["open", "changed", "held"].includes(status))
      throw Error("Unexpected resolution");
    if (![wiki, jiraAccountSystem, jiraHandleSystem].includes(system)) continue;
    accounts.set(key, { row, system, current: match.review(source, []) });
    for (const n of names) labels.add(compact(n), key);
    for (const h of original.length ? original : names)
      for (const alias of aliases(h)) handles.add(alias, key);
  }
  if (bindings.some((b) => !keys.has(b.key))) throw Error("Binding outside packet");

  const highConfidence: {
    key: string;
    version: string;
    target: string;
    targetName: string;
    corroborated: boolean;
  }[] = [];
  const held: { key: string; version: string; reasons: string[] }[] = [];
  const linked = { jira: 0, confluence: 0 };
  const fresh = ({ row, current }: { row: Review; current: Review }) =>
    row.status === "open" && row.version === current.version && same(row.candidates, current.candidates);
  for (const [key, account] of accounts) {
    const { row, system, current } = account;
    const { version, source } = row;
    if (known.has(key)) {
      linked[system === wiki ? "confluence" : "jira"]++;
      continue;
    }
    const reasons = new Set<string>();
    if (!fresh(account)) reasons.add("review-history-or-drift");
    if (system === jiraHandleSystem) reasons.add("username-only");
    if (source.handles.length !== 1) reasons.add("handle-count");
    if (source.names.length !== 1) reasons.add("name-count");
    const [handle = ""] = source.handles;
    const [name = ""] = source.names;
    if (opaque(handle)) reasons.add("masked-handle");
    else if (
      compact(handle).length < 4 ||
      /^(unknown|deleted|anonymous|admin|service|test|nobody)$/.test(handle)
    )
      reasons.add("weak-handle");
    else if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(handle) || handle.length > (system === wiki ? 50 : 59))
      reasons.add("nonliteral-handle");
    if (!nameOK(name) || opaque(name)) reasons.add("weak-name");
    const target = (system === wiki ? "cf-" : "jira-") + handle;
    if (!people.has(target)) reasons.add("missing-native-id");
    else if (people.get(target) !== name) reasons.add("different-name");
    if (claimed.has(target)) reasons.add("bound-target");
    if (
      profiles.get(compact(name)).size > 1 ||
      legacy.get(compact(handle)).size > 1 ||
      current.candidates.length > 1
    )
      reasons.add("competing-profile");
    if (
      !current.candidates.some(
        (c) =>
          c.id === target && c.signals.includes("legacy handle") && c.signals.includes("same display name")
      )
    )
      reasons.add("no-exact-candidate");

    // Two Atlassian products can share a user directory. One matching peer
    // is supporting context only. A second key in either product blocks both.
    const peers = new Set(labels.get(compact(name)));
    for (const alias of aliases(handle)) for (const k of handles.get(alias)) peers.add(k);
    peers.delete(key);
    for (const peer of peers) {
      const other = accounts.get(peer)!;
      if (other.system === system || other.system === jiraHandleSystem || peers.size > 1)
        reasons.add("competing-account");
      if (!fresh(other)) reasons.add("peer-history-or-drift");
      if (!same(other.row.source.handles, [handle])) reasons.add("conflicting-alias");
      if (!same(other.row.source.names, [name])) reasons.add("conflicting-name");
    }
    if (reasons.size) held.push({ key, version, reasons: [...reasons].sort() });
    else {
      // A source review version alone cannot detect a newly claimed destination
      // or a different matching peer. Keep the guard in the copied version.
      const stamp = createHash("sha256")
        .update(JSON.stringify([key, version, target, name, [...peers]]))
        .digest("hex");
      highConfidence.push({ key, version: prefix + stamp, target, targetName: name, corroborated: peers.size === 1 });
    }
  }
  const byKey = (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return { highConfidence: highConfidence.sort(byKey), held: held.sort(byKey), linked };
}

// Called under the policy write lock. Recompute eligibility on the complete
// current inventory. A manual merge still uses an ordinary review packet.
export function checkContinuityBatch(
  decisions: Decision[],
  current: () => { packet: Review[]; names: Map<string, string>; claimed: Set<string> }
) {
  if (!decisions.some((d) => d.version.startsWith(prefix) || "corroborated" in d)) return decisions;
  const { packet, names, claimed } = current();
  const targets = [...names].map(([id, name]) => ({ id, name }));
  const bindings = packet.flatMap(({ source, target }) =>
    target ? [{ ...source, target, targetName: names.get(target)! }] : []
  );
  const fresh = continuity(targets, packet, bindings).highConfidence;
  const eligible = new Map(fresh.map((p) => [p.key, p]));
  const versions = new Map(packet.map((r) => [r.source.key, r.version]));
  return decisions.map((d) => {
    const p = eligible.get(d.key);
    if (
      !p || d.action !== "link" || d.version !== p.version || d.target !== p.target ||
      (d.targetName !== undefined && d.targetName !== p.targetName) || claimed.has(p.target)
    )
      throw Error("Stale or mixed continuity review. Regenerate proposals and review separately.");
    claimed.add(p.target);
    return { ...d, version: versions.get(d.key)! };
  });
}
