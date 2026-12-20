import { editIssue, editWrites } from "../community/issueEdit";
import { reassign, reassignmentWrites } from "../community/reassignment";
import { authorizeDecision } from "../community/authority";
import { checkCommunityIssue } from "./validation/community";
import { checkIssue } from "./validation/issue";
import type { RequiredCheck } from "./validation";
// Trusted host boundary for the existing Stoke workflow. No caller-supplied
// Task, Provenance, import mode, clock or authorization facts.
import type { SQL, TransactionSQL } from "bun";
import { workflowServer } from "../workflow/server";
import type { Agent } from "../agent/server";
import { provenanceAgents } from "../agent/server";
import { setVia } from "../agent/model";
import { executeCommand } from "./commit";
import type { Principal } from "./access";
import { resolveAccess } from "./access";
import { SearchError } from "./query";
import { parseResource, serializeResource } from "./wire";

// Only the trusted workflow may supply item-level feedback. Internal
// validator errors and database diagnostics never pass through this type.
export class FormFailure extends SearchError {
  constructor(readonly outcome: unknown, status: number) {
    super("Workflow rejected the response", status);
  }
}

type Session = {
  principal: Principal;
  method: "picked" | "github" | "token";
  agent?: Agent;
};
type Decision = {
  preview?: boolean;
  task: string;
  ifMatch: string;
  transition: string;
  questionnaireResponse: any;
  key: string;
};
type Authority = {
  communityDecisions?: boolean;
  explicitKey?: boolean;
  requiredCheck?: RequiredCheck;
  base?: string;
  scope: string;
  practitioner: string;
  device?: string;
  // Re-read a trusted credential on every retry, including receipt replay.
  committed?(sent: any, current: any): void;
  authenticate(tx: TransactionSQL): Promise<Session | null>;
};

// New commands require an explicit retry key across lost acknowledgments.
// Existing clients can continue to submit older transitions without a key.
export function transitionKey(
  request: Request,
  code: string,
  preview: boolean
) {
  const key = request.headers.get("idempotency-key");
  if (key === null) {
    if (!preview && (code === reassign || code === editIssue))
      throw new SearchError("Expected Idempotency-Key", 400);
    return crypto.randomUUID();
  }
  if (!key || key.length > 160) throw new SearchError("Invalid operation key");
  return key;
}

export async function transition(db: SQL, auth: Authority, input: Decision) {
  const { task, ifMatch, transition, key } = input;
  if (
    !/^Task\/[a-zA-Z0-9.-]{1,64}$/.test(task) ||
    !/^W\/"[1-9]\d*"$/.test(ifMatch) ||
    !key ||
    !transition ||
    input.questionnaireResponse?.resourceType !== "QuestionnaireResponse"
  )
    throw new SearchError(
      "Expected a versioned Task, transition, response and operation key"
    );
  const raw = serializeResource(input.questionnaireResponse);
  const { scope, practitioner: actor, device } = auth;
  if (scope === "authority") throw new SearchError("Unavailable", 404);
  let notify: (() => void) | undefined;
  const result = await executeCommand(
    db,
    {
      scope,
      actor,
      device,
      key,
      preview: input.preview,
      requiredCheck: auth.requiredCheck,
      base: auth.base,
    },
    "transition",
    JSON.stringify([task, ifMatch, transition, raw]),
    async (tx) => {
      notify = undefined; // discard any aborted attempt
      await tx`select generation from decision_guard for share`;
      const session = await auth.authenticate(tx);
      if (
        !session ||
        session.principal.practitioner !== actor ||
        !/^Practitioner\/[a-zA-Z0-9.-]{1,64}$/.test(actor)
      )
        throw new SearchError("Session unavailable", 401);
      const { principal, method, agent } = session;
      const delegated = !!agent || !!principal.delegation;
      const who = actor.split("/")[1];
      if (
        agent
          ? method !== "token" ||
            "Device/" + agent.device !== device ||
            agent.owner !== who ||
            agent.scope.kind !== "issue" ||
            "Task/" + agent.scope.id !== task
          : !!device || !["picked", "github"].includes(method)
      )
        throw new SearchError("Unsupported grant", 403);
      if (
        principal.delegation &&
        (principal.delegation.scope !== scope ||
          (principal.delegation.issue !== undefined &&
            principal.delegation.issue !== task))
      )
        throw new SearchError("Outside delegated scope", 403);
      const access = await resolveAccess(tx, principal);
      if (
        !access.scopes.includes(scope) ||
        (scope !== "public" && access.only && !access.only.includes(task))
      )
        throw new SearchError("Unavailable", 404);

      // Internal reads are confined to the target's scope and shared facts.
      // The workflow can only look up a form by its canonical URL.
      const read = async (path: string): Promise<any> => {
        if (path.startsWith("Questionnaire?url=")) {
          const url = new URLSearchParams(path.split("?")[1]).get("url");
          const forms =
            await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
            join term t on t.key=r.key and t.code='url'
              and t.folded_digest=md5(lower(${url}::text))::uuid and t.value=${url}
            where r.kind='Questionnaire' and r.scope in ('public',${scope}) and not r.deleted
            order by r.key for share of r`;
          return {
            entry: forms.map((f: any) => ({ resource: parseResource(f.body) })),
          };
        }
        if (
          !/^(Task|Basic|Group|Practitioner|Device)\/[a-zA-Z0-9.-]{1,64}$/.test(
            path
          )
        )
          throw new SearchError("Unsupported workflow dependency", 422);
        const [row] =
          await tx`select r.scope,v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
        where r.key=${path} and (r.scope in ('public',${scope}) or (r.scope='authority' and r.key=${
            device ?? null
          })) and not r.deleted for share of r`;
        if (!row || (path === task && row.scope !== scope)) return;
        return parseResource(row.body);
      };
      // Reserve the write lock directly. Two voters upgrading shared locks
      // would otherwise wait on PostgreSQL's deadlock detector.
      await tx`select key from resource where key=${task} and scope=${scope} for update`;
      const current = await read(task);
      if (!current) throw new SearchError("Unavailable", 404);
      const identity = await read(actor);
      const isPgToken = Boolean(agent && principal.epoch === "pg");
      if (
        !identity ||
        identity.active === false ||
        (device && !isPgToken && (await read(device))?.status !== "active")
      )
        throw new SearchError("Identity unavailable", 403);
      return async () => {
        if (ifMatch !== 'W/"' + current.meta.versionId + '"')
          throw new SearchError("Stale decision", 412);
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const time = now.toISOString();
        let communityDecision = false;
        const wf = workflowServer({
          // A delegated reader of this issue may have no grant to another
          // issue in the very same tracker. Only public targets qualify.
          readPublicDuplicate: async reference => {
            const [row] = await tx`select v.body from resource r
              join revision v on v.key=r.key and v.version=r.current_version
              where r.key=${reference} and r.kind='Task' and r.scope='public'
                and not r.deleted for share of r`;
            return row && parseResource(row.body);
          },
          authorizeCommunityDecision: async (stored, code) => {
            if (!auth.communityDecisions || stored.id !== current.id || code !== transition)
              throw new SearchError("Decision unavailable", 403);
            if (!input.preview && !auth.explicitKey) throw new SearchError("Expected Idempotency-Key", 400);
            const choices = await authorizeDecision(tx, actor, stored, code, now, true, delegated);
            communityDecision = true;
            return choices;
          },
          read,
          readCached: read,
          practitionerName: async (id) =>
            (await read("Practitioner/" + id))?.name?.[0]?.text ?? id,
          deny: (status, msg) => new SearchError(msg, status),
          send: async () => {
            throw Error("Unexpected nested write");
          },
        });
        let bundle: any;
        const assemble = async ([update, record]: any[]) => {
          const fullUrl = record.fullUrl;
          const proof = {
            resourceType: "Provenance",
            recorded: time,
            activity: {
              coding: [update.transition.coding],
              text: update.transition.text,
            },
            agent: provenanceAgents(who, method, agent),
            target: [{ reference: task }, { reference: fullUrl }],
            entity: [{ role: "source", what: { reference: fullUrl } }],
          };
          bundle = {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              {
                request: { method: "PUT", url: task, ifMatch },
                resource: setVia(update.resource, agent),
              },
              {
                fullUrl,
                request: { method: "POST", url: "QuestionnaireResponse" },
                resource: setVia(record.resource, agent),
              },
              {
                fullUrl: "urn:uuid:" + crypto.randomUUID(),
                request: { method: "POST", url: "Provenance" },
                resource: proof,
              },
            ],
          };
          return new Response(null, { status: 204 });
        };
        const qr = parseResource(raw);
        if (transition === editIssue && !auth.communityDecisions) throw new SearchError("Edit unavailable", 403);
        const amend = transition === editIssue ? editWrites : transition === reassign ? reassignmentWrites : undefined;
        const response = amend
            ? await assemble(await amend(tx, current, scope, actor, qr, now, delegated))
            : await wf.transition(
                task.split("/")[1],
                { transition, questionnaireResponse: qr },
                { practitioner: who, method, agent, time },
                ifMatch,
                assemble
              );
        if (!response.ok && [400, 409, 422].includes(response.status)) {
          const outcome: any = await response.json();
          if (outcome.resourceType === "OperationOutcome")
            throw new FormFailure(outcome, response.status);
        }
        if (!response.ok || !bundle)
          throw new SearchError(
            "Workflow rejected the response",
            response.ok ? 422 : response.status
          );
        if (!amend) {
          const changed = bundle.entry.find((e: any) => e.request.url === task)?.resource;
          if (communityDecision) checkCommunityIssue(changed);
          else checkIssue(changed);
        }
        notify = () => auth.committed?.(bundle, current);
        return bundle;
      };
    }
  );
  if (!input.preview) notify?.();
  return result;
}
