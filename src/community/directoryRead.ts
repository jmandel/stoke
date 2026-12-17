import type { Data, Listing, Role } from "../../client/communityDirectory";
import { NS } from "../model";
import { profileDestination } from "../personLinks";
import { listingLabel, profileListing } from "../profileMembership";

export const source = { system: NS + "/CodeSystem/community-source", code: "directory-reported" };
export const contact = NS + "/StructureDefinition/directory-contact";
export const termNote = NS + "/StructureDefinition/directory-term-note";
export const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
export function directoryContacts(list: any) {
  const result: Pick<Listing, "email" | "phone"> = {};
  for (const ext of list.entry?.[0]?.extension ?? []) {
    if (ext.url !== contact) continue;
    const { system, value } = ext.valueContactPoint ?? {};
    if ((system === "email" || system === "phone") && typeof value === "string" && value.trim())
      result[system as "email" | "phone"] = value;
  }
  return result;
}

// Feed this only current FHIR heads visible to the caller. A missing
// Practitioner or Organization never falls back to a reference display.
export function directoryData(resources: Iterable<any>): Data {
  const entries: Listing[] = [], roles: Role[] = [], redirects: [string, string][] = [];
  const byRef = new Map<string, any>();
  for (const r of resources) {
    if (r.modifierExtension || r.implicitRules) continue;
    byRef.set(r.resourceType + "/" + r.id, r);
  }
  for (const r of byRef.values()) {
    if (r.resourceType === "Practitioner" && r.id.startsWith("cf-")) {
      const destination = r.extension?.find((e: any) => e.url === profileDestination)?.valueReference?.reference;
      const target = byRef.get(destination);
      if (target?.resourceType === "Practitioner" && target !== r) redirects.push([r.id, target.id]);
    }
    if (!r.meta?.tag?.some((tag: any) => tag.system === source.system && tag.code === source.code)) continue;
    if (r.resourceType === "List" && r.entry?.length === 1) {
      const ref = r.entry[0].item?.reference, owner = byRef.get(ref);
      const listing = profileListing(r, ref);
      if (!listing || !owner) continue;
      const base = { affiliate: listing.issuer, ...directoryContacts(r) };
      if (owner.resourceType === "Organization" && owner.name)
        entries.push({ ...base, kind: "Organization", name: "", org: owner.name, id: r.id });
      if (owner.resourceType === "Practitioner" && owner.name?.[0]?.text)
        entries.push({ ...base, kind: "Person", name: owner.name[0].text,
          profile: owner.id, id: owner.id, org: listing.label ?? "" });
    } else if (r.resourceType === "PractitionerRole" && !r.organization?.reference &&
        r.code?.length === 1 && !r.code[0].coding && r.active !== false) {
      const owner = byRef.get(r.practitioner?.reference);
      if (owner?.resourceType !== "Practitioner" || !owner.name?.[0]?.text) continue;
      const end = r.period?.end;
      const note = r.extension?.find((e: any) => e.url === termNote)?.valueString;
      const term = end ? months[Number(end.slice(5, 7)) - 1] + " " + end.slice(0, 4) + (note ? " " + note : "") : "";
      if (r.organization?.display && r.code[0].text) roles.push({
        name: owner.name[0].text, profile: owner.id, id: owner.id, unit: r.organization.display,
        role: r.code[0].text, term,
      });
    }
  }
  return { entries, roles, ...(redirects.length && { redirects }) };
}
