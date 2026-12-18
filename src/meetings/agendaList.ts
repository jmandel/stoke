// "My agenda" as a plain FHIR R4 List: one per person per meeting, stored in the
// person's private "user:<id>" scope (row-level security), so no encryption.
// Browser-safe: no node:crypto, no Buffer. Browser and server derive the same id.

import { CS_MEETING_LIST, MEETING_EXT, sha256Hex } from "./model";

export { sha256Hex };
export const MY_AGENDA_LIST_CODE = "meeting-my-agenda";
export const MAX_AGENDA_ENTRIES = 300;
const ID = /^[A-Za-z0-9.-]{1,64}$/;

const bare = (who: string) => (who.startsWith("Practitioner/") ? who.slice("Practitioner/".length) : who);

/** "my-agenda-" + the first 24 hex digits of sha256("<practitioner id>:<meeting id>"). */
export function myAgendaListId(who: string, meetingId: string): string {
  return "my-agenda-" + sha256Hex(bare(who) + ":" + meetingId).slice(0, 24);
}

export function toMyAgendaList({ who, meetingId, sessionIds }: { who: string; meetingId: string; sessionIds: string[] }) {
  const ids = [...new Set(sessionIds)].sort();
  return {
    resourceType: "List",
    id: myAgendaListId(who, meetingId),
    status: "current",
    mode: "working",
    code: { coding: [{ system: CS_MEETING_LIST, code: MY_AGENDA_LIST_CODE }] },
    subject: { reference: "Practitioner/" + bare(who) },
    extension: [{ url: MEETING_EXT.meeting, valueReference: { reference: "Basic/" + meetingId } }],
    ...(ids.length ? { entry: ids.map((id) => ({ item: { reference: "Appointment/" + id } })) } : {}),
  };
}

export function isMyAgendaList(r: any): boolean {
  return (
    r?.resourceType === "List" &&
    r.code?.coding?.length === 1 &&
    r.code.coding[0].system === CS_MEETING_LIST &&
    r.code.coding[0].code === MY_AGENDA_LIST_CODE
  );
}

/** Parse a stored List. Returns undefined for anything that is not a well-formed My agenda List. */
export function fromMyAgendaList(
  r: any,
): { who: string; meetingId: string; sessionIds: string[]; version?: string } | undefined {
  if (!isMyAgendaList(r)) return undefined;
  const who = /^Practitioner\/([A-Za-z0-9.-]{1,64})$/.exec(r.subject?.reference ?? "")?.[1];
  const meetings = (r.extension ?? []).filter((e: any) => e.url === MEETING_EXT.meeting);
  const meetingId = /^Basic\/([A-Za-z0-9.-]{1,64})$/.exec(meetings[0]?.valueReference?.reference ?? "")?.[1];
  if (!who || !meetingId || meetings.length !== 1) return undefined;
  const sessionIds: string[] = [];
  for (const e of r.entry ?? []) {
    const id = /^Appointment\/([A-Za-z0-9.-]{1,64})$/.exec(e?.item?.reference ?? "")?.[1];
    if (!id) return undefined;
    sessionIds.push(id);
  }
  return {
    who,
    meetingId,
    sessionIds: [...new Set(sessionIds)].sort(),
    ...(r.meta?.versionId ? { version: String(r.meta.versionId) } : {}),
  };
}

export const validAgendaId = (id: string) => ID.test(id);
