import { NS } from "../model";
import type { Questionnaire, QuestionnaireResponse } from "./model";

// ConfiForms replay reserves these identities. Only the offline importer
// writes archive records, even if an imported author has a Stoke account.
export function isArchivedForm(r?: Questionnaire | QuestionnaireResponse): boolean {
  if (!r) return false;
  const canonical = r.resourceType === "Questionnaire" ? r.url : r.questionnaire;
  return (typeof r.id === "string" && r.id.startsWith("cfm-")) ||
    (typeof canonical === "string" && canonical.startsWith(NS + "/Questionnaire/cfm-")) ||
    [r.identifier].flat().some(i => typeof i?.system === "string" && i.system.startsWith(NS + "/identifier/cf-form-"));
}
