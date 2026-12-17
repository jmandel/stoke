import { capacityNames, capacitySystem, membershipBasis, officeTerm, profileListing, profileMemberships } from "../src/profileMembership";
import { NS } from "../src/model";
import { all, ApiError } from "./api";
import type { personDetails } from "./profileDetails";

const source = NS + "/CodeSystem/community-source";
const listing = "directory-reported";
const fhirId = /^[a-zA-Z0-9.-]{1,64}$/;

// Accept only the display-only office shape from the Community importer.
// Both endpoints must come from the caller's read. A role's display text
// cannot substitute for a missing or inaccessible Organization.
export function recordedRoles(resources: any[], id: string, today: string) {
  const organizations = new Map<string, string>();
  for (const org of resources) {
    if (org?.resourceType === "Organization" && org.active !== false && !org.modifierExtension &&
        !org.implicitRules && typeof org.id === "string" && fhirId.test(org.id) &&
        typeof org.name === "string" && org.name.trim())
      organizations.set("Organization/" + org.id, org.name);
  }
  return resources.flatMap(role => {
    if (role?.resourceType !== "PractitionerRole" ||
        role.modifierExtension || role.implicitRules || typeof role.id !== "string" || !fhirId.test(role.id) ||
        role.practitioner?.reference !== "Practitioner/" + id ||
        !role.meta?.tag?.some((t: any) => t.system === source && t.code === listing) ||
        role.code?.length !== 1 || role.code[0].coding) return [];
    const title = role.code[0].text;
    const ref = role.organization?.reference;
    const unit = organizations.get(ref);
    if (typeof title !== "string" || !title.trim() || !unit) return [];
    const term = officeTerm(role, today);
    if (!term) return [];
    return [{ id: role.id as string, unitId: (ref as string).slice("Organization/".length), unit, title, ...term }];
  }).sort((a, b) => Number(!!a.state) - Number(!!b.state) || a.unit.localeCompare(b.unit));
}

// Combine two authorized reads of the same person for display only. A roster
// label has no unit ID, so keep ambiguous, undated and independent terms apart.
type Appointment = NonNullable<ReturnType<typeof personDetails>>["roles"][number] & { id?: string; unitId?: string };
export function profileOffices(
  recorded: ReturnType<typeof recordedRoles>,
  roster: NonNullable<ReturnType<typeof personDetails>>["roles"],
): Appointment[] {
  const matched = new Set<number>();
  const directory = recorded.map(role => {
    const sameTerm = (other: { unit: string; title: string; endMonth?: string }) =>
      role.unit === other.unit && role.title === other.title && role.endMonth === other.endMonth;
    const index = roster.findIndex(sameTerm);
    const source = roster[index]?.source;
    const unique = role.endMonth && source &&
      /^https:\/\/www\.hl7\.org\/Special\/committees\/[\w-]+\/leadership\.cfm$/i.test(source) &&
      roster.filter(sameTerm).length === 1 && recorded.filter(sameTerm).length === 1 &&
      !recorded.some(r => r.unit === role.unit && r.unitId !== role.unitId) &&
      !roster.some(r => r.unit === role.unit && r.source !== source);
    if (unique) matched.add(index);
    const state = role.state || (unique ? roster[index].state : "");
    return { ...role, state, source: unique ? source : undefined };
  });
  return [...directory, ...roster.filter((_, i) => !matched.has(i))];
}

// One timeline for the two authorized sources. Keep independent appointments
// and memberships, even when an organization has several concurrent roles.
type Details = ReturnType<typeof personDetails>;
type Recorded = Awaited<ReturnType<typeof loadRecordedRoles>>;
export function profileFacts(recorded?: Recorded, details?: Details | null) {
  const appointments = profileOffices(recorded?.offices ?? [], [
    ...(details?.roles ?? []), ...(details?.affiliations ?? []),
  ]);
  const priority = { "": 0, Upcoming: 1, Former: 2, Inactive: 2 };
  appointments.sort((a, b) => priority[a.state] - priority[b.state] ||
    Number(b.unit.startsWith("Board of Directors")) - Number(a.unit.startsWith("Board of Directors")));
  const offices = appointments.filter(o => o.title !== "Affiliation");
  const first = offices.find(o => !o.state && !offices.some(other =>
    other.state && other.unit === o.unit && other.title === o.title &&
    (o.dates === other.dates || (o.endMonth && o.endMonth === other.endMonth))));
  // A snapshot carries no stable role ID. Never combine its historical
  // self-reports with a native steward's corrections.
  const memberships = recorded?.memberships ?? details?.memberships ?? [];
  const affiliations = appointments.filter(o => o.title === "Affiliation");
  return { offices, first, affiliations, memberships };
}

type Search = (path: string, signal: AbortSignal) => Promise<any[]>;
const reported = capacitySystem + "|self-reported";
function declared(r: any) {
  return r?.meta?.tag?.some((t: any) => t.system === capacitySystem && t.code === "self-reported");
}

// Only a locally referenced, readable membership can substantiate a holder.
// Never fetch an arbitrary URI from an extension or use its display instead.
async function readMemberships(resources: any[], include: (person: string) => boolean, day: string,
  signal: AbortSignal, search: Search, organizationalOnly = false) {
  const valid = (r: any) => typeof r?.id === "string" && fhirId.test(r.id) &&
    !r.modifierExtension && !r.implicitRules;
  const claims = resources.filter(r => r?.resourceType === "PractitionerRole" && valid(r) && declared(r) &&
    include(r.practitioner?.reference) && r.code?.length === 1 && r.code[0].coding?.length === 1 &&
    r.code[0].coding[0].system === capacitySystem && Object.hasOwn(capacityNames, r.code[0].coding[0].code));
  const ids = new Set<string>();
  const accepted = claims.filter(r => {
    const basis = r.extension?.filter((e: any) => e.url === membershipBasis) ?? [];
    if (r.code[0].coding[0].code === "individual") return !organizationalOnly && !basis.length;
    const match = /^OrganizationAffiliation\/([a-zA-Z0-9.-]{1,64})$/.exec(basis[0]?.valueReference?.reference);
    if (!match || basis.length !== 1 || !/^Organization\/[a-zA-Z0-9.-]{1,64}$/.test(r.organization?.reference)) return false;
    ids.add(match[1]);
    return true;
  });
  const entries = [...accepted, ...resources.filter(r => r?.resourceType === "Organization" && valid(r))];
  const pending = [...ids];
  while (pending.length) {
    const batch = pending.splice(0, 50);
    const query = new URLSearchParams({
      _id: batch.join(","), _tag: reported, _count: "50",
      _elements: "id,active,implicitRules,organization,participatingOrganization,period,code",
    });
    const bases = await search("OrganizationAffiliation?" + query, signal).catch(e => {
      // A denied relationship cannot substantiate a membership. An expired
      // login invalidates the entire profile read.
      if (e instanceof ApiError && [403, 404].includes(e.status)) return [];
      throw e;
    });
    entries.push(...bases.filter(r => r?.resourceType === "OrganizationAffiliation" && valid(r) &&
      batch.includes(r.id) && declared(r) &&
      r.code?.length === 1 && r.code[0].text === "Member organization"));
  }
  // A holder's Organization is the member. Its granting body, when
  // referenced, is one hop beyond the affiliation. Fetch only missing
  // local issuers under the same caller, never a reference supplied URL.
  const organizations = new Set(entries.filter(r => r.resourceType === "Organization").map(r => r.id));
  const issuers = [...new Set(entries.flatMap(r => {
    if (r.resourceType !== "OrganizationAffiliation") return [];
    const id = /^Organization\/([a-zA-Z0-9.-]{1,64})$/.exec(r.organization?.reference)?.[1];
    return id && !organizations.has(id) ? [id] : [];
  }))];
  while (issuers.length) {
    const batch = issuers.splice(0, 50);
    const query = new URLSearchParams({ _id: batch.join(","), _elements: "id,active,implicitRules,name", _count: "50" });
    const rows = await search("Organization?" + query, signal).catch(e => {
      if (e instanceof ApiError && [403, 404].includes(e.status)) return [];
      throw e;
    });
    entries.push(...rows.filter(r => r?.resourceType === "Organization" && valid(r) && batch.includes(r.id)));
  }
  // Resolve shared bases once, then pass just each holder's reachable
  // resources to the same validator used by the profile. Keep repeated
  // copies so conflicting versions across pages still fail closed.
  const byRef = new Map<string, any[]>(), holders = new Map<string, Set<string>>();
  for (const resource of entries) {
    const fullUrl = resource.resourceType + "/" + resource.id;
    if (!byRef.has(fullUrl)) byRef.set(fullUrl, []);
    byRef.get(fullUrl)!.push({ resource, fullUrl });
    if (resource.resourceType !== "PractitionerRole") continue;
    const person = resource.practitioner.reference;
    if (!holders.has(person)) holders.set(person, new Set());
    const refs = holders.get(person)!;
    refs.add(fullUrl);
    refs.add(resource.organization?.reference);
    refs.add(resource.extension?.find((e: any) => e.url === membershipBasis)?.valueReference?.reference);
  }
  const result = new Map<string, ReturnType<typeof profileMemberships>>();
  for (const [person, refs] of holders) {
    for (const ref of refs) {
      const basis = byRef.get(ref)?.[0]?.resource;
      if (basis?.resourceType === "OrganizationAffiliation") refs.add(basis.organization?.reference);
    }
    const rows = profileMemberships([...refs].flatMap(ref => byRef.get(ref) ?? []), person, day);
    if (rows.length) result.set(person.slice("Practitioner/".length), rows);
  }
  return result;
}

function rolesQuery(person?: string) {
  const query = new URLSearchParams({
    ...(person ? { practitioner: person } : {}),
    _tag: person ? source + "|" + listing + "," + reported : reported,
    _include: "PractitionerRole:organization",
    _elements: "id,active,implicitRules,PractitionerRole.practitioner,PractitionerRole.organization,PractitionerRole.code,PractitionerRole.period,PractitionerRole.extension,Organization.name",
    _count: "100",
  });
  return "PractitionerRole?" + query;
}

export async function loadRepresentation(signal: AbortSignal, search: Search = all) {
  const resources = await search(rolesQuery(), signal);
  return readMemberships(resources, ref => /^Practitioner\/[a-zA-Z0-9.-]{1,64}$/.test(ref),
    new Date().toISOString().slice(0, 10), signal, search, true);
}

export async function loadRecordedRoles(id: string, signal: AbortSignal, search: Search = all) {
  const empty = { offices: [], memberships: [] };
  if (!fhirId.test(id)) return empty;
  const person = "Practitioner/" + id;
  try {
    const resources = await search(rolesQuery(person), signal);
    const today = new Date().toISOString().slice(0, 10);
    const offices = recordedRoles(resources, id, today);
    const terms = await readMemberships(resources, ref => ref === person, today, signal, search);
    const memberships = terms.get(id) ?? [];
    return { offices, memberships };
  } catch (error) {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return empty;
    throw error;
  }
}

export async function loadDirectoryListings(id: string, signal: AbortSignal, search: Search = all) {
  if (!fhirId.test(id)) return [];
  const item = "Practitioner/" + id;
  const query = new URLSearchParams({
    item, _tag: source + "|" + listing, status: "current",
    _elements: "id,implicitRules,mode,status,title,source,entry", _count: "100",
  });
  try {
    const lists = await search("List?" + query, signal);
    return lists.flatMap(r => {
      if (!r?.meta?.tag?.some((t: any) => t.system === source && t.code === listing)) return [];
      return profileListing(r, item) ?? [];
    });
  } catch (error) {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return [];
    throw error;
  }
}
