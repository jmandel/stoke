// Connectathon on plain FHIR R4 (docs/connectathon-design.md):
//
//   Event          -> Group (a space) with Group.code = space-kind|event; its landing page is a wiki
//                     page (Composition, subject = the event Group, category home; src/connectathon/pages.ts)
//   Track          -> Group with Group.code = space-kind|track and extension part-of-event -> the event Group;
//                     its landing page is a wiki page too (subject = the track Group)
//   Ordinary space -> Group with no space-kind code
//   Lead           -> Practitioner (telecom email); Group.member with extension member-role = lead
//   Sign-up        -> QuestionnaireResponse to the track's Participation form (subject = track Group, author = Practitioner)
//   Imported data  -> extension import-source on any resource: source page id / url, last edit, import date
//
// Track and EventPage are the typed views the import builds from the Confluence extraction
// (src/connectathon/source.ts); src/connectathon/pages.ts turns them into page sections.

import { NS } from "../model";
import { answerText, answersByLinkId, valueOf, type QuestionnaireResponse } from "../forms/model";
import { PP } from "./questionnaires";

export const CS_SPACE_KIND = `${NS}/CodeSystem/space-kind`;
export type SpaceKind = "event" | "track";
export const TRACK_EVENT = NS + "/StructureDefinition/track-event";
export const TRACK_LEAD = NS + "/StructureDefinition/track-lead";
export const eventPageOf = (c:any):string|undefined => c?.extension?.find((e:any)=>e.url===TRACK_EVENT)?.valueReference?.reference;
export const CAT_EXT_GROUP = {
  /** On a track Group: valueReference -> the event Group it belongs to. */
  partOfEvent: `${NS}/StructureDefinition/part-of-event`,
  /** On Group.member: valueCode lead (more roles may follow). */
  memberRole: `${NS}/StructureDefinition/member-role`,
  /** On any imported resource: complex (url, page-id, title, last-edited-by, last-edited, imported, note). */
  importSource: `${NS}/StructureDefinition/import-source`,
  /** On a Practitioner: the organization name as written on the source page. */
  organizationName: `${NS}/StructureDefinition/organization-name`,
};

// ---------- Group kinds ----------
export const spaceKindOf = (g: any): SpaceKind | undefined => g?.code?.coding?.find((c: any) => c.system === CS_SPACE_KIND)?.code;
/** Group id of the event a track Group belongs to. */
export const eventOfTrack = (g: any) =>
  (g?.extension || []).find((e: any) => e.url === CAT_EXT_GROUP.partOfEvent)?.valueReference?.reference?.replace(/^Group\//, "") as string | undefined;
export const spaceKindCode = (kind: SpaceKind) => ({ coding: [{ system: CS_SPACE_KIND, code: kind, display: kind === "event" ? "Connectathon event" : "Connectathon track" }] });
export const leadMember = (practitionerId: string) => ({
  extension: [{ url: CAT_EXT_GROUP.memberRole, valueCode: "lead" }], entity: { reference: `Practitioner/${practitionerId}` },
});

// ---------- import source ----------
export interface ImportSource { url?: string; pageId?: string; title?: string; lastEditedBy?: string; lastEdited?: string; imported: string; note?: string }
export function importSourceExt(s: ImportSource) {
  const sub = (url: string, key: string, v?: string) => (v ? [{ url, [key]: v }] : []);
  return {
    url: CAT_EXT_GROUP.importSource,
    extension: [
      ...sub("url", "valueUri", s.url), ...sub("page-id", "valueString", s.pageId), ...sub("title", "valueString", s.title),
      ...sub("last-edited-by", "valueString", s.lastEditedBy), ...sub("last-edited", "valueDateTime", s.lastEdited),
      ...sub("imported", "valueDate", s.imported), ...sub("note", "valueString", s.note),
    ],
  };
}
export function importSourceOf(r: any): ImportSource | undefined {
  const e = (r?.extension || []).find((x: any) => x.url === CAT_EXT_GROUP.importSource);
  if (!e) return undefined;
  const v = (u: string) => { const x = e.extension?.find((y: any) => y.url === u); return x ? valueOf(x) : undefined; };
  return { url: v("url"), pageId: v("page-id"), title: v("title"), lastEditedBy: v("last-edited-by"), lastEdited: v("last-edited"), imported: v("imported"), note: v("note") };
}

// ---------- typed views ----------
export interface Lead { name: string; email?: string; org?: string; note?: string }
export interface LinkRef { label?: string; url?: string }
export interface Kickoff {
  date?: string; time?: string; platform?: string; link?: string; meetingId?: string; passcode?: string;
  recording?: string; recordingText?: string; slides?: string; asWritten?: string;
}
export type Status = "proposed" | "confirmed";
export interface Role { name: string; description?: string; status?: Status }
export interface Step { action?: string; precondition?: string; successCriteria?: string; bonus?: string; testScripts?: string }
export interface Scenario { name: string; description?: string; roles: string[]; status?: Status; steps: Step[] }
export interface Track {
  title: string; shortDescription?: string; longDescription?: string; type?: string;
  trackReport?: string; trackReportText?: string; workGroup?: string; relatedTracks?: string;
  callForParticipants?: string; prerequisites?: string; justification?: string; clinicalInput?: string;
  leads: Lead[]; leadEmails?: string;
  specifications: LinkRef[]; expectedParticipants: string[]; zulip: LinkRef[];
  kickoff: Kickoff;
  roles: Role[]; scenarios: Scenario[]; scenarioNotes?: string; testScripts?: string; testingTools: string[]; security?: string;
  otherSections: { heading?: string; text?: string }[]; links: LinkRef[];
}

export type KeyDateKind = "proposals-due" | "lead-kickoff" | "touchpoint" | "early-bird" | "drop-date" | "kickoff-window" | "info-session" | "event" | "ballot" | "other";
export interface KeyDate {
  kind?: KeyDateKind; label: string; audience?: "track-leads" | "participants" | "everyone"; start?: string; end?: string;
  asWritten?: string; link?: string; agenda: string[]; notes?: string; basis?: "stated" | "derived" | "inferred"; resources: LinkRef[];
}
export interface EventPage {
  name: string; shortName?: string; number?: number; status?: "candidate" | "confirmed" | "cancelled"; start?: string; end?: string;
  datesAsWritten?: string; format?: string; url?: string;
  administrator: { name?: string; role?: string; emails: string[] };
  expectation?: string;
  registration: { url?: string; earlyBird?: string; earlyBirdAsWritten?: string; fees?: string };
  keyDates: KeyDate[]; links: (LinkRef & { note?: string })[]; participantChecklist: string[]; leadChecklist: string[]; notes?: string;
}

// ---------- sign-ups ----------
export interface Choice { code?: string; label: string }
/** One sign-up: a response to a track's Participation form. */
export interface Participant {
  id: string; org: string; system: string; version?: string; roles: Choice[]; example: boolean;
  author?: string; authored?: string; status: QuestionnaireResponse["status"];
}
export function participantFromResponse(qr: QuestionnaireResponse): Participant {
  const m = answersByLinkId(qr);
  const text = (linkId: string) => { const a = m.get(linkId)?.[0]; return a ? answerText(a) || undefined : undefined; };
  return {
    id: qr.id ?? "", org: text(PP.org) ?? "", system: text(PP.system) ?? "", version: text(PP.version),
    roles: (m.get(PP.roles) || []).map((a) => (a.valueCoding ? { code: a.valueCoding.code, label: a.valueCoding.display ?? a.valueCoding.code ?? "" } : { label: answerText(a) })).filter((c) => c.label),
    example: valueOf(m.get(PP.example)?.[0] ?? {}) === true,
    author: qr.author?.reference?.replace(/^Practitioner\//, ""), authored: qr.authored, status: qr.status,
  };
}

/** Participants are who signed up (a person, or whatever account signed up), not their systems: one per author. */
export const participantCount = (list: Participant[]) => new Set(list.map((p) => p.author ?? p.id)).size;

export interface PersonEntry { key: string; author?: string; org: string; systems: Participant[] }
export type PeopleRow = { kind: "org"; org: string; people: PersonEntry[] } | { kind: "person"; person: PersonEntry };
/** One entry per person (their sign-ups together), people sharing an organization grouped, sorted by organization then name. */
export function groupPeople(list: Participant[], nameOf: (id?: string) => string): PeopleRow[] {
  const byPerson = new Map<string, PersonEntry>();
  for (const p of list) {
    const key = p.author ?? p.id;
    const e = byPerson.get(key) ?? { key, author: p.author, org: p.org, systems: [] };
    e.systems.push(p);
    if (!e.org && p.org) e.org = p.org;
    byPerson.set(key, e);
  }
  const orgKey = (o: string) => o.trim().toLowerCase();
  const byOrg = new Map<string, PersonEntry[]>();
  for (const e of byPerson.values()) { const k = orgKey(e.org); byOrg.set(k, [...(byOrg.get(k) ?? []), e]); }
  const rows: PeopleRow[] = [];
  for (const [k, ps] of byOrg) {
    ps.sort((a, b) => nameOf(a.author).localeCompare(nameOf(b.author)));
    if (k && ps.length > 1) rows.push({ kind: "org", org: ps[0].org, people: ps });
    else for (const p of ps) rows.push({ kind: "person", person: p });
  }
  const sortKey = (r: PeopleRow) => (r.kind === "org" ? r.org : r.person.org || "\uffff" + nameOf(r.person.author)).toLowerCase();
  return rows.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
}

// ---------- text ----------
const ABBREV = /(?:^|[\s(])(?:Dr|Mr|Mrs|Ms|St|vs|etc|e\.g|i\.e|approx|Inc|No|Fig)\.$/i;
/**
 * Splits imported text into its first sentence and the rest, without rewording anything: the first
 * sentence ends at ". ", "! " or "? " (not after a common abbreviation such as "Dr.") or at a line break.
 */
export function splitFirstSentence(text?: string): [string, string] {
  const t = (text ?? "").trim();
  if (!t) return ["", ""];
  const nl = t.indexOf("\n");
  const re = /[.!?](?=\s)/g;
  let m: RegExpExecArray | null;
  let end = -1;
  while ((m = re.exec(t))) {
    if (nl >= 0 && m.index > nl) break;
    if (m[0] === "." && ABBREV.test(t.slice(Math.max(0, m.index - 8), m.index + 1))) continue;
    end = m.index + 1;
    break;
  }
  if (end < 0) end = nl >= 0 ? nl : t.length;
  return [t.slice(0, end).trim(), t.slice(end).trim()];
}
export const firstSentence = (text?: string) => splitFirstSentence(text)[0];
