// Project the audience-specific directory directly in memory from community.db,
// applying site contact redaction from deploy/ingestion.json. Never writes
// encrypted directory.bin, key, or intermediate profiles/*.json files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { displayData } from "../src/demoDirectory";
import { reviewedProfiles, type Profile } from "../src/demoProfiles";
import {
  REDACTED,
  contactPolicy,
  type Audience,
  type ContactMode,
  type DirectoryContacts,
} from "../src/port/sitePolicy";
import type { buildProfiles } from "./leader-profiles";

export { contactPolicy, type DirectoryContacts };

// The same person can occur in several listings, a board profile and one
// or more committee rosters. Input order and audience must not change the
// join key used by the offline FHIR import.
export function directoryKey(id: unknown) {
  assert((typeof id === "string" && id.trim()) || Number.isSafeInteger(id), "Missing directory key");
  return createHash("sha256").update("stoke-directory\0" + String(id)).digest("hex");
}

// Use the reviewed directory join, never a shared name, employer or mailbox.
// Update a copy of the selected profile so neither audience mutates shared data.
export function addDirectoryContacts(bundle: any, id: string, entries: Record<string, unknown>[]) {
  const person = bundle.entry?.find(
    (e: any) => e.resource?.resourceType === "Practitioner" && e.resource.id === id,
  )?.resource;
  if (!person) return;
  for (const row of entries) {
    if (row.kind !== "Person" || row.profile !== id) continue;
    for (const system of ["email", "phone"]) {
      const value = row[system];
      if (typeof value !== "string" || !value.trim()) continue;
      const points = (person.telecom ??= []);
      if (!points.some((p: any) => p.system === system && p.value === value)) points.push({ system, value });
    }
  }
}

export type SiteDirectoryData = {
  directory: ReturnType<typeof displayData>;
  display: ReturnType<typeof displayData>;
  profiles: Profile[];
  bundles: Map<string, any>;
  contactCounts: { email: number; phone: number };
  entries: number;
  roles: number;
};

export function projectDirectory(
  dbPath: string,
  audience: Audience,
  projection?: {
    people: ReturnType<typeof buildProfiles>;
    accounts: string[];
    redirects?: ReadonlyMap<string, string>;
  },
  fields: DirectoryContacts = audience === "tailnet"
    ? { email: "include", phone: "include" }
    : { email: "redact", phone: "redact" },
): SiteDirectoryData {
  const tailnet = audience === "tailnet";
  contactPolicy(audience, fields);
  const contact = (raw: unknown, mode: ContactMode) => {
    const value = typeof raw === "string" && raw.trim();
    return value ? (mode === "include" ? value : REDACTED) : undefined;
  };
  const db = new Database(dbPath, { readonly: true });
  const { entries, roles, contacts } = db.transaction(() => ({
    entries: db
      .query(
        `select position,kind,affiliate_name affiliate,organization_label org,
    case when kind='Person' then trim(coalesce(given_name,'')||' '||coalesce(family_name,'')) end name,
    source_id id from directory_entries order by organization_label, family_name`,
      )
      .all(),
    roles: db
      .query(
        `select contact_id id,display name, name unit,role,term_end term
    from directory_roles join directory_units on unit_path=path order by unit,role,display`,
      )
      .all(),
    contacts: db.query("select position,email,phone from directory_contacts").all() as {
      position: number;
      email: string | null;
      phone: string | null;
    }[],
  }))();
  db.close();
  // A repeated person ID can have distinct contacts at different organizations.
  const byPosition = new Map(contacts.map((row) => [row.position, row]));
  assert(entries.length && roles.length && byPosition.size === contacts.length, "Incomplete directory");
  const contactMap = new Map<number, { email?: string; phone?: string }>();
  let emailCount = 0;
  let phoneCount = 0;
  for (const { position } of entries as { position: number }[]) {
    const row = byPosition.get(position);
    assert(row && Number.isSafeInteger(position), "Missing or repeated contact position");
    byPosition.delete(position);
    const email = contact(row.email, fields.email);
    const phone = contact(row.phone, fields.phone);
    if (email) emailCount++;
    if (phone) phoneCount++;
    contactMap.set(position, { email, phone });
  }
  assert(!byPosition.size, "Unexpected contacts");
  const profiles = projection ? reviewedProfiles(projection.people.index, projection.accounts, projection.redirects) : [];
  const known = new Set<string>();
  for (const row of [...entries, ...roles] as { kind?: string; id: string }[]) {
    if (row.kind === "Person" || !row.kind) known.add(String(row.id));
    row.id = directoryKey(row.id);
  }
  for (const p of profiles) {
    if (!p.board && !known.has(p.contact)) throw Error("Profile missing from directory");
    p.contact = directoryKey(p.contact);
  }
  const directory = displayData(
    { entries: entries as Record<string, unknown>[], roles: roles as Record<string, unknown>[] },
    contactMap,
    profiles,
    true,
  );
  const display = displayData(
    { entries: entries as Record<string, unknown>[], roles: roles as Record<string, unknown>[] },
    undefined,
    profiles,
  );
  const bundles = new Map<string, any>();
  if (projection) {
    const sourceBundles = tailnet ? projection.people.profiles : projection.people.shared;
    const visible = displayData({ entries: entries as Record<string, unknown>[], roles: [] }, contactMap, profiles);
    for (const profile of profiles) {
      const bundle = structuredClone(sourceBundles.get(profile.id));
      assert(bundle, "Missing reviewed profile");
      addDirectoryContacts(bundle, profile.id, visible.entries);
      bundles.set(profile.id, bundle);
    }
  }
  return {
    directory,
    display,
    profiles,
    bundles,
    contactCounts: { email: emailCount, phone: phoneCount },
    entries: entries.length,
    roles: roles.length,
  };
}
