import { NS } from "../model";
import type { PrefillValues } from "../forms/model";

// These are launch values for the existing create Questionnaire. URL parameters
// must never become arbitrary response items, workflow changes or permissions.
export function feedbackPrefill(query: URLSearchParams): PrefillValues {
  const values: PrefillValues={};
  for (const field of ["specification","raisedinversion","relatedpages","relatedartifacts","relatedsections","relatedurl","workgroup","type"]) {
    const inputs=query.getAll(field).map(v=>v.trim()).filter(Boolean);
    if (field==="relatedurl" && !/^https?:\/\//i.test(inputs[0] || "")) continue;
    if (inputs.length) values[field]=[...new Set(inputs)];
  }
  return values;
}

export const optionSystem=(field:string)=>NS+"/sid/jira-"+field;
export const familySet="jira-FHIR";
export const familySetFor=(trackerKey?:string)=>"jira-"+(trackerKey||"FHIR").toUpperCase();
export interface FeedbackOption { system:string; code:string; display:string; inactive?:boolean }
export interface FeedbackSet {id:string;expansion:{contains:FeedbackOption[]}}
