// Ordinary workspace mutations. Workflow activities use their own coding.
export const operationSystem = "http://terminology.hl7.org/CodeSystem/v3-DataOperation";
export const participantSystem = "http://terminology.hl7.org/CodeSystem/provenance-participant-type";
export const autoVersion = "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path";
export type Operation = "CREATE" | "UPDATE" | "DELETE";
export function operationCoding(code: Operation) {
  return { system: operationSystem, code, display: code === "UPDATE" ? "revise" : code.toLowerCase() };
}

export function isDeletion(record: any) {
  return record?.activity?.coding?.some((c: any) => c.system === operationSystem && c.code === "DELETE") === true;
}
