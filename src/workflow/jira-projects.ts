import { FHIR_FEEDBACK, HTA, PSS, UTG } from "./hl7";
import { BALLOT, BALDEF } from "./jira-ballots";
import type { Template } from "./templates";
export const jiraTemplates: Record<string, Template> = {
  FHIR: FHIR_FEEDBACK,
  CDA: FHIR_FEEDBACK,
  HTA,
  UP: UTG,
  PSS,
  BALDEF,
  BALLOT,
};
