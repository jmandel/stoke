import { NS } from "../model";
import type { View } from "./catalog";
export const prefix = "stoke-cf-revisions-";
const system = NS + "/CodeSystem/source-revision";
const ext = NS + "/StructureDefinition/confluence-version";
export const revisionView: View = {
  name: "source_revisions",
  title: "Confluence revisions",
  resource: "List",
  description:
    "One source version checked. Snapshot is the imported page. Recovered rows have verified timestamps. Missing rows have no edit date. Unchecked versions have no row.",
  where: `id.startsWith('${prefix}') and status='current' and mode='snapshot'`,
  columns: { batch: "id" },
  forEach: "entry",
  child: {
    target: "item.reference",
    source_version: `extension('${ext}').value`,
    edited: "date",
    availability: `flag.coding.where(system='${system}').code`,
  },
};
export function revisionList(index: number, rows: any[][]) {
  return {
    resourceType: "List",
    id: prefix + index,
    status: "current",
    mode: "snapshot",
    title: "Confluence page revision inventory",
    entry: rows.map(([id, v, state, date]) => {
      if (
        !Number.isSafeInteger(id) ||
        id < 1 ||
        !Number.isSafeInteger(v) ||
        v < 1 ||
        !["snapshot", "missing", "recovered"].includes(state) ||
        (state === "missing" ? date !== null : new Date(date).toISOString() !== date)
      )
        throw Error("Invalid source revision");
      return {
        item: { reference: "Composition/cf-" + id },
        flag: { coding: [{ system, code: state }] },
        extension: [{ url: ext, valuePositiveInt: v }],
        ...(date ? { date } : {}),
      };
    }),
  };
}
