import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SQL } from "bun";
import { profileDestination } from "../personLinks";
import { profileRedirects, type Profile } from "../demoProfiles";

export type Approval = { from: string; to: string; stamp: string; action: "publish"; reviewer: string; reason: string };
type Candidate = Pick<Approval, "from" | "to" | "stamp"> & { fromPin: string; toPin: string };
export type Navigation = { eligible: Map<string, Candidate>; approved: Map<string, Approval> };

// Pin the operator's full public heads to the corresponding native records,
// independent of JSON key order or server-assigned revision timestamps.
// This additional check does not change existing import approval stamps.
export function profilePin(version: number, body: string) {
  const resource = JSON.parse(body);
  if (resource.meta) {
    delete resource.meta.versionId;
    delete resource.meta.lastUpdated;
    if (!Object.keys(resource.meta).length) delete resource.meta;
  }
  const canonical = JSON.stringify([version, resource], (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash("sha256").update(canonical).digest("hex");
}

export function navigationInputs(candidates: Candidate[], approvals: readonly Approval[], profiles: Pick<Profile,"id" | "redirectFrom">[]): Navigation {
  const invalid = () => Error("Review the profile navigation inputs and installed profile index");
  const eligible = new Map<string, Candidate>(), approved = new Map<string, Approval>();
  const targets = new Set(profiles.map(profile => profile.id));
  const installed = profileRedirects(profiles);
  const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  const pair = ({ from, to, stamp }: Candidate | Approval) =>
    typeof from === "string" && /^cf-[a-zA-Z0-9.-]{1,61}$/.test(from) &&
    typeof to === "string" && /^[a-zA-Z0-9.-]{1,64}$/.test(to) &&
    ![".", "..", from].includes(to) && hash(stamp);
  if (!Array.isArray(candidates) || !Array.isArray(approvals) || targets.size !== profiles.length) throw invalid();
  for (const row of candidates) {
    const { from, to, stamp, fromPin, toPin } = row;
    if (!pair(row) || !hash(fromPin) || !hash(toPin) || eligible.has(from) || targets.has(from) || !targets.has(to))
      throw invalid();
    // The service never needs the source key or any private contact data.
    eligible.set(from, { from, to, stamp, fromPin, toPin });
  }
  for (const row of approvals) {
    if (!pair(row) || row.action !== "publish" || !row.reviewer?.trim() || !row.reason?.trim() ||
        approved.has(row.from)) throw invalid();
    approved.set(row.from, row);
    const candidate = eligible.get(row.from);
    if (candidate && candidate.stamp === row.stamp && candidate.to === row.to) {
      if (installed.get(row.from) !== row.to) throw invalid();
      installed.delete(row.from);
    }
  }
  if (installed.size) throw invalid();
  return { eligible, approved };
}

// Only the optional private reconciliation workspace loads the two review files.
// Check those proposed links against the redirects actually installed in FHIR.
export async function installedNavigation(db: SQL) {
  const env = process.env;
  const candidates = env.STOKE_PROFILE_LINK_CANDIDATES;
  const approvals = env.STOKE_PROFILE_LINK_APPROVALS;
  if (!candidates && !approvals) return;
  if (!candidates || !approvals) throw Error("Incomplete profile navigation configuration");
  return checkInstalledNavigation(db, JSON.parse(readFileSync(candidates, "utf8")),
    JSON.parse(readFileSync(approvals, "utf8")));
}

export async function checkInstalledNavigation(db: SQL, proposed: Candidate[], approvals: readonly Approval[]) {
  const targets = new Set(proposed.map(row => row.to));
  const installed = new Set<string>();
  const redirects = new Map<string, string[]>();
  for (const row of await db`select v.body from resource r join revision v
    on r.key=v.key and r.current_version=v.version
    where r.scope='public' and r.kind='Practitioner' and not r.deleted`) {
    const person = JSON.parse(row.body);
    installed.add(person.id);
    for (const link of person.extension ?? []) {
      if (link.url !== profileDestination) continue;
      const id = /^Practitioner\/([a-zA-Z0-9.-]{1,64})$/.exec(link.valueReference?.reference)?.[1];
      if (!id || !targets.has(id)) throw Error("Review the installed profile destination");
      redirects.set(id, [...(redirects.get(id) ?? []), person.id]);
    }
  }
  return navigationInputs(proposed, approvals,
    [...targets].filter(id => installed.has(id)).map(id => ({ id, redirectFrom: redirects.get(id) })));
}
