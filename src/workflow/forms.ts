// Building transition forms: Questionnaires with SDC launch context, pre-population, conditions,
// choices and definition-based extraction, written compactly for the shipped templates (templates.ts)
// and the Jira mirror's workflow (fhirFeedback.ts).

import type { DecisionCode } from "../community/decisions";
import { EXT, NS, type FieldDef, type Workflow } from "../model";
import { EXT_FORM, type QItem, type Questionnaire } from "../forms/model";
import { SDC, fieldExpression } from "../forms/sdc";
import { fieldDefinition, issueDefinition } from "./engine";

export const CS_LAUNCH = `${NS}/CodeSystem/launch-context`;
/** The canonical url of a workflow's transition form: <base>/Questionnaire/wf-<workflow key>-<transition code>. */
export const formUrl = (workflowKey: string, code: string) => `${NS}/Questionnaire/${formId(workflowKey, code)}`;
export const formId = (workflowKey: string, code: string) => `wf-${workflowKey}-${code}`.slice(0, 64);

// The tracker key can be reused and multiple trackers can share a workflow.
// Bind the projected form to the selected Basic while retaining the source version.
export const communityFormUrl = (form: string, trackerId: string, action: "create" | DecisionCode) =>
  `${form.split("|")[0]}/tracker/${trackerId}/community-${action}`;

/** The launch context every transition form declares: the issue (Task), who fills it in, the issue's space. */
export const LAUNCH_CONTEXT = [
  { url: SDC.launchContext, extension: [{ url: "name", valueCoding: { system: CS_LAUNCH, code: "issue", display: "The issue (Task) the transition is made on; for Create, the new issue as far as it is known" } }, { url: "type", valueCode: "Task" }] },
  { url: SDC.launchContext, extension: [{ url: "name", valueCoding: { system: "http://hl7.org/fhir/uv/sdc/CodeSystem/launchContext", code: "user", display: "Who makes the transition" } }, { url: "type", valueCode: "Practitioner" }] },
  { url: SDC.launchContext, extension: [{ url: "name", valueCoding: { system: CS_LAUNCH, code: "space", display: "The space that owns the issue" } }, { url: "type", valueCode: "Group" }] },
];

const expr = (url: string, expression: string, name?: string) => ({ url, valueExpression: { ...(name ? { name } : {}), language: "text/fhirpath", expression } });
/** FHIRPath for the answer to another item of the same form. */
export const answer = (linkId: string) => `%resource.repeat(item).where(linkId = '${linkId}').answer.value`;
/** FHIRPath for an issue field's current value (a pre-fill). */
export const issueField = (key: string) => fieldExpression(key, EXT.issueField);

export interface ItemOpts {
  required?: boolean; repeats?: boolean; readOnly?: boolean; help?: string;
  /** SDC: pre-fill from this FHIRPath. */
  initial?: string;
  /** SDC: keep equal to this FHIRPath. */
  calculated?: string;
  /** SDC: shown only when this FHIRPath is true. */
  enableWhen?: string;
  /** SDC: choices from this FHIRPath. */
  choices?: string;
  options?: { code: string; display: string; system?: string }[] | string[];
  /** Where the answer goes (definition): a core element path (Task.statusReason) or field:<key>. */
  fills?: string;
  /** For a link item: the link type (Task.extension:issueLink). */
  linkType?: string;
}
export function item(linkId: string, text: string, type: QItem["type"], o: ItemOpts = {}): QItem {
  const extension = [
    ...(o.initial ? [expr(SDC.initialExpression, o.initial)] : []),
    ...(o.calculated ? [expr(SDC.calculatedExpression, o.calculated)] : []),
    ...(o.enableWhen ? [expr(SDC.enableWhenExpression, o.enableWhen)] : []),
    ...(o.choices ? [expr(SDC.answerExpression, o.choices)] : []),
  ];
  const definition = o.fills ? (o.fills.startsWith("field:") ? fieldDefinition(o.fills.slice(6)) : issueDefinition(o.fills)) : undefined;
  const answerOption = o.options?.map((x) => (typeof x === "string" ? { valueString: x } : { valueCoding: x }));
  return {
    linkId, text, type,
    ...(definition ? { definition } : {}),
    ...(o.linkType ? { code: [{ system: `${NS}/CodeSystem/link-type`, code: o.linkType }] } : {}),
    ...(o.required ? { required: true } : {}), ...(o.repeats ? { repeats: true } : {}), ...(o.readOnly || o.calculated ? { readOnly: true } : {}),
    ...(answerOption?.length ? { answerOption } : {}),
    ...(extension.length ? { extension } : {}),
    ...(o.help ? { item: [{ linkId: `${linkId}-help`, type: "display" as const, text: o.help }] } : {}),
  };
}
/** An item that fills a custom field, typed by the field, pre-filled with the issue's current value. */
export function fieldItem(f: FieldDef, o: ItemOpts = {}): QItem {
  const type: QItem["type"] = f.type === "markdown" ? "text" : f.type === "date" ? "date" : f.type === "number" ? "decimal" : f.type === "link" ? "url" : f.type === "choice" ? (f.options?.length ? "choice" : "open-choice") : "string";
  return item(f.key, f.name, type, { initial: issueField(f.key), fills: `field:${f.key}`, repeats: f.multiple || undefined, options: f.type === "choice" ? f.options : undefined, ...o });
}
/** A free-text note recorded with the transition (kept in its response, not written into the issue). */
export const noteItem = (text = "Note") => item("note", text, "text", { help: "Kept with this step in the issue's history." });

/** A transition form as a Questionnaire (active, version 1), belonging to the workflow. */
export function transitionForm(wf: Pick<Workflow, "id" | "key" | "name">, code: string, title: string, items: QItem[], description?: string, version = "1"): Questionnaire {
  return {
    resourceType: "Questionnaire", id: formId(wf.key, code), url: formUrl(wf.key, code), version, name: `Wf${wf.key.replace(/[^A-Za-z0-9]/g, "")}${code.replace(/[^A-Za-z0-9]/g, "")}`.slice(0, 120),
    title, status: "active", publisher: "Stoke", ...(description ? { description } : {}),
    extension: [{ url: EXT_FORM.workflow, valueReference: { reference: `Basic/${wf.id}` } }, ...LAUNCH_CONTEXT],
    item: items,
  };
}
