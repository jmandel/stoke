import { NS } from "../model";

export const sourceFieldTag = { system: NS + "/CodeSystem/import-kind", code: "jira-field-change" };
const system = "https://jira.hl7.org/customfield";
const changeSystem = "https://jira.hl7.org/changelog";
const labels = new Map([
  ["11401", "Scheduling"],
  ["11000", "Request in-person"],
]);
const clean = (text?: string) => (text?.trim() === "None" ? "" : text?.trim() || "");

// Preserve changes that are not workflow transitions. The source history ID
// and item offset distinguish multiple edits to a field in one Jira event.
export function fieldChangeRecords(target: string, history: any, at: string) {
  return (history.items || []).flatMap((item: any, index: number) => {
    const code = item.field === "Scheduling" ? "11401" : item.field === "Request in-person" ? "11000" : undefined;
    if (!code) return [];
    const before = clean(item.fromString),
      after = clean(item.toString);
    if (before === after) return [];
    const id = target.slice(5) + "-field-" + history.id + "-" + index;
    if (!/^Task\/jira-[a-z]+-\d+$/.test(target) || !/^\d+$/.test(history.id) || !at || id.length > 64)
      throw Error("Invalid Jira field history identifier or time");
    return [
      {
        resourceType: "Provenance",
        id,
        meta: { tag: [sourceFieldTag] },
        target: [{ reference: target }],
        recorded: at,
        agent: [{ who: { display: history.author?.name || "HL7 Jira" } }],
        activity: {
          coding: [{ system, code, display: labels.get(code) }],
          text: before && after ? before + " → " + after : after ? "Set to " + after : "Cleared " + before,
        },
        entity: [{ role: "source", what: { identifier: { system: changeSystem, value: String(history.id) } } }],
      },
    ];
  });
}

export function readFieldChange(r: any) {
  const target = r.target?.[0]?.reference;
  const code = r.activity?.coding?.find((c: any) => c.system === system)?.code;
  const field = labels.get(code);
  const history = r.entity?.find((e: any) => e.what?.identifier?.system === changeSystem)?.what.identifier.value;
  const text = r.activity?.text,
    author = r.agent?.[0]?.who?.display;
  if (!target || !field || !text || !history || !r.recorded || !r.id || !author) return;
  return { id: r.id, target, field, history, author, text, at: new Date(r.recorded).toISOString() };
}
