import { effectiveSubmission, position } from "./rules";
// Demo authorities come only from the seed. Generic FHIR endpoints cannot
// create these roles. An unfilled seat is an active role with no practitioner.
import { NS } from "../model";
import { scanAll } from "../scan";
import { ballotQuery, definition, submission } from "./model";
export const authoritySystem = NS + "/CodeSystem/ballot-appointment";
export type BallotRole = {
  id: string;
  version: string;
  code: "voter" | "key-contact" | "coordinator";
  organization: string;
  name: string;
  capacity?: "individual" | "organization" | "affiliate" | "nonmember";
};
type Read = (path: string) => Promise<any>;
const reference = (value: any, type: string) =>
  typeof value === "string" ? value.match(new RegExp("^" + type + "/([A-Za-z0-9.-]{1,64})$"))?.[1] : undefined;
const assigned = (r: any) => reference(r.practitioner?.reference, "Practitioner");
const org = (r: any) => reference(r.organization?.reference, "Organization");
function roleCode(r: any) {
  return r.code?.flatMap((x: any) => x.coding ?? []).find((c: any) => c.system === authoritySystem)?.code;
}
export function appointmentRows(read: Read) {
  return scanAll(
    "PractitionerRole?_tag=" + encodeURIComponent(authoritySystem + "|demo") + "&_count=100",
    read,
  );
}
// Commands must evaluate periods at the same instant as the ballot window,
// after all asynchronous reads, including slow feedback and roster scans.
export function appointmentsAt(rows: any[], now: number) {
  return rows.filter(
    (r: any) =>
      r.resourceType === "PractitionerRole" &&
      r.id?.startsWith("sim-ballot-") &&
      r.meta?.versionId &&
      r.active === true &&
      (r.period?.start === undefined || Date.parse(r.period.start) <= now) &&
      (r.period?.end === undefined || Date.parse(r.period.end) > now),
  );
}
/**
 * A seat as it stood at an earlier instant. The roster can change between the
 * cutoff and the close, and that must not alter who could vote.
 */
export async function appointmentAsOf(row: any, at: number, read: Read) {
  if (!(Date.parse(row.meta?.lastUpdated) > at)) return row;
  const visited = new Set<string>();
  let path: string | undefined = "PractitionerRole/" + row.id + "/_history?_count=1000";
  let oldest: any;
  while (path) {
    const page: any = visited.has(path) ? undefined : await read(path);
    visited.add(path);
    // A failed read says nothing about the seat. Never take a vote away because of one.
    if (!page?.entry?.length) throw Error("The voting roster could not be read. Try again.");
    for (const e of page.entry) {
      // Newest first.
      if (Date.parse(e.response?.lastModified ?? e.resource?.meta?.lastUpdated) <= at) return e.resource;
      oldest = e;
    }
    path = nextPage(page);
  }
  // An imported seat may have no revision as old as the cutoff.
  return oldest.resource;
}
/** The path of the next page of a history. Only this server is read, whatever host the link names. */
function nextPage(page: any): string | undefined {
  const link = page.link?.find((l: any) => l.relation === "next")?.url;
  if (!link) return;
  const url = new URL(link, "http://localhost/fhir/");
  const path = url.pathname.replace(/^(?:.*\/)?fhir(?:\/|$)/, "").replace(/^\//, "");
  if (path && !/^PractitionerRole(?:\/[A-Za-z0-9.-]{1,64}\/_history)?$/.test(path))
    throw Error("The voting roster could not be read. Try again.");
  return path + url.search;
}
export async function appointments(read: Read, now: number) {
  return appointmentsAt(await appointmentRows(read), now);
}
export function owned(rows: any[], user: string): BallotRole[] {
  return rows.flatMap((r) => {
    const code = roleCode(r);
    const capacity = r.extension?.find((x: any) => x.url === authoritySystem + "/capacity")?.valueCode;
    if (!user || assigned(r) !== user || !["coordinator", "key-contact", "voter"].includes(code)) return [];
    if (code === "voter" && !["organization", "affiliate", "individual", "nonmember"].includes(capacity))
      return [];
    if ((code === "key-contact" || ["organization", "affiliate"].includes(capacity)) && !org(r)) return [];
    return [
      {
        id: r.id,
        code,
        capacity,
        organization: org(r) ?? "",
        name: r.organization?.display ?? "",
        version: r.meta.versionId,
      },
    ];
  });
}
export async function ballotRoles(user: string, read: Read, now: number) {
  return user ? owned(await appointments(read, now), user) : [];
}
export async function coordination(user: string, read: Read, now: number) {
  if (!user) return [];
  const rows = await appointments(read, now);
  const contacts = owned(rows, user).filter((r) => r.code === "key-contact");
  if (!contacts.length) return [];
  const [forms, responses] = await Promise.all(
    ["Questionnaire", "QuestionnaireResponse"].map((type) =>
      scanAll(type + "?" + ballotQuery + "&_count=100", read),
    ),
  );
  const rounds = forms.map(definition);
  const live = responses
    .filter((r: any) => r.status !== "entered-in-error" && !r.id.endsWith("-close"))
    .map(submission);
  return contacts.map((contact) => {
    const local = rows.filter((r) => org(r) === contact.organization);
    const candidates = local
      .filter((r) => roleCode(r) === "candidate" && assigned(r))
      .map((r) => ({ id: assigned(r) as string, name: String(r.practitioner.display || assigned(r)) }));
    const seats = local
      .filter((r) => roleCode(r) === "voter")
      .map((r) => {
        const coverage = live
          .filter(
            (s) => s.authority === r.id && s.member === assigned(r) && s.organization === contact.organization,
          )
          .flatMap((s) => {
            const round = rounds.find((t) => t.id === s.round);
            if (!round || round.phase === "final" || round.schedule?.state === "cancelled") return [];
            const source = live.find(
              (t) => t.round === s.round && t.organization === s.organization && t.id === s.follows,
            );
            const effective = effectiveSubmission(s, live);
            return [
              {
                round: s.round,
                title: round.title,
                following: s.follows ? (source?.member ?? "unavailable") : undefined,
                returned: !!effective && position(effective) !== "no-vote",
              },
            ];
          });
        return {
          id: String(r.id),
          version: String(r.meta.versionId),
          member: assigned(r) as string | undefined,
          coverage,
        };
      });
    return { organization: contact.organization, name: contact.name, candidates, seats };
  });
}
export type Coverage = Awaited<ReturnType<typeof coordination>>;
export async function designate(user: string, params: any, read: Read, now: number) {
  const arg = (name: string) => params?.parameter?.find((p: any) => p.name === name)?.valueString;
  const id = arg("seat"),
    member = arg("member");
  const group = (await coordination(user, read, now)).find((g) => g.seats.some((r) => r.id === id));
  const seat = group?.seats.find((r) => r.id === id);
  const candidate = group?.candidates.find((c) => c.id === member);
  if (!group || !seat || (!candidate && member !== ""))
    return { error: "Choose an eligible representative for your organization." } as const;
  if (seat.version !== arg("version") || seat.coverage.length)
    return { error: "The seat changed or has an active registration. Refresh the roster." } as const;
  if (candidate && group.seats.some((s) => s.member === member))
    return { error: "That representative already has a seat." } as const;
  const current = await read("PractitionerRole/" + seat.id);
  if (!current || current.meta?.versionId !== seat.version || org(current) !== group.organization)
    return { error: "The roster changed. Reload before designating." } as const;
  const resource = {
    ...current,
    practitioner: candidate
      ? { reference: "Practitioner/" + candidate.id, display: candidate.name }
      : undefined,
  };
  return {
    write: {
      type: "PractitionerRole",
      id: seat.id,
      method: "PUT",
      resource,
      ballot: true,
      ifMatch: 'W/"' + seat.version + '"',
    },
  } as const;
}
