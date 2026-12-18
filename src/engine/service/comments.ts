// A discussion follows its issue. Look up its audience through the caller's
// current access before choosing a writer, then check again under the write
// lock, including when returning a receipt for a lost response.
import type { SQL, TransactionSQL } from "bun";
import { setVia } from "../../agent/model";
import { issueAgent, type IssueWriter } from "./issueWriter";
import { provenanceAgents } from "../../agent/server";
import { addInvolved, commentPeople, involvedOf, taskTrackerId } from "../../model";
import { operationCoding } from "../../provenance";
import { executeCommand } from "../commit";
import { SearchError } from "../query";
import {
  isSubsetted,
  parseResource,
  serializeResource,
  validateResource,
} from "../wire";

const unavailable = () => new SearchError("Unavailable", 404);
const invalid = () =>
  new SearchError("Expected a text comment on one issue", 422);
const practitioner = /^Practitioner\/[A-Za-z0-9.-]{1,64}$/;

function needsInvolvedUpdate(task: any, people: string[]): boolean {
  const have = new Set(involvedOf(task));
  return people.some((id) => /^[A-Za-z0-9.-]{1,64}$/.test(id) && !have.has(id));
}

export async function issueComment(
  db: SQL,
  ctx: IssueWriter,
  req: Request,
  path: string
) {
  const create = req.method === "POST";
  if (
    new URL(req.url).search ||
    req.headers.has("if-none-exist") ||
    req.headers.has("if-none-match")
  )
    throw new SearchError("Conditional comment writes are unsupported");
  if (
    !/^application\/(fhir\+)?json(?:\s*;|$)/i.test(
      req.headers.get("content-type") ?? ""
    )
  )
    throw new SearchError("Expected FHIR JSON", 415);
  const key = req.headers.get("idempotency-key") ?? undefined;
  const match = req.headers.get("if-match");
  if (create && match) throw new SearchError("If-Match applies to edits only");
  if (!create && !/^W\/"[1-9][0-9]*"$/.test(match ?? ""))
    throw new SearchError("Supply the current comment ETag", 428);
  if (key !== undefined && (!key || key.length > 255))
    throw new SearchError("Invalid Idempotency-Key");
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 1024 * 1024)
    throw new SearchError("Comment too large", 413);
  let input;
  try {
    input = parseResource(raw);
    validateResource(input);
  } catch {
    throw invalid();
  }
  const parent = input.partOf?.[0]?.reference;
  if (
    input.resourceType !== "Communication" ||
    input.status !== "completed" ||
    input.partOf?.length !== 1 ||
    !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(parent ?? "") ||
    input.payload?.length !== 1 ||
    !input.payload[0].contentString?.trim() ||
    (input.sender && input.sender.reference !== ctx.actor) ||
    input.recipient?.some((r: any) => !practitioner.test(r.reference ?? "")) ||
    input.modifierExtension ||
    input.implicitRules ||
    isSubsetted(input) ||
    (create
      ? Object.keys(input).some(
          (k) =>
            ![
              "resourceType",
              "status",
              "sender",
              "partOf",
              "recipient",
              "payload",
            ].includes(k)
        )
      : "Communication/" + input.id !== path)
  )
    throw invalid();

  const candidatePeople = commentPeople({
    sender: { reference: ctx.actor },
    recipient: input.recipient,
  });

  async function issue(tx: TransactionSQL, lock: "none" | "share" | "update") {
    const access = await ctx.access(tx);
    if (access.only || !access.scopes.length) throw unavailable();
    const [row] =
      await tx`select r.scope,v.body from resource r join revision v on r.key=v.key and v.version=r.current_version
        where r.key=${parent} and not r.deleted and r.scope<>'authority' and r.scope in ${tx(
        access.scopes
      )}
        ${lock === "update" ? tx`for update of r` : lock === "share" ? tx`for share of r` : tx``}`;
    if (!row) throw unavailable();
    const task = parseResource(row.body);
    if (!taskTrackerId(task)) throw unavailable();
    return { scope: row.scope, task };
  }
  const { scope, initial, task: preflightTask } = await db.begin(
    "isolation level repeatable read read only",
    async (tx) => {
      const initial = await issueAgent(tx, ctx);
      return { ...(await issue(tx, "none")), initial };
    }
  );
  // Predict whether this comment will add a new participant to the parent Task so
  // concurrent comments by already-involved users take FOR SHARE (no serialization
  // and no FOR SHARE -> FOR UPDATE upgrade deadlock).
  let wantUpdateLock = needsInvolvedUpdate(preflightTask, candidatePeople);
  const result = await executeCommand(
    db,
    {
      actor: ctx.actor,
      device: initial && "Device/" + initial.device,
      base: ctx.base,
      scope,
      key,
      requiredCheck: ctx.requiredCheck,
    },
    "issue-comment",
    JSON.stringify([path, match, raw]),
    async (tx) => {
      const agent = await issueAgent(tx, ctx, initial);
      let current = await issue(tx, wantUpdateLock ? "update" : "share");
      if (current.scope !== scope) throw unavailable();
      if (!wantUpdateLock && needsInvolvedUpdate(current.task, candidatePeople)) {
        // Rare race: involved list changed between pre-flight and lock acquisition.
        wantUpdateLock = true;
        current = await issue(tx, "update");
        if (current.scope !== scope) throw unavailable();
      }
      let previous: any;
      if (!create) {
        const [row] =
          await tx`select v.body from resource r join revision v on r.key=v.key and v.version=r.current_version
        where r.key=${path} and not r.deleted and r.scope=${scope} for update of r`;
        if (!row) throw unavailable();
        previous = parseResource(row.body);
        if (
          previous.partOf?.length !== 1 ||
          previous.partOf[0].reference !== parent
        )
          throw unavailable();
        if (previous.sender?.reference !== ctx.actor)
          throw new SearchError("Only the author can edit this comment", 403);
        if (
          previous.status !== "completed" ||
          previous.payload?.length !== 1 ||
          !previous.payload[0].contentString ||
          previous.implicitRules ||
          previous.modifierExtension
        )
          throw invalid();
      }
      // A writer may have waited on the issue or comment after reading
      // access. Pin that evidence before returning even a saved receipt.
      // A changed row forces a fresh serializable attempt and authorization.
      const [author] = await tx`select key from resource
        where key=${ctx.actor} and scope='public' and not deleted for share`;
      if (!author) throw new SearchError("Credential unavailable", 401);
      if (scope !== "public")
        await tx`select generation from decision_guard for share`;
      return async () => {
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const recorded = now.toISOString();
        const target = create ? "urn:uuid:" + crypto.randomUUID() : path;
        // An edit retains original authorship, timestamp and source metadata.
        const resource = {
          ...(previous ?? {
            resourceType: "Communication",
            status: "completed",
            sender: { reference: ctx.actor },
            partOf: [{ reference: parent }],
            sent: recorded,
          }),
          recipient: input.recipient?.map((r: any) => ({
            reference: r.reference,
          })),
          payload: [{ contentString: input.payload[0].contentString }],
        };
        const proof = (ref: string, action: "CREATE" | "UPDATE") => ({
          resource: {
            resourceType: "Provenance",
            recorded,
            target: [{ reference: ref }],
            activity: { coding: [operationCoding(action)] },
            agent: provenanceAgents(ctx.actor.split("/")[1], ctx.method, agent),
          },
          request: { method: "POST", url: "Provenance" },
        });
        const entry: any[] = [
          {
            ...(create && { fullUrl: target }),
            resource: setVia(resource, agent),
            request: {
              url: path,
              method: req.method,
              ...(!create && { ifMatch: match }),
            },
          },
          proof(target, create ? "CREATE" : "UPDATE"),
        ];
        if (addInvolved(current.task, commentPeople(resource))) {
          entry.push(
            {
              resource: setVia(current.task, agent),
              request: {
                method: "PUT",
                url: parent,
                ifMatch: 'W/"' + current.task.meta.versionId + '"',
              },
            },
            proof(parent, "UPDATE")
          );
        }
        return { resourceType: "Bundle", type: "transaction", entry };
      };
    }
  );
  const { resource, response } = result.entry[0];
  return new Response(serializeResource(resource), {
    status: create ? 201 : 200,
    headers: {
      "content-type": "application/fhir+json",
      "cache-control": "private, no-store",
      etag: response.etag,
      location: ctx.base + "/" + response.location,
    },
  });
}
