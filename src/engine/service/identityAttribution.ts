// A case-local interpretation of a single imported event. Never use this as
// an identity binding, or for sign-in, authorization or an original signature.
import type { TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { authMethodExtension } from "../../agent/model";
import { reviewScope } from "../../community/account";
import { NS } from "../../model";
import { participantSystem } from "../../provenance";
import { readFieldChange, sourceFieldTag } from "../../workflow/source-field";
import { SearchError } from "../query";
import { isSubsetted, parseResource } from "../wire";

type Citation = { key: string; version: number };
const versioned = (c: Citation) => c.key + "/_history/" + c.version;
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const conflict = () => new SearchError("No eligible imported attribution for this case", 409);
const system = NS + "/CodeSystem/historical-attribution";
const ext = NS + "/StructureDefinition/attribution-";
const ref = (name: string, reference: string) => ({ name, valueReference: { reference } });

// Limit the first operation to the exact supplemental Jira field author
// shape. A name, a signed vote or a general Task observation is never enough.
function sourceIssue(event: any, original: string) {
  const author = event?.agent?.[0];
  if (
    event?.resourceType !== "Provenance" ||
    event.modifierExtension ||
    event.implicitRules ||
    event.signature ||
    isSubsetted(event) ||
    !isDeepStrictEqual(event.meta?.tag, [sourceFieldTag]) ||
    event.target?.length !== 1 ||
    event.entity?.length !== 1 ||
    event.entity[0].role !== "source" ||
    event.entity[0].agent ||
    event.activity?.coding?.length !== 1 ||
    event.agent?.length !== 1 ||
    !isDeepStrictEqual(author, {
      who: { reference: original, display: author?.who?.display },
      extension: [authMethodExtension("import")],
      type: { coding: [{ system: participantSystem, code: "author", display: "Author" }] },
    })
  )
    throw conflict();
  const change = readFieldChange(event);
  const parts = /^(jira-[a-z]+-\d+)-field-(\d+)-\d+$/.exec(event.id);
  if (!change || !parts || change.target !== "Task/" + parts[1] || change.history !== parts[2]) throw conflict();
  return change.target;
}

export async function attributionPlan(
  tx: TransactionSQL,
  actor: string,
  task: any,
  proposal: { action: string; refs: Citation[] },
  current: boolean,
  lock: boolean,
  validUntil?: string
) {
  const [a, b, citation] = proposal.refs;
  const [source, destination] = proposal.action === "merge-people" ? [b, a] : [a, b];
  const event = versioned(citation),
    original = versioned(source),
    proposed = versioned(destination);
  if (task.status !== "requested" || !citation.key.startsWith("Provenance/")) throw conflict();
  const [row] =
    await tx`select body from revision where scope='public' and key=${citation.key} and version=${citation.version}`;
  if (!row?.body) throw conflict();
  const issue = sourceIssue(parseResource(row.body), source.key);
  const [visible] = await tx`select 1 from resource where key=${issue} and scope='public' and not deleted
    ${lock ? tx`for share` : tx``}`;
  if (!visible) throw conflict();

  // One protected, versioned head per source event across competing cases.
  // The conditional first PUT also serializes two simultaneous first claims.
  const id = "attr-" + hash(citation.key).slice(0, 48),
    key = "Basic/" + id;
  const [head] = await tx`select v.body,r.current_version from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${key} and r.scope=${reviewScope} and not r.deleted
    ${lock ? tx`for update of r` : tx``}`;
  const previous = head && parseResource(head.body);
  const applied = previous?.code?.coding?.[0]?.code === "apply";
  const caseRef = "Task/" + task.id;
  if (
    previous &&
    (previous.code?.coding?.length !== 1 ||
      previous.code.coding[0].system !== system ||
      (!applied && previous.code.coding[0].code !== "reverse") ||
      previous.modifierExtension ||
      previous.implicitRules ||
      isSubsetted(previous))
  )
    throw conflict();
  if (
    applied !== !!task.output ||
    (applied &&
      (previous.subject?.reference !== event ||
        previous.extension?.find((x: any) => x.url === ext + "original")?.valueReference?.reference !== original ||
        previous.extension?.find((x: any) => x.url === ext + "case")?.valueReference?.reference !== caseRef ||
        previous.extension?.find((x: any) => x.url === ext + "effective")?.valueReference?.reference !== proposed ||
        task.output[0].valueReference?.reference !== proposed))
  )
    throw conflict();
  // A changed person or citation invalidates a proposal. Existing decisions
  // remain inspectable and reversible against their exact original versions.
  if (!applied && !current) throw new SearchError("A reviewed version changed", 412);
  const decision = applied ? "reverse" : "apply";
  const effective = applied ? proposed : original,
    next = applied ? original : proposed;
  const [{ now }] = await tx`select clock_timestamp() as now`;
  const limit = now.getTime() + 15 * 60_000;
  const expires = validUntil ?? new Date(limit).toISOString();
  if (!(Date.parse(expires) > now.getTime() && Date.parse(expires) <= limit))
    throw new SearchError("Refresh the expired attribution plan", 412);
  const parameter = [
    ref("case", caseRef + "/_history/" + task.meta.versionId),
    ref("reviewer", actor),
    ref("event", event),
    ref("original", original),
    ref("effective", effective),
    ref("proposed", next),
    { name: "decision", valueCode: decision },
    { name: "expires", valueInstant: expires },
  ];
  const digest = hash(["jira-field-attribution-v1", parameter, task.input, head?.current_version ?? 0]);
  return {
    parameters: { resourceType: "Parameters", parameter: [...parameter, { name: "digest", valueString: digest }] },
    confirm(choice: string, expected: string) {
      if (choice !== decision || expected !== digest) throw new SearchError("Refresh the reviewed attribution plan", 412);
      if (applied) delete task.output;
      else
        task.output = [{ type: { text: "Private historical attribution only" }, valueReference: { reference: proposed } }];
      return {
        resource: {
          resourceType: "Basic",
          id,
          code: { coding: [{ system, code: decision }] },
          subject: { reference: event },
          author: { reference: actor },
          created: now.toISOString().slice(0, 10),
          extension: [
            { url: ext + "case", valueReference: { reference: caseRef } },
            { url: ext + "original", valueReference: { reference: original } },
            { url: ext + "effective", valueReference: { reference: next } },
            { url: ext + "digest", valueString: digest },
            { url: ext + "expires", valueInstant: expires },
          ],
        },
        request: {
          method: "PUT",
          url: key,
          ...(head ? { ifMatch: 'W/"' + head.current_version + '"' } : { ifNoneMatch: "*" }),
        },
      };
    },
  };
}
