// Shared display evidence for scoped FHIR reads and preview Bundles. Never a credential or ballot grant.
const root = "https://stoke.exe.xyz/fhir/";
export const capacitySystem = root + "CodeSystem/membership-capacity";
export const listingLabel = root + "StructureDefinition/directory-organization-label";
export const membershipBasis = root + "StructureDefinition/membership-basis";
export const capacityNames = {
  individual: "Individual member",
  representative: "Member",
  "key-contact": "Key contact",
  "voting-representative": "Voting representative",
};
export type Capacity = keyof typeof capacityNames;
type Dates = { start?: string; end?: string };
export type ReportedMembership =
  | { issuer: string; individual: true; period?: Dates }
  | {
      issuer: string;
      organization: string;
      period?: Dates;
      roles: { kind: Exclude<Capacity, "individual">; period?: Dates }[];
    };

// The import supplies FHIR dates, sometimes only a year or a month. Use the
// whole reported interval for comparisons, without inventing display dates.
function boundary(value: string, end: boolean) {
  if (typeof value !== "string" || !/^\d{4}(-\d\d(-\d\d)?)?$/.test(value) || value.startsWith("0000")) return;
  const day = value + (value.length === 4 ? "-01-01" : value.length === 7 ? "-01" : "");
  const date = new Date(day + "T00:00:00Z");
  if (isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) return;
  const label = date.toLocaleDateString("en", {
    year: "numeric",
    month: value.length >= 7 ? "short" : undefined,
    day: value.length === 10 ? "numeric" : undefined,
    timeZone: "UTC",
  });
  if (end && value.length < 10)
    date.setUTCMonth(value.length === 4 ? 12 : date.getUTCMonth() + 1, 0);
  return { value, day: date.toISOString().slice(0, 10), label };
}

export function profileDates({ start, end }: Dates) {
  const from = start && boundary(start, false)?.label;
  const through = end && boundary(end, true)?.label;
  return from && through ? from + " – " + through :
    from ? "From " + from : through ? "Through " + through : "Dates not provided";
}

function period(resources: any[], day: string) {
  let from: ReturnType<typeof boundary>, through: ReturnType<typeof boundary>;
  for (const r of resources) {
    if (r.modifierExtension || r.implicitRules || r._implicitRules || r._active ||
        r.period?._start || r.period?._end || r.period?.modifierExtension ||
        (r.active !== undefined && typeof r.active !== "boolean")) return;
    const { start, end } = r.period ?? {};
    if (start !== undefined) {
      const lower = boundary(start, false);
      if (!lower) return;
      if (!from || lower.day > from.day) from = lower;
    }
    if (end !== undefined) {
      const upper = boundary(end, true);
      if (!upper) return;
      if (!through || upper.day < through.day) through = upper;
    }
  }
  if (from && through && from.day > through.day) return;
  const state = through && through.day < day ? "past" : resources.some(r => r.active === false) ? "inactive" :
    from && from.day > day ? "upcoming" : "reported";
  return { start: from?.value, end: through?.value, state } as const;
}

export const stateLabel = { reported: "", upcoming: "Upcoming", past: "Former", inactive: "Inactive" } as const;
export function officeTerm(role: any, today: string) {
  const term = period([role], today);
  if (!term) return;
  return {
    state: stateLabel[term.state],
    dates: profileDates(term),
    endMonth: term.end?.length === 7 ? term.end : undefined,
  };
}

// Display-only issuers are the legacy declaration format. If an issuer has
// an identity, require its readable Organization. A label on the Reference
// must never stand in for a missing, private or ambiguous resource.
function organizationName(ref: any, resources: Map<string, any>, issuer = false): string | undefined {
  if (!ref || ref.identifier || ref._reference || (ref.type && ref.type !== "Organization")) return;
  if (issuer && ref.reference === undefined)
    return typeof ref.display === "string" && ref.display.trim() ? ref.display : undefined;
  const org = resources.get(ref.reference);
  if (org?.resourceType !== "Organization" || org.modifierExtension || org.implicitRules || org._implicitRules ||
      org._active || (org.active !== undefined && org.active !== true) ||
      typeof org.name !== "string" || !org.name.trim()) return;
  return org.name;
}

export function profileMemberships(entries: any[], person: string, day: string) {
  const resources = new Map<string, any>();
  for (const { fullUrl, resource } of entries) {
    if (!fullUrl) continue;
    // A paged _include may repeat an Organization. Fail closed on divergent
    // copies rather than taking whichever page happened to arrive last.
    if (resources.has(fullUrl) && JSON.stringify(resources.get(fullUrl)) !== JSON.stringify(resource))
      resources.set(fullUrl, null);
    else resources.set(fullUrl, resource);
  }
  const reported = (r: any) => r?.meta?.tag?.some((t: any) =>
    t.system === capacitySystem && t.code === "self-reported");
  return entries
    .flatMap(({ resource: r, fullUrl }) => {
      if ((fullUrl && resources.get(fullUrl) !== r) || r?.resourceType !== "PractitionerRole" || r.practitioner?.reference !== person || !reported(r) ||
          r.code?.length !== 1 || r.code[0].coding?.length !== 1 || r.code[0].coding[0].system !== capacitySystem) return [];
      const kind: Capacity = r.code[0].coding[0].code;
      if (!Object.hasOwn(capacityNames, kind)) return [];
      const bases = r.extension?.filter((e: any) => e.url === membershipBasis) ?? [];
      const individual = kind === "individual";
      const basisRef = bases[0]?.valueReference;
      const basis = resources.get(basisRef?.reference);
      const via = individual ? undefined : organizationName(r.organization, resources);
      if (individual) {
        if (bases.length) return [];
      } else if (
        !via || bases.length !== 1 || !reported(basis) || basis.resourceType !== "OrganizationAffiliation" ||
        basisRef.identifier || (basisRef.type && basisRef.type !== "OrganizationAffiliation") ||
        basis.code?.length !== 1 || basis.code[0].text !== "Member organization" || basis.code[0].coding ||
        basis.participatingOrganization?.reference !== r.organization.reference ||
        basis.participatingOrganization.identifier ||
        (basis.participatingOrganization.type && basis.participatingOrganization.type !== "Organization")
      ) return [];
      const issuer = organizationName((individual ? r : basis).organization, resources, true);
      if (!issuer) return [];
      const term = period(individual ? [r] : [r, basis], day);
      return term ? [{ issuer, via, title: capacityNames[kind], ...term }] : [];
    })
    .sort((a, b) => {
      const priority = { reported: 0, upcoming: 1, past: 2, inactive: 2 };
      return priority[a.state] - priority[b.state] || (b.start || "").localeCompare(a.start || "");
    });
}

// The organization is the label supplied by the directory. A listing does
// not establish employment, individual membership or voting eligibility.
export function profileListing(r: any, person: string) {
  if (r?.resourceType !== "List" || r.mode !== "snapshot" || r.status !== "current" ||
    r.title !== "Membership directory" || r.modifierExtension || r.implicitRules ||
    r.source?.reference || typeof r.source?.display !== "string" || !r.source.display.trim()) return;
  const entries = r.entry?.filter((e: any) => e.item?.reference === person && !e.deleted && !e.modifierExtension);
  if (entries?.length !== 1) return;
  const labels = entries[0].extension?.filter((e: any) => e.url === listingLabel) ?? [];
  if (labels.length > 1 || (labels.length && typeof labels[0].valueString !== "string")) return;
  return { issuer: r.source.display as string, label: labels[0]?.valueString as string | undefined };
}
