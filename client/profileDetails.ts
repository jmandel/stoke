import { ApiError, read, recordedProfileRoles, scopedWorkspace } from "./api";
import { directoryContacts } from "../src/community/directoryRead";
import { profileDestination } from "../src/personLinks";
import { profileListing, officeTerm, profileMemberships } from "../src/profileMembership";
export { profileLink } from "../src/personLinks";

// A denied leadership preview is independent of the caller's access to
// scoped directory roles. Use null for an unavailable preview so the UI can
// distinguish it from a pending request on an identity change.
export async function loadProfileDetails(
  id: string,
  signal: AbortSignal,
  get: (path: string, signal: AbortSignal) => Promise<unknown> = read,
) {
  try {
    const bundle = await get("Practitioner/$profile?id=" + encodeURIComponent(id), signal);
    return personDetails(bundle, id, undefined, scopedWorkspace && recordedProfileRoles) ?? null;
  } catch (error) {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return null;
    throw error;
  }
}

export function personDetails(bundle: any, id: string, today = new Date().toISOString().slice(0, 10), nativeRoles = false) {
  const entries: any[] =
    bundle?.resourceType === "Bundle" && bundle.type === "collection" ? bundle.entry ?? [] : [];
  const matches = entries.filter(e => e.resource?.resourceType === "Practitioner" && e.resource.id === id);
  const person = matches[0];
  if (!person?.fullUrl || matches.length !== 1 ||
      entries.some(e => e !== person && e.fullUrl === person.fullUrl)) return;
  const p = person.resource;
  const ref = (target:string) => target === person.fullUrl || target === "Practitioner/" + id;
  const destination = p.extension?.filter((e:any) => e.url === profileDestination) ?? [];
  const redirect = /^Practitioner\/([a-zA-Z0-9.-]{1,64})$/.exec(destination[0]?.valueReference?.reference)?.[1];
  if (destination.length && (entries.length !== 1 || destination.length !== 1 || p.name ||
      !id.startsWith("cf-") || !redirect || [id, ".", ".."].includes(redirect))) return;
  const roles = entries.flatMap(({ resource: r }) => {
    if (r?.resourceType !== "PractitionerRole" || !ref(r.practitioner?.reference)) return [];
    // Legacy offices use display-only organizations. An unresolved
    // reference must not reveal its display through the preview path.
    if (r.organization?.reference || r.code?.length !== 1 || r.code[0].coding) return [];
    const unit: string = r.organization?.display;
    const title: string = r.code?.[0]?.text;
    const term = officeTerm(r, today);
    if (!term || typeof title !== "string" || !title.trim() || typeof unit !== "string" || !unit.trim()) return [];
    const source: string = r.meta?.source;
    return [
      {
        unit,
        title,
        ...term,
        source: /^https:\/\/www\.hl7\.org\/[\w./-]+\.cfm$/.test(source) ? source : undefined,
      },
    ];
  });
  // Never let an old claim hide a listing or restore a revoked term while
  // the native role read is pending, unavailable or denied.
  const memberships = nativeRoles ? [] : profileMemberships(entries, person.fullUrl, today);
  const contacts = new Map<string, {system:string; value:string}>();
  for (const t of p.telecom ?? [])
    if (["phone", "email"].includes(t.system) && typeof t.value === "string" && t.value.trim())
      contacts.set(t.system + ":" + t.value, t);
  const listings = entries.flatMap(({ resource: r }) => {
    const target = r.entry?.[0]?.item?.reference;
    const row = profileListing(r, ref(target) ? target : person.fullUrl);
    if (row && r.entry?.length === 1) for (const [system,value] of Object.entries(directoryContacts(r)))
      contacts.set(system + ":" + value, {system,value});
    if (!row || memberships.some(m => m.issuer === row.issuer && m.state === "reported" && m.via === row.label))
      return [];
    return [row];
  });
  const photo = p.photo?.find((item: any) => item.contentType === "image/png" && item.data);
  const urls: string[] = (p.telecom ?? []).filter((c: any) => c.system === "url").map((c: any) => c.value);
  return {
    name: p.name?.[0]?.text as string,
    redirect,
    contacts: [...contacts.values()],
    portrait: photo && "data:image/png;base64," + photo.data,
    appointment: urls.find((url) => /^https:\/\/blog\.hl7\.org\/[\w-]+$/.test(url)),
    urls,
    memberships,
    listings,
    affiliations: roles.filter((r) => r.title === "Affiliation"),
    roles: roles.filter((r) => r.title !== "Affiliation"),
  };
}
