// Encrypt the audience-specific directory, including only the selected contact
// values or presence markers. The original snapshot never leaves the builder.
import { displayData } from "../src/demoDirectory";
import { reviewedProfiles } from "../src/demoProfiles";
import { Database } from "bun:sqlite";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import type { buildProfiles } from "./leader-profiles";
import assert from "node:assert/strict";

// The same person can occur in several listings, a board profile and one
// or more committee rosters. Input order and audience must not change the
// join key used by the offline FHIR import.
function directoryKey(id: unknown) {
  assert((typeof id === "string" && id.trim()) || Number.isSafeInteger(id), "Missing directory key");
  return createHash("sha256").update("stoke-directory\0" + String(id)).digest("hex");
}

// Use the reviewed directory join, never a shared name, employer or mailbox.
// Update a copy of the selected profile so neither audience mutates shared data.
export function addDirectoryContacts(
  bundle: any,
  id: string,
  entries: Record<string, unknown>[]
) {
  const person = bundle.entry?.find(
    (e: any) =>
      e.resource?.resourceType === "Practitioner" && e.resource.id === id
  )?.resource;
  if (!person) return;
  for (const row of entries) {
    if (row.kind !== "Person" || row.profile !== id) continue;
    for (const system of ["email", "phone"]) {
      const value = row[system];
      if (typeof value !== "string" || !value.trim()) continue;
      const points = (person.telecom ??= []);
      if (!points.some((p: any) => p.system === system && p.value === value))
        points.push({ system, value });
    }
  }
}

type Mode = "redact" | "include";
export type DirectoryContacts = { email: Mode; phone: Mode };
export function contactPolicy(
  audience: "public" | "tailnet",
  fields: Record<string, string>
): DirectoryContacts {
  assert(
    fields &&
      Object.keys(fields).sort().join() === "email,phone" &&
      Object.values(fields).every((v) => v === "redact" || v === "include"),
    "Set both directory contact fields explicitly"
  );
  assert(
    audience === "tailnet" ||
      Object.values(fields).every((v) => v === "redact"),
    "The public identity picker cannot authenticate directory readers"
  );
  return fields as DirectoryContacts;
}

export function exportDirectory(
  dbPath: string,
  output: string,
  audience: "public" | "tailnet",
  projection?: { people: ReturnType<typeof buildProfiles>; accounts: string[]; redirects?: ReadonlyMap<string,string> },
  fields: DirectoryContacts = audience === "tailnet"
    ? { email: "include", phone: "include" }
    : { email: "redact", phone: "redact" }
) {
  const tailnet = audience === "tailnet";
  contactPolicy(audience, fields);
  const contact = (raw: unknown, mode: Mode) => {
    const value = typeof raw === "string" && raw.trim();
    return value ? (mode === "include" ? value : "REDACTED") : undefined;
  };
  const db = new Database(dbPath, { readonly: true });
  const { entries, roles, contacts } = db.transaction(() => ({
    entries: db
      .query(
        `select position,kind,affiliate_name affiliate,organization_label org,
    case when kind='Person' then trim(coalesce(given_name,'')||' '||coalesce(family_name,'')) end name,
    source_id id from directory_entries order by organization_label, family_name`
      )
      .all(),
    roles: db
      .query(
        `select contact_id id,display name, name unit,role,term_end term
    from directory_roles join directory_units on unit_path=path order by unit,role,display`
      )
      .all(),
    contacts: db
      .query("select position,email,phone from directory_contacts")
      .all() as {
      position: number;
      email: string | null;
      phone: string | null;
    }[],
  }))();
  db.close();
  // A repeated person ID can have distinct contacts at different organizations.
  const byPosition = new Map(contacts.map((row) => [row.position, row]));
  assert(
    entries.length && roles.length && byPosition.size === contacts.length,
    "Incomplete directory"
  );
  const points = (entries as { position: number }[]).map(({ position }) => {
    const row = byPosition.get(position);
    assert(
      row && Number.isSafeInteger(position),
      "Missing or repeated contact position"
    );
    byPosition.delete(position);
    return {
      position,
      email: contact(row.email, fields.email),
      phone: contact(row.phone, fields.phone),
    };
  });
  assert(!byPosition.size, "Unexpected contacts");
  const profiles =
    projection &&
    reviewedProfiles(projection.people.index, projection.accounts, projection.redirects);
  const known = new Set<string>();
  for (const row of [...entries, ...roles] as { kind?: string; id: string }[]) {
    if (row.kind === "Person" || !row.kind) known.add(String(row.id));
    row.id = directoryKey(row.id);
  }
  for (const p of profiles ?? []) {
    if (!p.board && !known.has(p.contact))
      throw Error("Profile missing from directory");
    p.contact = directoryKey(p.contact);
  }
  const key = randomBytes(32),
    iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const payload = Buffer.concat([
    iv,
    cipher.update(JSON.stringify({ entries, roles, points })),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  mkdirSync(output, { mode: 0o700 });
  const snapshot = tailnet ? resolve(output, "directory") : output;
  if (tailnet) mkdirSync(snapshot, { mode: 0o700 });
  writeFileSync(resolve(snapshot, "directory.bin"), payload);
  writeFileSync(resolve(snapshot, "key"), key.toString("hex"));
  if (profiles && projection) {
    const folder = resolve(output, "profiles");
    mkdirSync(folder, { mode: 0o700 });
    const bundles = tailnet
      ? projection.people.profiles
      : projection.people.shared;
    const visible = displayData(
      { entries: entries as Record<string, unknown>[], roles: [] },
      new Map(
        points.map(({ position, email, phone }) => [position, { email, phone }])
      ),
      profiles
    );
    for (const profile of profiles) {
      const bundle = structuredClone(bundles.get(profile.id));
      assert(bundle, "Missing reviewed profile");
      addDirectoryContacts(bundle, profile.id, visible.entries);
      writeFileSync(
        resolve(folder, profile.id + ".json"),
        JSON.stringify(bundle),
        { flag: "wx", mode: 0o600 }
      );
    }
    writeFileSync(resolve(folder, "_index.json"), JSON.stringify(profiles), {
      flag: "wx",
      mode: 0o600,
    });
  }
  return {
    display: displayData(
      {
        entries: entries as Record<string, unknown>[],
        roles: roles as Record<string, unknown>[],
      },
      undefined,
      profiles
    ),
    contactCounts: {
      email: points.filter((p) => p.email).length,
      phone: points.filter((p) => p.phone).length,
    },
    entries: entries.length,
    roles: roles.length,
    profiles: profiles?.length ?? 0,
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const [dbPath, output, option, ...more] = process.argv.slice(2);
  assert(
    dbPath && output && (!option || option === "--tailnet") && !more.length,
    "For a linked site use scripts/community-build.ts. Directory only accepts community.db, new output and optional --tailnet"
  );
  const { entries, roles } = exportDirectory(
    dbPath,
    output,
    option ? "tailnet" : "public"
  );
  console.log({ entries, roles });
}
