// Tracker-only intake. The host authenticates the browser session. The engine
// chooses the audience from the tracker and checks filing rights separately.
import type { SQL, TransactionSQL } from "bun";
import { setVia } from "../../agent/model";
import { issueAgent, type IssueWriter } from "./issueWriter";
import { provenanceAgents } from "../../agent/server";
import { authorizeIntake } from "../../community/intake";
import {
  CS_KIND,
  CS_STATE,
  EXT,
  SYS_ISSUE_KEY,
  SYS_TRACKER_KEY,
  basicToFieldSet,
  basicToTracker,
  basicToWorkflow,
  joinTracker,
  taskTrackerId,
} from "../../model";
import { workflowServer } from "../../workflow/server";
import type { WfDeps } from "../../workflow/server";
import { executeCommand } from "../commit";
import { requireGeneration } from "../generations";
import { SearchError } from "../query";
import { FormFailure } from "../transition";
import { checkCommunityIssue } from "../validation/community";
import {
  isSubsetted,
  parseResource,
  serializeResource,
  validateResource,
} from "../wire";

const unavailable = () => new SearchError("Tracker unavailable", 404);
const invalid = () =>
  new SearchError(
    "Expected tracker, create transition, optional issue type and completed form"
  );
const kind = (r: any, value: string) =>
  r &&
  !r.modifierExtension &&
  !r.implicitRules &&
  !isSubsetted(r) &&
  r.code?.coding?.some((c: any) => c.system === CS_KIND && c.code === value);

function parameters(input: any, submit: boolean) {
  if (
    input.resourceType !== "Parameters" ||
    !Array.isArray(input.parameter) ||
    Object.keys(input).some((k) => !["resourceType", "parameter"].includes(k))
  )
    throw invalid();
  const expected = new Map([
    ["tracker", "valueString"],
    ["transition", "valueCode"],
    ["issueType", "valueCode"],
  ]);
  if (submit) expected.set("questionnaireResponse", "resource");
  const body: Record<string, any> = {};
  for (const p of input.parameter) {
    const field = expected.get(p.name);
    if (!field || Object.keys(p).length !== 2 || !p[field]) throw invalid();
    body[p.name] = p[field];
    expected.delete(p.name);
  }
  if (
    !body.tracker ||
    (submit &&
      body.questionnaireResponse?.resourceType !== "QuestionnaireResponse")
  )
    throw invalid();
  return body;
}

async function target(
  tx: TransactionSQL,
  ctx: IssueWriter,
  key: string,
  write: boolean
) {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)) throw invalid();
  const value = key.toUpperCase();
  const access = await ctx.access(tx);
  if (access.only || !access.scopes.length) throw unavailable();
  const rows = await tx`select r.key,r.scope,v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.kind='Basic' and not r.deleted and r.scope in ${tx(access.scopes)}
      and r.scope <> 'authority' and exists(select from term t where t.key=r.key
      and t.code='identifier' and t.system=${SYS_TRACKER_KEY}
      and t.folded_digest=md5(lower(${value}))::uuid and t.value=${value})
    limit 2 ${write ? tx`for update of r` : tx``}`;
  if (rows.length !== 1) throw unavailable();
  const { scope, key: ref, body } = rows[0];
  const basic = parseResource(body);
  if (!kind(basic, "tracker") || basicToTracker(basic).key !== value)
    throw unavailable();
  await authorizeIntake(tx, ctx.actor, ref, write);
  return { scope, ref, basic };
}

async function prepare(
  tx: TransactionSQL,
  { basic, scope }: Awaited<ReturnType<typeof target>>,
  send?: WfDeps["send"]
) {
  const lock = send ? tx`for share of r` : tx``;
  // Referenced resources must be visible to every reader of the new issue.
  const read = async (path: string): Promise<any> => {
    if (
      path.startsWith("Questionnaire?url=") ||
      path.startsWith("Task?identifier=")
    ) {
      const params = new URLSearchParams(path.split("?")[1]);
      const form = path.startsWith("Questionnaire?");
      const value = form
        ? params.get("url")
        : params.get("identifier")?.split("|")[1];
      if (!value) throw invalid();
      const matches = await tx`select v.body from resource r
        join revision v on v.key=r.key and v.version=r.current_version
        where r.kind=${
          form ? "Questionnaire" : "Task"
        } and not r.deleted and r.scope in ('public',${scope})
        and exists(select from term t where t.key=r.key and t.code=${
          form ? "url" : "identifier"
        }
          and ${form ? tx`true` : tx`t.system=${SYS_ISSUE_KEY}`}
          and t.folded_digest=md5(lower(${value}))::uuid and t.value=${value})
        order by r.key ${lock}`;
      const entry = matches.map((r: any) => ({
        resource: parseResource(r.body),
      }));
      if (!form && entry.length > 1)
        throw new SearchError("Ambiguous issue reference", 422);
      const active = entry.filter((e: any) => e.resource.status === "active");
      if (
        form &&
        new Set(active.map((e: any) => e.resource.version)).size !==
          active.length
      )
        throw new SearchError("Ambiguous creation form", 422);
      return { entry };
    }
    if (!/^(Basic|Task|Practitioner)\/[A-Za-z0-9.-]{1,64}$/.test(path))
      throw new SearchError("Invalid creation dependency", 422);
    const [row] = await tx`select v.body from resource r join revision v
      on v.key=r.key and v.version=r.current_version where r.key=${path}
      and r.scope in ('public',${scope}) and not r.deleted ${lock}`;
    return row && parseResource(row.body);
  };
  const t = basicToTracker(basic);
  const workflow = await read("Basic/" + t.workflow);
  const fields = await read("Basic/" + t.fieldSet);
  if (!kind(workflow, "workflow") || !kind(fields, "field-set"))
    throw unavailable();
  const tracker = joinTracker(
    t,
    basicToWorkflow(workflow),
    basicToFieldSet(fields)
  );
  if (tracker.requiresPage)
    throw new SearchError("This tracker requires a page", 422);
  return workflowServer({
    communityCreate: { tracker },
    read,
    readCached: read,
    deny: (status, msg) => new SearchError(msg, status),
    practitionerName: async (id) =>
      (await read("Practitioner/" + id))?.name?.[0]?.text ?? id,
    send:
      send ??
      (async () => {
        throw Error("Unexpected write during populate");
      }),
  });
}

async function allocate(tx: TransactionSQL, basic: any) {
  const t = basicToTracker(basic);
  const counters = basic.extension.filter(
    (e: any) => e.url === EXT.trackerCounter
  );
  if (
    counters.length !== 1 ||
    !Number.isInteger(counters[0].valueInteger) ||
    t.counter < 0 ||
    t.counter >= 2147483647
  )
    throw new SearchError("Tracker numbering unavailable", 409);
  const value = t.key + "-" + (t.counter + 1);
  const [duplicate] = await tx`select 1 from term t join resource r using(key)
    where r.kind='Task' and t.code='identifier' and t.system=${SYS_ISSUE_KEY}
    and t.folded_digest=md5(lower(${value}))::uuid and t.value=${value} limit 1`;
  if (duplicate) throw new SearchError("Tracker numbering unavailable", 409);
  counters[0].valueInteger++;
  return { system: SYS_ISSUE_KEY, value };
}

export async function intake(
  db: SQL,
  ctx: IssueWriter,
  req: Request,
  submit: boolean
) {
  const url = new URL(req.url);
  let raw: string | undefined;
  let input: any;
  if (!submit && req.method === "GET") {
    input = {
      resourceType: "Parameters",
      parameter: Array.from(url.searchParams, ([name, value]) =>
        name === "tracker"
          ? { name, valueString: value }
          : { name, valueCode: value }
      ),
    };
  } else {
    if (req.method !== "POST" || url.search) throw invalid();
    if (
      !/^application\/(fhir\+)?json(?:\s*;|$)/i.test(
        req.headers.get("content-type") ?? ""
      )
    )
      throw new SearchError("Expected FHIR JSON Parameters", 415);
    raw = await req.text();
    if (Buffer.byteLength(raw) > 1024 * 1024)
      throw new SearchError("Operation too large", 413);
    try {
      input = parseResource(raw);
      validateResource(input);
    } catch {
      throw invalid();
    }
  }
  const body = parameters(input, submit);
  const key = req.headers.get("idempotency-key");
  if (submit && (!key || key.length > 160))
    throw new SearchError("Expected Idempotency-Key");
  const actor = { practitioner: ctx.actor.split("/")[1], method: ctx.method };
  const found = await db.begin(async (tx) => {
    await tx`set transaction isolation level repeatable read read only`;
    await requireGeneration(tx);
    const agent = await issueAgent(tx, ctx);
    const tracker = await target(tx, ctx, body.tracker, false);
    if (submit) return { ...tracker, agent };
    return (await prepare(tx, tracker)).populate(undefined, body, actor);
  });
  if (found instanceof Response) return found;
  const result = await executeCommand(
    db,
    {
      actor: ctx.actor,
      device: found.agent && "Device/" + found.agent.device,
      scope: found.scope,
      base: ctx.base,
      requiredCheck: ctx.requiredCheck,
      key: key!,
    },
    "community-create",
    serializeResource(input),
    async (tx) => {
      // Check the current grant even when a previous receipt is available.
      const agent = await issueAgent(tx, ctx, found.agent);
      const tracker = await target(tx, ctx, body.tracker, true);
      if (tracker.scope !== found.scope || tracker.ref !== found.ref)
        throw unavailable();
      return async () => {
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const time = now.toISOString();
        let bundle: any;
        const wf = await prepare(tx, tracker, async ([issue, record]) => {
          const task = issue.resource;
          task.identifier = [await allocate(tx, tracker.basic)];
          const placement = checkCommunityIssue(task);
          if (
            placement.tracker !== tracker.ref ||
            placement.responsibleUnit ||
            placement.assignee ||
            task.requester?.reference !== ctx.actor ||
            task.status === "completed" ||
            !task.businessStatus?.coding?.some(
              (c: any) => c.system === CS_STATE && c.code
            )
          )
            throw new SearchError(
              "Expected an unassigned issue in triage",
              422
            );
          const proof = {
            resourceType: "Provenance",
            recorded: time,
            activity: {
              coding: [issue.transition.coding],
              text: issue.transition.text,
            },
            agent: provenanceAgents(actor.practitioner, ctx.method, agent),
            target: [issue, record].map((w) => ({ reference: w.fullUrl })),
            entity: [{ role: "source", what: { reference: record.fullUrl } }],
          };
          bundle = {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              ...[issue, record].map((w) => ({
                fullUrl: w.fullUrl,
                resource: setVia(w.resource, agent),
                request: { method: "POST", url: w.type },
              })),
              {
                fullUrl: "urn:uuid:" + crypto.randomUUID(),
                resource: proof,
                request: { method: "POST", url: "Provenance" },
              },
              {
                resource: tracker.basic,
                request: {
                  method: "PUT",
                  url: tracker.ref,
                  ifMatch: 'W/"' + tracker.basic.meta.versionId + '"',
                },
              },
            ],
          };
          return new Response(null, { status: 204 });
        });
        const response = await wf.create(
          parameters(parseResource(raw!), true),
          { ...actor, time }
        );
        if (!response.ok)
          throw new FormFailure(await response.json(), response.status);
        if (!bundle) throw new SearchError("Cannot create issue", 422);
        return bundle;
      };
    }
  );
  // Receipts are scoped to an audience, which may include several trackers.
  // Check even a receipt created before projected forms named the tracker.
  if (taskTrackerId(result.entry[0].resource) !== found.basic.id)
    throw unavailable();
  return new Response(serializeResource(result), {
    headers: {
      "content-type": "application/fhir+json",
      "cache-control": "private, no-store",
    },
  });
}
