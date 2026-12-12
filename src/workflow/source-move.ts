import { NS } from "../model";

export const sourceMoveTag = { system: NS + "/CodeSystem/import-kind", code: "jira-source-move" };
const changeSystem = "https://jira.hl7.org/changelog";
const statusSystem = "https://jira.hl7.org/status";

export interface SourceMove {
  target: string;
  at: string;
  history: string;
  from: string;
  to: string;
}

// Preserve the original observation separately when a replay bridges a
// transition or starts in a different workflow after migration.
export function sourceMoveRecord(m: SourceMove) {
  if (!/^Task\/jira-[a-z]+-\d+$/.test(m.target) || !/^\d+$/.test(m.history) || !m.from || !m.to)
    throw Error("Expected Jira source and destination statuses and change identifier");
  return {
    resourceType: "Provenance",
    id: m.target.slice(5) + "-move-" + m.history,
    meta: { tag: [sourceMoveTag] },
    target: [{ reference: m.target }],
    recorded: m.at,
    activity: { coding: [{ system: statusSystem, code: m.to }], text: m.from + " → " + m.to },
    agent: [{ who: { display: "HL7 Jira" } }],
    entity: [
      { role: "source", what: { identifier: { system: changeSystem, value: m.history } } },
      { role: "source", what: { identifier: { system: statusSystem, value: m.from } } },
    ],
  };
}

export function readSourceMove(r: any): SourceMove | undefined {
  const target = r.target?.[0]?.reference;
  const to = r.activity?.coding?.find((c: any) => c.system === statusSystem)?.code;
  if (!to || !target || !r.recorded) return;
  const value = (system: string) =>
    r.entity?.find((e: any) => e.what?.identifier?.system === system)?.what.identifier.value;
  const history = value(changeSystem),
    from = value(statusSystem);
  if (!from || !history) return;
  return { target, at: new Date(r.recorded).toISOString(), history, from, to };
}
