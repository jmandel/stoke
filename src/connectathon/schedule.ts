import { NS } from "../model";

export type SessionDirectory = { event: string; tracks: Record<string, string>; zone?: string };
export const scheduleUrl = NS + "/StructureDefinition/session-directory";
export const scheduleLink = NS + "/StructureDefinition/session-schedule";
const page = (id: string) => ({ reference: "Composition/" + id });
export function scheduleExtension({ event, tracks, zone }: SessionDirectory) {
  return {
    url: scheduleUrl,
    extension: [
      { url: "event", valueReference: page(event) },
      ...(zone ? [{ url: "zone", valueString: zone }] : []),
      ...Object.entries(tracks).map(([key, id]) => ({
        url: "track",
        extension: [{ url: "key", valueString: key }, { url: "page", valueReference: page(id) }],
      })),
    ],
  };
}
const localId = (ref: any, kind: string) => {
  const parts = ref?.reference?.split("/");
  if (parts?.length === 2 && parts[0] === kind && /^[a-z0-9.-]{1,64}$/i.test(parts[1]) && !/^\.+$/.test(parts[1]))
    return parts[1] as string;
};
export function scheduleOn(c: any): (SessionDirectory & { id: string }) | undefined {
  const fields = c.extension?.find((e: any) => e.url === scheduleUrl)?.extension;
  if (!fields) return;
  const event = localId(fields.find((e: any) => e.url === "event")?.valueReference, "Composition");
  if (!event) return;
  const zone = fields.find((e: any) => e.url === "zone")?.valueString;
  const tracks: Record<string, string> = Object.create(null);
  for (const field of fields) {
    if (field.url !== "track") continue;
    const key = field.extension.find((e: any) => e.url === "key")?.valueString;
    const id = localId(field.extension.find((e: any) => e.url === "page")?.valueReference, "Composition");
    if (key && id) tracks[key] = id;
  }
  return { id: c.id, event, tracks, zone };
}
export function scheduleIds(c: any): string[] {
  return (c.extension ?? []).filter((e: any) => e.url === scheduleLink)
    .map((e: any) => localId(e.valueReference, "Basic")).filter(Boolean);
}

export const sessionEvent = NS + "/StructureDefinition/session-event";
export function proposalEvent(q:any) {
  return localId(q?.extension?.find((e:any)=>e.url===sessionEvent)?.valueReference,"Composition");
}
export function sessionQuestionnaire(q:any) {
  return !!proposalEvent(q);
}

// A proposal may start without a slot. Once a time is supplied the
// schedule and the calendar download must agree on a real interval.
export function slotErrors(answers: Record<string,any[]>) {
  const start = answers.timestart?.[0]?.valueTime;
  const end = answers.timeend?.[0]?.valueTime;
  if (!start && !end) return [];
  const issue = (key:string,label:string,message:string)=>({key,linkId:key,label,message});
  const problems = [];
  if (!answers.date?.[0]?.valueDate) problems.push(issue("date","Date","Choose a day for this time slot."));
  if (!start) problems.push(issue("timestart","Start time","Choose a start time."));
  if (!end || end<=start) problems.push(issue("timeend","End time","Choose an end time after the start."));
  return problems;
}
