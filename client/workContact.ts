import { actingAsId } from "../src/fhir";
import { employmentCode, isWorkEmail, validDay } from "../src/community/account";

type Job = {
  id: string;
  person: string;
  organization: string;
  employer: string;
  start: string;
  end?: string;
  version: string;
};
export type CurrentEmployment = Job & { status: "Current"; email: string };
export type Employment = CurrentEmployment | (Job & {
  status: "Past" | "Upcoming" | "Inactive" | "Past and inactive" | "Upcoming and inactive";
});

export type Correction = { email: string; reason: string; key: string };

export class ContactError extends Error {
  constructor(public status: number) { super("Private work contacts unavailable"); }
}

const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(id) && id !== "." && id !== "..";
// Only accept projected employments for this person. A display name or the
// order of entries cannot identify a role or supply its concurrency version.
function employment(person: string, role: any, day?: string): Employment {
  const org = role?.organization;
  const { start, end } = role?.period ?? {};
  const point = role?.telecom?.[0];
  const version = role?.meta?.versionId;
  const codes = role?.code?.[0]?.coding;
  if (role?.resourceType !== "PractitionerRole" || !validId(role.id) || typeof role.active !== "boolean" ||
      role.modifierExtension || role.implicitRules || role.practitioner?.reference !== "Practitioner/" + person ||
      typeof version !== "string" || !/^[1-9]\d*$/.test(version) ||
      typeof org?.reference !== "string" || !org.reference.startsWith("Organization/") || !validId(org.reference.slice("Organization/".length)) ||
      typeof org.display !== "string" || !org.display.trim() || role.code?.length !== 1 ||
      codes?.length !== 1 || codes[0]?.system !== employmentCode.system || codes[0].code !== employmentCode.code ||
      !validDay(start) || (end !== undefined && (!validDay(end) || end < start))) throw new ContactError(404);
  const job = { id: role.id, person, organization: org.reference, employer: org.display, start, end, version };
  // The server's transaction time determines employment dates. POST replies
  // represent an eligible record and must still match the reviewed dates.
  const past = day && end && end < day;
  const upcoming = day && start > day;
  if (!role.active || past || upcoming) {
    if (role.telecom !== undefined) throw new ContactError(404);
    return {
      ...job,
      status: past ? (role.active ? "Past" : "Past and inactive")
        : upcoming ? (role.active ? "Upcoming" : "Upcoming and inactive") : "Inactive",
    };
  }
  if (!Array.isArray(role.telecom) || role.telecom.length !== 1 || point?.system !== "email" ||
      point.use !== "work" || !isWorkEmail(point.value)) throw new ContactError(404);
  return { ...job, status: "Current", email: point.value };
}

export function employmentList(person: string, bundle: any) {
  if (bundle?.resourceType !== "Bundle" || bundle.type !== "collection" ||
      (bundle.entry !== undefined && !Array.isArray(bundle.entry))) throw new ContactError(404);
  if (!bundle.entry?.length) return [];
  const time = Date.parse(bundle.timestamp);
  if (!Number.isFinite(time)) throw new ContactError(404);
  const day = new Date(time).toISOString().slice(0, 10);
  const jobs: Employment[] = bundle.entry.map((entry: any) => employment(person, entry?.resource, day));
  if (new Set(jobs.map(job => job.id)).size !== jobs.length) throw new ContactError(404);
  return jobs;
}

// The picker is empty when signed in. Never put private
// details in a URL, error message, persisted form or client-side cache.
const options = { cache: "no-store", redirect: "error", credentials: "same-origin" } as const;
const accept = "application/fhir+json";
export async function workContacts(person: string, signal: AbortSignal) {
  if (!validId(person)) throw new ContactError(404);
  const picked = actingAsId();
  const response = await fetch("/fhir/Practitioner/" + person + "/$work-contacts", {
    ...options, signal, headers: { accept, ...(picked && { "x-stoke-acting-as": picked }) },
  });
  if (!response.ok) throw new ContactError(response.status);
  return employmentList(person, await response.json());
}

export async function correctContact(job: CurrentEmployment, change: Correction) {
  const picked = actingAsId();
  const response = await fetch("/fhir/PractitionerRole/" + job.id + "/$correct-contact", {
    ...options, method: "POST",
    headers: {
      ...(picked && { "x-stoke-acting-as": picked }),
      accept, "content-type": accept,
      "If-Match": 'W/"' + job.version + '"',
      "Idempotency-Key": change.key,
    },
    body: JSON.stringify({
      resourceType: "Parameters",
      parameter: [
        { name: "contact", valueContactPoint: { system: "email", use: "work", value: change.email } },
        { name: "reason", valueString: change.reason },
      ],
    }),
  });
  if (!response.ok) throw new ContactError(response.status);
  const saved = employment(job.person, await response.json());
  if (saved.status !== "Current" || saved.id !== job.id || saved.organization !== job.organization || saved.start !== job.start ||
      saved.end !== job.end || saved.email !== change.email || saved.version === job.version ||
      response.headers.get("etag") !== 'W/"' + saved.version + '"') throw new ContactError(404);
}
