import { createHash } from "node:crypto";
import type { Data } from "../../client/communityDirectory";
import { listingLabel } from "../profileMembership";
import { contact, months, source, termNote } from "./directoryRead";
export { directoryData, directoryContacts } from "./directoryRead";

const id = (kind: string, ...parts: string[]) =>
  "dir-" + kind + "-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

function officePeriod(term: string) {
  if (!term) return {};
  const match = /^(?:Term ends )?(\w{3}) ([1-9]\d{3})(?: (\(.+\)))?$/.exec(term);
  if (!match || !months.includes(match[1])) throw Error("Unexpected directory term");
  return {
    period: { end: match[2] + "-" + String(months.indexOf(match[1]) + 1).padStart(2, "0") },
    ...(match[3] && { extension: [{ url: termNote, valueString: match[3] }] }),
  };
}

// These are observations, never authority grants. The caller installs them
// in the protected directory scope. Only reviewed bindings can attach an
// observation to an existing Practitioner. Source IDs stay in the importer.
export function directoryResources(data: Data, publicIds: ReadonlySet<string>): any[] {
  const resources: any[] = [];
  const emit = (resourceType: string, id: string, body: object) => {
    resources.push({ resourceType, id, meta: { tag: [{ ...source }] }, ...body });
    return resourceType + "/" + id;
  };
  const people = new Map<string, string>();
  const names = new Map<string, string>();
  for (const row of [...data.entries.filter(e => e.kind === "Person"), ...data.roles]) {
    if (!row.id || !row.name.trim()) throw Error("Missing directory person");
    if (!names.has(row.id)) names.set(row.id, row.name);
    if (!row.profile) continue;
    if (!publicIds.has(row.profile) || (people.has(row.id) && people.get(row.id) !== row.profile))
      throw Error("Missing or conflicting reviewed Practitioner");
    people.set(row.id, row.profile);
  }
  for (const [key, name] of names) {
    if (people.has(key)) continue;
    const profile = id("person", key);
    if (publicIds.has(profile)) throw Error("Directory Practitioner already exists");
    emit("Practitioner", profile, { active: false, name: [{ text: name }] });
    people.set(key, profile);
  }

  // A repeated directory key can carry distinct organization labels and
  // contact points. Keep each listing without implying an employment term.
  const organizations = new Set<string>();
  const occurrences = new Map<string, number>();
  for (const row of data.entries) {
    if (!row.id || !row.affiliate.trim()) throw Error("Missing directory listing source");
    const extension: any[] = [];
    let reference: string;
    if (row.kind === "Organization" && row.org.trim()) {
      const org = id("org", row.id, row.affiliate, row.org);
      if (!organizations.has(org)) emit("Organization", org, { name: row.org });
      organizations.add(org);
      reference = "Organization/" + org;
    } else if (row.kind === "Person") {
      reference = "Practitioner/" + people.get(row.id);
      if (row.org) extension.push({ url: listingLabel, valueString: row.org });
    } else throw Error("Invalid directory listing");
    for (const system of ["email", "phone"] as const) {
      const value = row[system];
      if (value?.trim()) extension.push({ url: contact, valueContactPoint: { system, value } });
    }
    const key = id("list", row.kind, row.id, row.affiliate, row.org);
    const n = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, n);
    emit("List", n === 1 ? key : key + "-" + n, {
      status: "current", mode: "snapshot", title: "Membership directory", source: { display: row.affiliate },
      entry: [{ item: { reference, ...(row.name && { display: row.name }) }, ...(extension.length && { extension }) }],
    });
  }
  for (const row of data.roles) {
    if (!row.unit.trim() || !row.role.trim()) throw Error("Missing office or unit");
    emit("PractitionerRole", id("office", row.id, row.unit, row.role, row.term), {
      practitioner: { reference: "Practitioner/" + people.get(row.id), display: row.name },
      organization: { display: row.unit }, code: [{ text: row.role }], ...officePeriod(row.term),
    });
  }
  return resources;
}
