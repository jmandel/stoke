// Shared state-preserving operations on Community Tasks. Both actions read
// the locked workflow, record the accepted answers and use the transition
// transaction for Task, QuestionnaireResponse and Provenance.
import type { TransactionSQL } from "bun";
import { COMMUNITY, CS_KIND, CS_RESOLUTION, CS_TRANSITION, CS_STATE, EXT, basicToWorkflow } from "../model";
import { SearchError } from "../engine/query";
import { checkCommunityIssue, InvalidPlacement } from "../engine/validation/community";
import { parseResource } from "../engine/wire";

export async function issueContext(tx: TransactionSQL, current: any, scope: string, write: boolean) {
  let tracker;
  try {
    tracker = checkCommunityIssue(current).tracker;
  } catch (e) {
    if (e instanceof InvalidPlacement)
      throw new SearchError("This issue has no Community workflow", 422);
    throw e;
  }
  // A tracker shares the issue's scope. A workflow may also be public.
  // Pin both current definitions through commit when recording the transfer.
  const definition = async (key: string, kind: "tracker" | "workflow") => {
    const [row] = await tx.unsafe(
      `select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
       where r.key=$1 and r.scope in ($2,$3) and not r.deleted ${write ? "for share of r" : ""}`,
      [key, scope, kind === "workflow" ? "public" : scope]
    );
    const resource = row && parseResource(row.body);
    const codes = resource?.code?.coding?.filter((c: any) => c.system === CS_KIND);
    if (resource?.modifierExtension || codes?.length !== 1 || codes[0].code !== kind)
      throw new SearchError("Issue workflow unavailable", 422);
    return resource;
  };
  const board = await definition(tracker, "tracker");
  const fields = board.extension?.filter((e: any) => e.url === EXT.trackerWorkflow);
  const workflow = fields?.length === 1 && fields[0].valueReference?.reference;
  const states = current.businessStatus.coding?.filter((c: any) => c.system === CS_STATE);
  if (
    !workflow ||
    !/^Basic\/[A-Za-z0-9.-]{1,64}$/.test(workflow) ||
    states?.length !== 1 ||
    !states[0].code
  )
    throw new SearchError("Issue workflow unavailable", 422);
  const model = basicToWorkflow(await definition(workflow, "workflow"));
  const matches = model.states.filter((s) => s.code === states[0].code);
  if (matches.length !== 1) throw new SearchError("Issue workflow unavailable", 422);
  // Like taskStatusOf, a closed issue can take its status from its disposition.
  // Only accept a unique, recognized resolution when one is recorded.
  let expected = matches[0].taskStatus;
  if (matches[0].category === "done" && current.statusReason) {
    const reasons = current.statusReason.coding?.filter((c: any) => c.system === CS_RESOLUTION);
    const choices = model.resolutions.filter(r => r.code === reasons?.[0]?.code);
    if (reasons?.length !== 1 || !reasons[0].code || choices.length !== 1)
      throw new SearchError("Issue workflow unavailable", 422);
    expected = choices[0].taskStatus;
  }
  if (!expected || expected !== current.status)
    throw new SearchError("Issue workflow unavailable", 422);
  return { workflow, state: states[0].code, types: model.types, transitions: model.transitions };
}

export function issueForm(current: any, form: string, title: string, item: any[], answers: any[] = []) {
  const canonical = form + "|" + COMMUNITY.version;
  const questionnaire = {
    resourceType: "Questionnaire",
    url: form,
    version: COMMUNITY.version,
    status: "active",
    title,
    item,
  };
  const response = {
    resourceType: "QuestionnaireResponse",
    questionnaire: canonical,
    status: "in-progress",
    subject: { reference: "Task/" + current.id },
    ...(answers.length ? { item: answers } : {}),
  };
  return Response.json(
    {
      resourceType: "Parameters",
      parameter: [
        { name: "questionnaire", resource: questionnaire },
        { name: "response", resource: response },
      ],
    },
    { headers: { "content-type": "application/fhir+json", "cache-control": "private, no-store" } }
  );
}

export function issueWrites(
  edited: any, actor: string, now: Date, { workflow, state }: { workflow: string; state: string },
  code: string, form: string, title: string, item: any[]
) {
  const time = now.toISOString();
  const task = "Task/" + edited.id;
  const extension = edited.extension.filter((e: any) => e.url !== EXT.modifiedBy);
  extension.push({ url: EXT.modifiedBy, valueReference: { reference: actor } });
  const resource = { ...edited, extension, lastModified: time };
  checkCommunityIssue(resource);
  const record = {
    resourceType: "QuestionnaireResponse",
    questionnaire: form + "|" + COMMUNITY.version,
    status: "completed",
    subject: { reference: task },
    authored: time,
    author: { reference: actor },
    extension: [
      {
        url: EXT.transitionRecord,
        extension: [
          { url: "workflow", valueReference: { reference: workflow } },
          { url: "code", valueCode: code },
          { url: "from", valueCode: state },
          { url: "to", valueCode: state },
        ],
      },
    ],
    item,
  };
  return [
    {
      resource,
      transition: { coding: { system: CS_TRANSITION, code, display: title }, text: title },
    },
    { fullUrl: "urn:uuid:" + crypto.randomUUID(), resource: record },
  ];
}
