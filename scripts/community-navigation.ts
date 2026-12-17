// Build-only. A reviewed attribution and permission to publish a profile
// link are separate decisions. Only the approved public IDs reach the site.
import { createHash } from "node:crypto";
import { profilePin, type Approval } from "../src/community/profileNavigation";
import { EXT } from "../src/model";
import type { Review } from "../src/port/reconciliation";
import { sourceKey } from "../src/port/reconciliation";
import type { Head } from "../src/port/communityResources";

const system = "https://confluence.hl7.org/user-key";
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

type Target = { id: string; contact: string };
const safe = (s: unknown): s is string =>
  typeof s === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(s) && s !== "." && s !== "..";

// Older public activity exports deliberately omit a Practitioner's names,
// identifiers and extensions. Require full current heads before using them
// and reconcile their version and status with that export.
type Evidence = { current?: Iterable<Head>; imported?: Iterable<Head> };
function practitioners(rows: Iterable<Head>, full: boolean, credits?: Map<string, number>) {
  const people = new Map<string, Head>();
  for (const row of rows) {
    if (credits && row.scope === "public" && /^Composition\/cf-\d+$/.test(row.key)) {
      const page = JSON.parse(row.body);
      if (page.resourceType !== "Composition" || row.key !== "Composition/" + page.id)
        throw Error("Unexpected public page");
      for (const ref of new Set<string>(page.author?.map((a: any) => a.reference))) {
        if (ref?.startsWith("Practitioner/")) credits.set(ref, 1 + (credits.get(ref) ?? 0));
      }
    }
    if (!row.key.startsWith("Practitioner/")) continue;
    const p = JSON.parse(row.body);
    if (
      row.scope !== "public" ||
      !safe(p.id) ||
      p.resourceType !== "Practitioner" ||
      row.key !== "Practitioner/" + p.id ||
      people.has(p.id) ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1 ||
      (p.meta?.versionId && p.meta.versionId !== String(row.version))
    )
      throw Error("Expected unique public Practitioner heads");
    if (full && (!p.name?.[0]?.text?.trim() || p.meta?.tag?.some((t: any) => t.code === "SUBSETTED")))
      throw Error("Expected full public Practitioner heads, not a projection");
    people.set(p.id, row);
  }
  return people;
}
const keys = (p: any) =>
  (p.identifier ?? [])
    .filter((i: any) => i.system === system)
    .map((i: any) =>
      typeof i.value === "string" && i.value.trim() ? sourceKey("confluence.hl7.org", i.value) : ""
    );
const inactive = (p: any) =>
  p.active === false &&
  !p._active &&
  !p.implicitRules &&
  !p.modifierExtension &&
  !p.extension?.some((e: any) => e.url === EXT.githubLogin);

export function profileNavigation(
  heads: Iterable<Head>,
  resolved: Review[],
  profiles: Target[],
  approvals: readonly Approval[],
  evidence: Evidence = {}
) {
  const credits = new Map<string, number>();
  const snapshot = practitioners(heads, !evidence.current, credits);
  const people = evidence.current ? practitioners(evidence.current, true) : snapshot;
  if (people !== snapshot) {
    if (people.size !== snapshot.size) throw Error("Public Practitioner set changed");
    for (const [id, row] of people) {
      const p = snapshot.get(id);
      if (!p || row.version !== p.version || JSON.parse(row.body).active !== JSON.parse(p.body).active)
        throw Error("Public Practitioner snapshot changed");
    }
  }
  const imported = practitioners(evidence.imported ?? [], true);
  const legacy = new Map<string, Set<string>>();
  const duplicate = new Set<string>();
  for (const rows of [imported, people])
    for (const [id, row] of rows) {
      const found = keys(JSON.parse(row.body));
      for (const key of found) {
        if (!key) continue;
        const ids = legacy.get(key) ?? new Set<string>();
        ids.add(id);
        legacy.set(key, ids);
        if (found.indexOf(key) !== found.lastIndexOf(key)) duplicate.add(key);
      }
    }
  const claimed = new Set(resolved.map((r) => r.target));
  const targets = new Map(profiles.map((p) => [p.id, p]));
  const matches = { missing: 0, duplicate: 0, ambiguous: 0, same: 0, distinct: 0, emptyPlaceholders: 0 };
  const candidates = new Map<string, { from: string; to: string; stamp: string; source: string; pages: number; fromPin: string; toPin: string }>();
  for (const r of resolved) {
    if (!r.target || !["linked", "new"].includes(r.status) || JSON.parse(r.source.key)[0] !== "confluence.hl7.org")
      continue;
    const ids = legacy.get(r.source.key);
    if (!ids) {
      matches.missing++;
      continue;
    }
    if (ids.size > 1) {
      matches.ambiguous++;
      continue;
    }
    if (duplicate.has(r.source.key)) {
      matches.duplicate++;
      continue;
    }
    const [from] = ids,
      to = r.target;
    const prior = people.get(from),
      target = people.get(to);
    const original = imported.get(from);
    if (!prior || !target) {
      matches.missing++;
      continue;
    }
    const p = JSON.parse(prior.body);
    const old = original && JSON.parse(original.body);
    if (
      [p, old].some((x) => x && keys(x).some((key: string) => key !== r.source.key)) ||
      (old && old.name[0].text !== p.name[0].text)
    ) {
      matches.ambiguous++;
      continue;
    }
    if (from === to) {
      matches.same++;
      continue;
    }
    matches.distinct++;
    const pages = credits.get(prior.key) ?? 0;
    if (!pages && /^unknown$/i.test(p.name[0].text.trim())) {
      matches.emptyPlaceholders++;
      continue;
    }
    if (
      !from.startsWith("cf-") ||
      claimed.has(from) ||
      targets.has(from) ||
      !targets.has(to) ||
      !inactive(p) ||
      (old && !inactive(old))
    )
      continue;
    if (candidates.has(from)) throw Error("Competing source decisions");
    const stamp = sha([
      "public-profile-navigation-v1",
      r.source.key,
      r.version,
      original?.version,
      original?.body,
      prior.version,
      prior.body,
      target.version,
      target.body,
      targets.get(to)!.contact,
    ]);
    candidates.set(from, { from, to, stamp, source: r.source.key, pages,
      fromPin: profilePin(prior.version, prior.body), toPin: profilePin(target.version, target.body) });
  }
  const redirects = new Map<string, string>(),
    checked = new Set<string>();
  for (const approval of approvals) {
    const { action, from, to, stamp, reason, reviewer } = approval;
    if (
      action !== "publish" ||
      !safe(from) ||
      !safe(to) ||
      from === to ||
      checked.has(from) ||
      !/^[0-9a-f]{64}$/.test(stamp) ||
      !reason?.trim() ||
      !reviewer?.trim()
    )
      throw Error("Invalid or conflicting public profile approval");
    checked.add(from);
    const current = candidates.get(from);
    // Hold, reopen, changed source, split or newer profile: fail closed
    // for that old ID until a new publication decision is supplied.
    if (current?.stamp === stamp && current.to === to) redirects.set(from, to);
  }
  return {
    redirects,
    matches,
    candidates: [...candidates.values()].sort((a, b) => a.from.localeCompare(b.from)),
    withheld: checked.size - redirects.size,
  };
}
