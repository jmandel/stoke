import { NS } from "../model";
import { ballotForm } from "./model";
import { parseScheduleJson, type Cycle, type Draft, type Listing } from "./cycles";

export const cycleId = (code: string) => "ballot-cycle-" + code;
const url = NS + "/StructureDefinition/ballot-cycle";
export function cycleResource(c: Cycle, owner: string) {
  return {
    resourceType: "Basic",
    id: cycleId(c.code),
    meta: { tag: [{ system: NS + "/CodeSystem/workspace", code: "ballot" }] },
    identifier: [{ system: NS + "/ballot-cycle", value: c.code }],
    code: { coding: [{ system: NS + "/CodeSystem/ballot", code: "cycle" }], text: c.name },
    author: { reference: "Practitioner/" + owner },
    extension: [
      { url, valueString: JSON.stringify(c) },
      { url: url + "-timezone", valueString: "America/New_York" },
      { url: url + "-signup", valuePeriod: { start: c.signup, end: c.cutoff } },
      { url: url + "-voting", valuePeriod: { start: c.opens, end: c.ends } },
    ],
  };
}
export function listing(b: any): Listing | undefined {
  const value = b?.extension?.find((e: any) => e.url === url)?.valueString;
  if (!value) return;
  const c = parseScheduleJson(value);
  if (b.id !== cycleId(c.code)) throw Error("Cycle identifier mismatch");
  return { ...c, owner: b.author.reference.split("/")[1], revision: b.meta.versionId };
}
export function scheduledForm(c: Cycle, row: Draft, owner: string) {
  const { title, specification, dates, ...details } = row;
  const { signup, cutoff, opens, ends } = dates || c;
  return ballotForm({
    id: "ballot-" + row.code,
    title,
    specification,
    opens,
    ends,
    phase: "open",
    owner,
    pages: [],
    artifacts: [],
    schedule: {
      ...details,
      signup,
      cutoff,
      cycle: c.code,
      policy: c.policy,
      outOfCycle: c.outOfCycle || row.outOfCycle,
    },
  });
}
