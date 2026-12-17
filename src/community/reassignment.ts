// Native Task transition. The client selects a destination, never an actor,
// source assignment, workflow state or replacement Task.
import type { TransactionSQL } from "bun";
import { COMMUNITY, NS } from "../model";
import { SearchError } from "../engine/query";
import { issueContext, issueForm, issueWrites } from "./issueOperation";
import { validateResource } from "../engine/wire";
import { authorizeReassignment, reassignmentOptions, unitChoices } from "./authority";

export const reassign = "reassign-unit";
const form = NS + "/Questionnaire/" + reassign;
const canonical = form + "|" + COMMUNITY.version;
const title = "Change responsible group";
const invalid = () =>
  new SearchError("Choose one eligible group or explicitly return this issue to triage", 422);

export async function populateReassignment(
  tx: TransactionSQL,
  current: any,
  scope: string,
  actor?: string,
  delegated = false
) {
  if (!actor) throw new SearchError("Sign in before reassignment", 401);
  await issueContext(tx, current, scope, false);
  const [{ now }] = await tx`select clock_timestamp() as now`;
  const { units, triage } = await reassignmentOptions(tx, actor, current, now, delegated);
  if (!units.length && !triage) throw new SearchError("No available destination", 403);
  const choices = await unitChoices(tx, units);
  const item = [];
  if (units.length)
    item.push({
      linkId: "responsible-unit",
      text: "Responsible group",
      type: "reference",
      required: !triage,
      answerOption: choices.map(valueReference => ({ valueReference })),
    });
  if (triage)
    item.push({ linkId: "triage", text: "Return to triage", type: "boolean", required: !units.length });
  return issueForm(current, form, title, item);
}

// Rebuild the recorded answer from the typed value so an untrusted display,
// nested answer, subject or attribution cannot be carried into history.
function destination(qr: any, task: string): string | undefined {
  try {
    validateResource(qr);
  } catch {
    throw invalid();
  }
  if (
    qr.resourceType !== "QuestionnaireResponse" ||
    qr.implicitRules ||
    qr.questionnaire !== canonical ||
    qr.status !== "completed" ||
    qr.subject?.reference !== task ||
    qr.modifierExtension ||
    !Array.isArray(qr.item) ||
    qr.item.length > 2
  )
    throw invalid();
  const seen = new Set<string>();
  let unit: string | undefined,
    triage = false;
  for (const item of qr.item) {
    if (
      !item ||
      !Array.isArray(item.answer) ||
      item.modifierExtension ||
      item.item ||
      seen.has(item.linkId) ||
      item.answer?.length !== 1
    )
      throw invalid();
    seen.add(item.linkId);
    const a = item.answer[0];
    if (
      !a ||
      a.modifierExtension ||
      a.item ||
      Object.keys(a).filter((k) => k.startsWith("value")).length !== 1
    )
      throw invalid();
    if (item.linkId === "responsible-unit") {
      unit = a.valueReference?.reference;
      if (
        typeof unit !== "string" ||
        !/^Organization\/[A-Za-z0-9.-]{1,64}$/.test(unit) ||
        (a.valueReference.type && a.valueReference.type !== "Organization")
      )
        throw invalid();
    } else if (item.linkId === "triage" && typeof a.valueBoolean === "boolean") {
      triage = a.valueBoolean;
    } else throw invalid();
  }
  if (Boolean(unit) === triage) throw invalid();
  return unit;
}

export async function reassignmentWrites(
  tx: TransactionSQL,
  current: any,
  scope: string,
  actor: string,
  qr: any,
  now: Date,
  delegated = false
) {
  const task = "Task/" + current.id;
  const unit = destination(qr, task);
  const context = await issueContext(tx, current, scope, true);
  await authorizeReassignment(tx, actor, current, unit, now, delegated);
  const extension = current.extension.filter((e: any) => e.url !== COMMUNITY.responsibleUnit);
  if (unit) extension.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: unit } });
  const item = unit
    ? [{ linkId: "responsible-unit", answer: [{ valueReference: { reference: unit } }] }]
    : [{ linkId: "triage", answer: [{ valueBoolean: true }] }];
  return issueWrites({ ...current, extension }, actor, now, context, reassign, form, title, item);
}
