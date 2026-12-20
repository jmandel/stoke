// Unified serializable PostgreSQL command for direct Task edits (PATCH and PUT,
// single resource or atomic batch). Replaces bespoke edit-issue / reassign-unit ops.
import type { SQL, TransactionSQL } from "bun";
import { setVia } from "../agent/model";
import { provenanceAgents, type Agent } from "../agent/server";
import { isIdentityScope } from "../community/account";
import { active, authorizeEdit, authorizeReassignment, authorizeSpaceMove } from "../community/authority";
import { classifyTaskEdit } from "../community/taskDiff";
import { isFillForm, requestedForm } from "../forms/requests";
import {
  addInvolved,
  basicToFieldSet,
  basicToTracker,
  basicToWorkflow,
  CS_KIND,
  EXT,
  involvedOf,
  joinTracker,
  taskTrackerId,
  type Tracker,
} from "../model";
import { stampNarrative } from "../narrative";
import { applyPatch, PatchConflict, PatchError, patchProvenanceExt, type Patch } from "../patch";
import { autoVersion as AUTO_VERSION, operationCoding } from "../provenance";
import { submissionError } from "../wiki/submission";
import { resolveAccess, type Principal } from "./access";
import { authorityScope, isUserScope, subscriptionScope } from "./access/policy";
import { executeCommand } from "./commit";
import { SearchError } from "./query";
import type { RequiredCheck } from "./validation";
import { checkCommunityIssue, InvalidPlacement } from "./validation/community";
import { checkIssue } from "./validation/issue";
import { cloneResource, parseResource, serializeJson, serializeResource, validateResource } from "./wire";

export type TaskEditSession = {
  principal: Principal;
  method: "picked" | "github" | "token";
  agent?: Agent;
  restrictAccess?: (access: Awaited<ReturnType<typeof resolveAccess>>) => Awaited<ReturnType<typeof resolveAccess>>;
};

export type TaskEditInput = {
  task: string;
  method: "PATCH" | "PUT";
  ifMatch?: string;
  patch?: Patch;
  resource?: any;
};

export type TaskEditAuth = {
  scope: string;
  base?: string;
  practitioner: string;
  device?: string;
  key?: string;
  requiredCheck?: RequiredCheck;
  committed?(sent: any, committedRes: any, originals: Map<string, any>): void;
  authenticate(tx: TransactionSQL): Promise<TaskEditSession | null>;
};

const TASK_REF_RE = /^Task\/[A-Za-z0-9.-]{1,64}$/;
const ACTOR_RE = /^Practitioner\/[A-Za-z0-9.-]{1,64}$/;
const kindOf = (b: any) => b?.code?.coding?.find((c: any) => c.system === CS_KIND)?.code as string | undefined;

function parseIfMatch(raw: string): string | undefined {
  const m = /^W\/"([1-9]\d*)"$/.exec(raw) ?? /^"([1-9]\d*)"$/.exec(raw) ?? /^([1-9]\d*)$/.exec(raw);
  return m?.[1];
}

function dedupeLinksAndStripModifiedBy(extensions: any[] | undefined): any[] {
  const seen = new Set<string>();
  return (extensions ?? []).filter((e: any) => {
    if (e?.url === EXT.modifiedBy) return false;
    if (e?.url === EXT.link) {
      const k = `${e.extension?.find((x: any) => x?.url === "type")?.valueCode}|${e.extension?.find((x: any) => x?.url === "target")?.valueReference?.reference}`;
      if (seen.has(k)) return false;
      seen.add(k);
    }
    return true;
  });
}

export async function editTasks(db: SQL, auth: TaskEditAuth, edits: TaskEditInput[]) {
  if (!edits.length) throw new SearchError("Expected at least one Task edit", 400);
  const seen = new Set<string>();
  for (const e of edits) {
    if (!TASK_REF_RE.test(e.task)) throw new SearchError("Invalid Task reference", 400);
    if (seen.has(e.task)) throw new SearchError("Duplicate Task in batch", 400);
    seen.add(e.task);
    if (e.method === "PATCH" && !e.patch) throw new SearchError("Expected a patch document", 400);
    if (e.method === "PUT") {
      if (e.resource?.resourceType !== "Task") throw new SearchError("Expected a Task resource", 400);
      // Uniform optimistic concurrency across every HTTP entry point (single & batch).
      if (!e.ifMatch) throw new SearchError("PUT Task requires If-Match", 428);
    }
    if (e.ifMatch && !parseIfMatch(e.ifMatch)) throw new SearchError("Invalid If-Match header", 400);
  }
  const { scope, practitioner: actor, device } = auth;
  if (scope === authorityScope || scope === subscriptionScope || isIdentityScope(scope) || isUserScope(scope)) {
    throw new SearchError("Unavailable", 404);
  }
  const key = auth.key || crypto.randomUUID();
  const digest = serializeJson(
    edits.map((e) => [e.task, e.method, e.ifMatch ?? null, e.patch ?? serializeResource(e.resource)]),
  );

  type Slot = { kind: "unchanged"; entry: any } | { kind: "changed"; taskIndex: number };
  let slots: Slot[] = [];
  let notify: ((committedRes: any) => void) | undefined;
  const formatCallerBundle = (committedRes: any) => ({
    ...committedRes,
    entry: slots.map((s) => (s.kind === "unchanged" ? s.entry : committedRes.entry[s.taskIndex])),
  });
  class NoOpResult {
    constructor(readonly bundle: any) {}
  }
  let result: any;
  try {
    result = await executeCommand(
    db,
    {
      scope,
      actor,
      device,
      key,
      requiredCheck: auth.requiredCheck,
      base: auth.base,
      formatReceipt: (committedRes) => (slots.length === edits.length ? formatCallerBundle(committedRes) : committedRes),
    },
    "edit-task",
    digest,
    async (tx) => {
      notify = undefined;
      slots = [];
      await tx`select generation from decision_guard for share`;
      const session = await auth.authenticate(tx);
      if (!session || session.principal.practitioner !== actor || !ACTOR_RE.test(actor)) {
        throw new SearchError("Session unavailable", 401);
      }
      const { principal, method, agent } = session;
      const delegated = Boolean(agent || principal.delegation);
      const who = actor.slice("Practitioner/".length);
      if (agent) {
        if (method !== "token" || "Device/" + agent.device !== device || agent.owner !== who) {
          throw new SearchError("Unsupported grant", 403);
        }
        if (agent.scope.kind === "issue") {
          if (edits.length !== 1 || "Task/" + agent.scope.id !== edits[0].task) {
            throw new SearchError("Outside delegated issue", 403);
          }
        } else if (agent.scope.kind === "issues") {
          const allowedIds = agent.scope.ids;
          if (!edits.every((e) => allowedIds.includes(e.task.slice("Task/".length)))) {
            throw new SearchError("Outside delegated issues", 403);
          }
        } else if (agent.scope.kind !== "all-issues" && agent.scope.kind !== "account" && agent.scope.kind !== "space") {
          throw new SearchError("Outside delegated scope", 403);
        }
      } else if (device || !["picked", "github"].includes(method)) {
        throw new SearchError("Unsupported grant", 403);
      }
      if (
        principal.delegation &&
        (principal.delegation.scope !== scope ||
          (principal.delegation.issue !== undefined &&
            (edits.length !== 1 || principal.delegation.issue !== edits[0].task)))
      ) {
        throw new SearchError("Outside delegated scope", 403);
      }

      const rawAccess = await resolveAccess(tx, principal);
      const access = session.restrictAccess ? session.restrictAccess(rawAccess) : rawAccess;
      if (!access.scopes.includes(scope)) throw new SearchError("Unavailable", 404);
      if (scope !== "public" && access.only) {
        for (const e of edits) {
          if (!access.only.includes(e.task)) throw new SearchError("Unavailable", 404);
        }
      }

      const readTx = async (path: string): Promise<any> => {
        if (!/^(Task|Basic|Group|Practitioner|Device|Composition)\/[A-Za-z0-9.-]{1,64}(?:\/_history\/[0-9]+)?$/.test(path)) {
          return undefined;
        }
        const hist = /^(Composition\/[A-Za-z0-9.-]{1,64})\/_history\/([0-9]+)$/.exec(path);
        if (hist) {
          const [row] = await tx`
            select v.body from resource r join revision v on v.key = r.key and v.version = ${Number(hist[2])}
            where r.key = ${hist[1]} and r.scope in ('public', ${scope}) and not r.deleted for share of r`;
          return row && parseResource(row.body);
        }
        const [row] = await tx`
          select r.scope, v.body from resource r join revision v on v.key = r.key and v.version = r.current_version
          where r.key = ${path} and (r.scope in ('public', ${scope}) or (r.scope = 'authority' and r.key = ${device ?? null}))
            and not r.deleted for share of r`;
        return row && parseResource(row.body);
      };

      const formExists = async (canonical: string | undefined): Promise<boolean> => {
        if (typeof canonical !== "string") return false;
        const [url, ver, extra] = canonical.split("|");
        if (!url || ver === "" || extra !== undefined) return false;
        const rows = await tx`
          select v.body from resource r join revision v on v.key = r.key and v.version = r.current_version
          join term t on t.key = r.key and t.code = 'url'
            and t.folded_digest = md5(lower(${url}::text))::uuid and t.value = ${url}
          where r.kind = 'Questionnaire' and r.scope in ('public', ${scope}) and not r.deleted for share of r`;
        return rows.some((row: any) => {
          const q = parseResource(row.body);
          return !ver || q.version === ver;
        });
      };

      // Lock target Tasks in deterministic sorted key order to prevent deadlocks.
      const sortedKeys = edits.map((e) => e.task).sort();
      const locked = await tx`
        select r.key, r.scope, r.current_version, v.body
        from resource r join revision v on v.key = r.key and v.version = r.current_version
        where r.key in (select jsonb_array_elements_text(${JSON.stringify(sortedKeys)}::text::jsonb))
          and r.kind = 'Task' and not r.deleted
        order by r.key for update of r`;
      const originals = new Map<string, any>();
      for (const row of locked) {
        if (row.scope !== scope) throw new SearchError("Unavailable", 404);
        originals.set(row.key, parseResource(row.body));
      }
      if (originals.size !== edits.length) throw new SearchError("Unavailable", 404);

      const identity = await readTx(actor);
      const isPgToken = Boolean(agent && principal.epoch === "pg");
      if (!identity || !active(identity) || (device && !isPgToken && (await readTx(device))?.status !== "active")) {
        throw new SearchError("Identity unavailable", 403);
      }

      const trackerCache = new Map<string, Tracker>();
      const loadTracker = async (id: string): Promise<Tracker> => {
        const cached = trackerCache.get(id);
        if (cached) return cached;
        const b = await readTx("Basic/" + id);
        if (kindOf(b) !== "tracker") throw new SearchError(`Basic/${id} is not a tracker`, 422);
        const t = basicToTracker(b);
        const [w, f] = await Promise.all([readTx("Basic/" + t.workflow), readTx("Basic/" + t.fieldSet)]);
        if (kindOf(w) !== "workflow") throw new SearchError(`Tracker ${t.key} workflow unavailable`, 422);
        if (kindOf(f) !== "field-set") throw new SearchError(`Tracker ${t.key} field set unavailable`, 422);
        const joined = joinTracker(t, basicToWorkflow(w), basicToFieldSet(f));
        trackerCache.set(id, joined);
        return joined;
      };

      return async () => {
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const time = now.toISOString();
        const taskEntries: any[] = [];
        const proofEntries: any[] = [];
        slots = [];

        for (const edit of edits) {
          const current = originals.get(edit.task)!;
          if (edit.ifMatch) {
            const want = parseIfMatch(edit.ifMatch);
            if (want !== current.meta?.versionId) {
              throw new SearchError(`${edit.task} has changed: version ${current.meta?.versionId} is current, not ${want}`, 412);
            }
          }
          let next: any;
          if (edit.method === "PATCH") {
            try {
              next = applyPatch(current, edit.patch!);
            } catch (err) {
              if (err instanceof PatchConflict) {
                throw new SearchError(`${edit.task} has changed: ${err.message}`, 409);
              }
              if (err instanceof PatchError) {
                throw new SearchError(`${edit.task}: the patch could not be applied: ${err.message}`, err.status);
              }
              throw err;
            }
          } else {
            next = cloneResource(edit.resource);
            if (next.id !== current.id) {
              throw new SearchError(`Resource id ${next.id ?? "(missing)"} does not match ${edit.task}`, 400);
            }
          }

          if (next.meta) {
            const { versionId: _v, lastUpdated: _l, source: _s, ...meta } = next.meta;
            if (Object.keys(meta).length) next.meta = meta;
            else delete next.meta;
          }

          // Validate structural FHIR shape BEFORE projection/classification.
          try {
            validateResource(next);
          } catch (err: any) {
            throw new SearchError(err?.message || "Invalid Task resource", 422);
          }

          const trackerId = taskTrackerId(current);
          if (!trackerId) throw new SearchError("Task has no issue-tracker", 422);
          const tr = await loadTracker(trackerId);
          const plan = classifyTaskEdit(current, next, tr);
          if (agent?.scope.kind === "space" && (plan.isCommunity || plan.prevSpace !== agent.scope.id || plan.nextSpace !== agent.scope.id)) {
            throw new SearchError("Outside delegated space", 403);
          }

          const subProblem = await submissionError(next, current, readTx);
          if (subProblem) throw new SearchError(subProblem, 422);

          // Authorize every kind of change in the same serializable transaction.
          if (plan.reassignedUnit) {
            await authorizeReassignment(tx, actor, current, plan.nextUnit, now, delegated);
          }
          if (plan.movedSpace) {
            await authorizeSpaceMove(tx, actor, current, plan.nextSpace!, now, true);
          }
          if (plan.editedDetails || (!plan.reassignedUnit && !plan.movedSpace)) {
            await authorizeEdit(tx, actor, current, now, true, delegated);
          }

          // No-op edit: authorized and precondition-checked, but nothing actually changed.
          if (!plan.editedDetails && !plan.reassignedUnit && !plan.movedSpace) {
            slots.push({
              kind: "unchanged",
              entry: {
                resource: current,
                response: {
                  status: "200 OK",
                  etag: `W/"${current.meta.versionId}"`,
                  location: `${edit.task}/_history/${current.meta.versionId}`,
                  lastModified: current.meta.lastUpdated ?? time,
                },
              },
            });
            continue;
          }

          // Validate form-request invariants (fill-form requires Practitioner owner + existing form).
          if (isFillForm(next)) {
            if (!ACTOR_RE.test(next.owner?.reference ?? "")) {
              throw new SearchError("A form request (fill-form) needs owner = the Practitioner asked to fill it in", 422);
            }
            if (!(await formExists(requestedForm(next)))) {
              throw new SearchError(`A form request (fill-form) needs input.valueCanonical = an existing form`, 422);
            }
          }

          // Validate newly assigned owner is an active public Practitioner.
          if (plan.ownerChanged && plan.nextOwner) {
            const [ownerRow] = await tx`
              select v.body from resource r join revision v on v.key = r.key and v.version = r.current_version
              where r.key = ${plan.nextOwner} and r.scope = 'public' and not r.deleted for share of r`;
            const ownerBody = ownerRow && parseResource(ownerRow.body);
            if (!ownerBody || !active(ownerBody)) {
              throw new SearchError("Assignee must be an active public account.", 422);
            }
          }

          // Stamp server-managed fields cleanly, preserving involvement history and deduplicating links.
          next.lastModified = time;
          next.extension = [
            ...dedupeLinksAndStripModifiedBy(next.extension),
            { url: EXT.modifiedBy, valueReference: { reference: actor } },
          ];
          addInvolved(next, [...involvedOf(current), who]);
          setVia(next, agent);
          stampNarrative(next);

          try {
            validateResource(next);
            if (plan.isCommunity) checkCommunityIssue(next);
            else checkIssue(next);
          } catch (err: any) {
            if (err instanceof SearchError) throw err;
            if (err instanceof InvalidPlacement) throw new SearchError(err.message, 422);
            throw new SearchError(err?.message || "Invalid Task resource", 422);
          }

          slots.push({ kind: "changed", taskIndex: taskEntries.length });
          taskEntries.push({
            request: { method: "PUT", url: edit.task, ifMatch: `W/"${current.meta.versionId}"` },
            resource: next,
          });

          const patchExt = patchProvenanceExt(edit.patch);
          const summary = plan.changedFields.length ? `Edited ${plan.changedFields.join(", ")}` : "Edited issue";
          proofEntries.push({
            fullUrl: "urn:uuid:" + crypto.randomUUID(),
            request: { method: "POST", url: "Provenance" },
            resource: {
              resourceType: "Provenance",
              ...(patchExt.length ? { extension: patchExt } : {}),
              meta: { extension: [{ url: AUTO_VERSION, valueString: "target" }] },
              recorded: time,
              target: [{ reference: edit.task }],
              activity: { coding: [operationCoding("UPDATE")], text: summary },
              agent: provenanceAgents(who, method, agent),
            },
          });
        }

        // If every edit in the request was a no-op, roll back cleanly without writing any revision or Provenance.
        if (!taskEntries.length) {
          throw new NoOpResult({
            resourceType: "Bundle",
            type: "transaction-response",
            entry: slots.map((s) => (s as { kind: "unchanged"; entry: any }).entry),
          });
        }

        const bundle = {
          resourceType: "Bundle",
          type: "transaction",
          entry: [...taskEntries, ...proofEntries],
        };
        notify = (committedRes) => auth.committed?.(bundle, committedRes, originals);
        return bundle;
      };
    },
  );
  } catch (err) {
    if (err instanceof NoOpResult) return err.bundle;
    throw err;
  }
  notify?.(result);
  // Reassemble caller-ordered entries on initial commit; idempotent replays already receive the formatted receipt.
  return slots.length === edits.length ? formatCallerBundle(result) : result;
}
