import { NS } from "../model";
import { roles, type Attendee } from "./attendance";

export const rosterSystem = NS + "/identifier/roster-for";
export const capacityUrl = NS + "/StructureDefinition/roster-capacity";
export const rosterId = (space: string) => "roster-" + space;
export const capacities = {
  chair: roles.chair,
  cochair: roles.cochair,
  member: roles.member,
  exofficio: roles.exofficio,
};
export type Term = { person: string; role: keyof typeof capacities; start: string; end?: string };
export const rosterSpace = (g: any): string | undefined =>
  g?.identifier?.find((i: any) => i.system === rosterSystem)?.value;
const validDay = (s: string) =>
  /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
export function checkTerms(entries: Term[]) {
  const last = new Map<string, Term>();
  for (const t of [...entries].sort((a, b) => String(a.start).localeCompare(String(b.start)))) {
    if (!/^[A-Za-z0-9.-]{1,64}$/.test(t.person) || !t.person || !Object.hasOwn(capacities, t.role))
      throw Error("Choose a person and role.");
    if (!validDay(t.start) || (t.end && (!validDay(t.end) || t.end < t.start)))
      throw Error("Check the start and end dates.");
    const key = t.person + "|" + t.role,
      old = last.get(key);
    if (old && (!old.end || old.end >= t.start)) throw Error("Terms for the same person and role overlap.");
    last.set(key, t);
  }
}
export function rosterFor(space: string, terms: Term[]) {
  checkTerms(terms);
  return {
    resourceType: "Group",
    id: rosterId(space),
    type: "practitioner",
    actual: true,
    identifier: [{ system: rosterSystem, value: space }],
    ...(terms.length
      ? {
          member: terms.map((t) => ({
            entity: { reference: "Practitioner/" + t.person },
            period: { start: t.start, ...(t.end ? { end: t.end } : {}) },
            extension: [{ url: capacityUrl, valueCode: t.role }],
          })),
        }
      : {}),
  };
}
export function termsOf(group: any): Term[] {
  const space = rosterSpace(group);
  if (!space || group.id !== rosterId(space) || group.type !== "practitioner" || group.actual !== true)
    throw Error("Invalid roster Group.");
  const terms = (group.member ?? []).map((m: any) => {
    const person = /^Practitioner\/([a-zA-Z0-9.-]{1,64})$/.exec(m.entity?.reference)?.[1];
    if (!person || m.inactive || m.extension?.length !== 1 || m.extension[0].url !== capacityUrl)
      throw Error("Use a Practitioner, term dates and one capacity per entry.");
    return { person, role: m.extension[0].valueCode, start: m.period?.start, end: m.period?.end };
  });
  checkTerms(terms);
  return terms;
}
// A chair may also have an underlying member term. Display one row per person.
export function onDay(terms: Term[], day: string): Term[] {
  const result = new Map<string, Term>();
  const order = Object.keys(capacities);
  for (const t of terms) {
    if (day < t.start || (t.end && day > t.end)) continue;
    const prev = result.get(t.person);
    if (!prev || order.indexOf(t.role) < order.indexOf(prev.role)) result.set(t.person, t);
  }
  return [...result.values()].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
}
export function expectedRoll(terms: Term[], day: string, name: (id: string) => string): Attendee[] {
  const active = onDay(terms, day);
  const names = active.map((t) => name(t.person));
  return active.map(({ person, role }, i) => ({
    role,
    name: names.indexOf(names[i]) !== names.lastIndexOf(names[i]) ? names[i] + " (" + person + ")" : names[i],
    mark: "unmarked",
    note: "",
  }));
}
export const rosterGuide = `For meeting roles, GET Group/roster-<space Group id>. A 404 means no terms entered. Keep this separate from the space Group that grants tracker permissions. Use Group type practitioner, actual true, identifier system ${rosterSystem}, value <space Group id>. Each member has entity.reference Practitioner/<id>, period.start YYYY-MM-DD, optional inclusive period.end and one extension with url ${capacityUrl}, valueCode chair, cochair, member or exofficio. For a space-scoped PUT preserve past terms and send If-Match on updates. Confirm appointments and dates with the user before writing. Never infer terms, eligibility or quorum from attendance. For new minutes take the roles effective on the meeting date, once per person, with all marks unmarked. Keep previous minutes unchanged.`;
