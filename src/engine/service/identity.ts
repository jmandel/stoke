// These protected cases can record private attribution decisions for an
// import. They cannot retire identities, rebind a login or move work.
import type { SourceRepairs } from "../../community/sourceRepair";
import { sourcePlan } from "./identitySource";
import type { SQL, TransactionSQL } from "bun";
import { isDeepStrictEqual } from "node:util";
import { provenanceAgents } from "../../agent/server";
import { reviewScope } from "../../community/account";
import { actionSystem, identityTracker, reviewForm } from "../../community/identityReview";
import { basicToTracker, CS_KIND, CS_STATE, EXT, taskTrackerId } from "../../model";
import { operationCoding } from "../../provenance";
import { executeCommand } from "../commit";
import { requireGeneration } from "../generations";
import { SearchError } from "../query";
import type { RequiredCheck } from "../validation";
import { isSubsetted, parseResource, serializeResource, validateResource } from "../wire";
import { isSteward } from "./contact";
import type { Navigation } from "../../community/profileNavigation";
import { navigationPlan } from "./identityNavigation";
import { identityImpact } from "./identityImpact";
import { attributionPlan } from "./identityAttribution";

const invalid = () => new SearchError("Use the current review form with two different people, versioned evidence and a reason.", 422);
const missing = () => new SearchError("Review unavailable", 404);
const denied = () => new SearchError("An independent identity steward is required", 403);
const stale = () => new SearchError("A reviewed version changed. Review the current records.", 412);
const canonical = reviewForm.url + "|" + reviewForm.version;
const headers = { "content-type": "application/fhir+json", "cache-control": "private, no-store" };
const state = (code: string) => ({ coding: [{ system: CS_STATE, code }] });

export async function reviewAccess(tx: TransactionSQL, actor: string, lock = false) {
  if (!await isSteward(tx, actor, lock)) return false;
  const [row] = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${identityTracker} and r.scope=${reviewScope} and not r.deleted ${lock ? tx`for share of r` : tx``}`;
  if (!row) return false;
  const tracker = parseResource(row.body);
  return !tracker.modifierExtension && !tracker.implicitRules && !isSubsetted(tracker) &&
    tracker.code.coding?.[0]?.system === CS_KIND && tracker.code.coding[0].code === "tracker" &&
    basicToTracker(tracker).key === "IDENTITY";
}

function answers(qr: any) {
  if (qr?.resourceType !== "QuestionnaireResponse" || qr.questionnaire !== canonical || qr.status !== "completed" ||
      qr.item?.length !== 5) throw invalid();
  const fields = new Map<string, any>();
  for (const item of qr.item) {
    if (fields.has(item.linkId) || item.answer?.length !== 1 || Object.keys(item).length !== 2) throw invalid();
    fields.set(item.linkId, item.answer[0]);
  }
  const action = fields.get("action")?.valueCoding?.code;
  const names = action === "merge-people" ? ["retain", "retire"] : ["source", "destination"];
  if ((action !== "merge-people" && action !== "split-people") ||
      !isDeepStrictEqual(fields.get("action"), { valueCoding: { system: actionSystem, code: action } })) throw invalid();
  const refs = [...names, "evidence"].map((name, i) => {
    const answer = fields.get(name);
    const reference = answer?.valueReference?.reference;
    const match = /^(Practitioner|Task|Provenance)\/([A-Za-z0-9.-]{1,64})\/_history\/([1-9]\d{0,8})$/.exec(reference);
    if (!match || (match[1] === "Practitioner") !== (i < 2) ||
        !isDeepStrictEqual(answer, { valueReference: { reference } })) throw invalid();
    return { key: match[1] + "/" + match[2], version: Number(match[3]) };
  });
  const reason = fields.get("reason");
  if (refs[0].key === refs[1].key || !reason?.valueString?.trim() || Object.keys(reason).length !== 1) throw invalid();
  return { action, refs };
}

// A public observation may justify opening a case. It proves neither identity
// nor entitlement. Recheck every citation on read and replay, including
// superseded evidence. Only the latest submission must still be current.
type Proposal = ReturnType<typeof answers>;
async function publicVersions(tx: TransactionSQL, proposals: Proposal[], lock: boolean) {
  const keys = [...new Set(proposals.flatMap(p => p.refs.map(ref => ref.key)))];
  if (!keys.length) return new Map<string, number>();
  const rows = await tx`select key,current_version from resource
    where key in ${tx(keys)} and scope='public' and not deleted
    order by key ${lock ? tx`for share` : tx``}`;
  return new Map<string, number>(rows.map((row: any) => [row.key, row.current_version]));
}

function checkCitations(actor: string, proposals: Proposal[], versions: ReadonlyMap<string, number>) {
  const refs = proposals.flatMap(p => p.refs);
  if (refs.some(ref => ref.key === actor)) throw denied();
  if (refs.some(ref => !versions.has(ref.key))) throw missing();
  const latest = proposals.at(-1)!;
  const current = latest.refs.every(ref => versions.get(ref.key) === ref.version);
  return { proposals, latest, current };
}

async function inspect(tx: TransactionSQL, actor: string, responses: any[], lock: boolean) {
  const proposals = responses.map(answers);
  return checkCitations(actor, proposals, await publicVersions(tx, proposals, lock));
}

function inputs(task: any): string[] {
  if ("Basic/" + taskTrackerId(task) !== identityTracker || task.modifierExtension || task.implicitRules ||
      !task.input?.length) throw missing();
  const keys: string[] = task.input.map((input: any) => input.valueReference?.reference);
  if (keys.some(key => !key) || new Set(keys).size !== keys.length) throw missing();
  return keys;
}

async function responseMap(tx: TransactionSQL, keys: string[], lock: boolean) {
  if (!keys.length) return new Map<string, any>();
  const rows = await tx`select r.key,v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.key in ${tx(keys)} and r.kind='QuestionnaireResponse' and r.scope=${reviewScope}
      and not r.deleted and r.current_version=1 ${lock ? tx`for share of r` : tx``}`;
  return new Map<string, any>(rows.map((r: any) => [r.key, parseResource(r.body)]));
}

function caseResponses(key: string, keys: string[], byKey: ReadonlyMap<string, any>) {
  const responses = keys.map(id => byKey.get(id));
  if (responses.some(qr => qr?.subject?.reference !== key || qr.modifierExtension || qr.implicitRules)) throw missing();
  return responses;
}

async function loadCase(tx: TransactionSQL, key: string, lock: boolean) {
  const [row] = await tx`select v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${key} and not r.deleted and r.scope=${reviewScope}
      ${lock ? tx`for update of r` : tx``}`;
  if (!row) throw missing();
  const task = parseResource(row.body);
  const keys = inputs(task);
  return { task, responses: caseResponses(key, keys, await responseMap(tx, keys, lock)) };
}

// Only a private, open case can appear here. Reuse the single-case checks,
// including every older submission. Batch citation reads in this snapshot,
// and return only the fields needed to choose a case.
async function pendingReviews(tx: TransactionSQL, actor: string) {
  // A denied or malformed case must not contribute a row or a count.
  // Never suppress database or execution errors as an empty queue.
  function visible<T>(read: () => T): T[] {
    try { return [read()]; }
    catch (e) { if (!(e instanceof SearchError)) throw e; return []; }
  }
  const parameter: object[] = [];
  const rows: { key: string; body: string }[] = await tx`select r.key,v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.scope=${reviewScope} and r.kind='Task' and not r.deleted
      and v.body::jsonb->>'status' in ('requested','on-hold')
    order by v.body::jsonb->>'lastModified' desc,r.key`;
  for (let offset = 0; offset < rows.length; offset += 128) {
    const tasks = rows.slice(offset, offset + 128).flatMap(row => visible(() => {
      const task = parseResource(row.body);
      return { key: row.key, task, keys: inputs(task) };
    }));
    const responses = await responseMap(tx, tasks.flatMap(t => t.keys), false);
    const cases = tasks.flatMap(({key,task,keys}) => visible(() => ({
      key, task, proposals: caseResponses(key, keys, responses).map(answers),
    })));
    const versions = await publicVersions(tx, cases.flatMap(c => c.proposals), false);
    for (const { key, task, proposals } of cases) {
      const [checked] = visible(() => checkCitations(actor, proposals, versions));
      if (!checked) continue;
      const { latest, current } = checked;
      parameter.push({ name: "review", part: [
        { name: "case", valueReference: { reference: key } },
        { name: "action", valueCode: latest.action },
        { name: "status", valueCode: task.status },
        { name: "updated", valueInstant: task.lastModified },
        { name: "current", valueBoolean: current },
        { name: "amended", valueBoolean: !!task.output },
        ...latest.refs.slice(0, 2).map(ref => ({ name: "person", valueReference: { reference: ref.key } })),
      ] });
    }
  }
  return { resourceType: "Parameters", parameter: [{ name: "count", valueInteger: parameter.length }, ...parameter] };
}

export async function identityReview(
  db: SQL, actor: string, method: "picked" | "github", req: Request, path: RegExpExecArray, base: string,
  bindings: ReadonlyMap<string, number>, requiredCheck?: RequiredCheck, navigation?: Navigation, repairs?: SourceRepairs
) {
  const action = path[1] ?? path[3];
  const target = path[2] && "Task/" + path[2];
  const read = action === "identity-reviews" || action === "identity-review-form" || action === "identity-review" ||
    action === "identity-impact" || action === "attribution-plan";
  if (req.method !== (read ? "GET" : "POST")) throw new SearchError("Unsupported case operation", 405);
  if (new URL(req.url).search || req.headers.has("if-none-match") || req.headers.has("if-none-exist"))
    throw new SearchError("Unexpected case parameters");
  if (read) return db.begin("isolation level repeatable read read only", async tx => {
    await requireGeneration(tx);
    if (!await reviewAccess(tx, actor)) throw denied();
    if (action === "identity-reviews") return Response.json(await pendingReviews(tx, actor), { headers });
    if (!target) return Response.json(reviewForm, { headers });
    const { task, responses } = await loadCase(tx, target, false);
    const {latest, current} = await inspect(tx, actor, responses, false);
    if (action === "identity-impact") {
      if (!["requested", "on-hold"].includes(task.status))
        throw new SearchError("Open review required", 409);
      const match = req.headers.get("if-match");
      if (!current || (match !== null && match !== 'W/"' + task.meta.versionId + '"')) throw stale();
      const impact = await identityImpact(tx, task, latest, bindings);
      const plan = navigation && await navigationPlan(tx, actor, task, latest, navigation, bindings);
      const source = repairs && await sourcePlan(tx, actor, task, responses, latest, repairs);
      return Response.json({ ...impact, parameter: [...impact.parameter,
        ...(plan ? [plan.parameter] : []), ...(source ? [source.parameter] : [])] },
        { headers: { ...headers, etag: 'W/"' + task.meta.versionId + '"' } });
    }
    if (action === "attribution-plan") {
      const plan = await attributionPlan(tx, actor, task, latest, current, false);
      return Response.json(plan.parameters, { headers: { ...headers, etag: 'W/"' + task.meta.versionId + '"' } });
    }
    return Response.json({
      resourceType: "Bundle", type: "collection",
      entry: [task, ...responses].map(resource => ({ fullUrl: base + "/" + resource.resourceType + "/" + resource.id, resource })),
    }, { headers: { ...headers, etag: 'W/"' + task.meta.versionId + '"' } });
  });
  const key = req.headers.get("idempotency-key");
  if (!key || key.length > 255) throw new SearchError("Supply a stable Idempotency-Key");
  const match = req.headers.get("if-match");
  if (target && !/^W\/"[1-9]\d*"$/.test(match ?? "")) throw new SearchError("Supply the current case ETag", 428);
  if (!target && match !== null) throw invalid();
  if (!/^application\/fhir\+json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? ""))
    throw new SearchError("Expected FHIR JSON Parameters", 415);
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 16384) throw new SearchError("Case request too large", 413);
  let body;
  try {
    body = parseResource(raw);
    validateResource(body);
  } catch { throw invalid(); }
  const linking = action === "confirm-profile-link";
  const repairing = action === "confirm-source-repair";
  if ((linking && !navigation) || (repairing && !repairs?.size)) throw missing();
  const confirming = action === "confirm-attribution" || linking || repairing;
  const closing = action === "close-review";
  const submitting = !target || action === "supply-evidence";
  const fields = body.parameter;
  if (body.resourceType !== "Parameters" || Object.keys(body).length !== 2 ||
      fields?.length !== (confirming ? 4 : closing ? 2 : 1) || fields.some((f: any) => Object.keys(f).length !== 2)) throw invalid();
  const parameter = (name: string) => fields.find((f: any) => f.name === name);
  const qr = parameter("questionnaireResponse")?.resource;
  const reason = parameter("reason")?.valueString?.trim();
  const decision = parameter("decision")?.valueCode;
  const digest = parameter("digest")?.valueString;
  const expires = parameter("expires")?.valueInstant;
  if (confirming && (!expires || !(linking ? ["publish", "retract"] : ["apply", "reverse"]).includes(decision) || !/^[0-9a-f]{64}$/.test(digest)))
    throw new SearchError("Confirm the reviewed decision, expiry and digest with a reason.", 422);
  const outcome = parameter("outcome")?.valueCode;
  if (submitting && (!qr || Object.keys(qr).length !== 4)) throw invalid();
  if (!submitting && (!reason || (closing && outcome !== "rejected" && outcome !== "withdrawn")))
    throw new SearchError(closing ? "Supply rejected or withdrawn and a reason." : "Supply a reason.", 422);

  const result = await executeCommand(db, { actor, scope: reviewScope, key, requiredCheck }, action,
    JSON.stringify([target, match, raw]), async tx => {
      if (!await reviewAccess(tx, actor, true)) throw denied();
      const prior = target ? await loadCase(tx, target, true) : undefined;
      const responses = prior?.responses ?? [];
      if (qr) responses.push(qr);
      const { proposals, latest, current } = await inspect(tx, actor, responses, true);
      return async () => {
        if (prior && match !== 'W/"' + prior.task.meta.versionId + '"') throw stale();
        if (prior && (closing ? !["requested", "on-hold"].includes(prior.task.status) :
            prior.task.status !== (submitting ? "on-hold" : "requested")))
          throw new SearchError("Case does not allow this action", 409);
        // Closing without a repair remains possible if a cited version advanced.
        if (prior?.task.output && !confirming) throw new SearchError("Reverse the historical attribution first.", 409);
        if (!closing && (!confirming || linking || repairing) && !current) throw stale();
        if (prior && submitting) {
          const original = proposals[0];
          if (latest.action !== original.action || !isDeepStrictEqual(latest.refs.slice(0, 2), original.refs.slice(0, 2)))
            throw new SearchError("Keep the original action and Practitioner versions.", 422);
          if (proposals.slice(0, -1).some(p => isDeepStrictEqual(p.refs[2], latest.refs[2])))
            throw new SearchError("Evidence already supplied", 409);
        }
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const recorded = now.toISOString();
        const taskRef = target || "urn:uuid:" + crypto.randomUUID();
        const formRef = "urn:uuid:" + crypto.randomUUID();
        const task = prior?.task ?? {
          resourceType: "Task", intent: "order", input: [],
          code: { coding: [{ system: actionSystem, code: latest.action }] },
          extension: [{ url: EXT.issueTracker, valueReference: { reference: identityTracker } }],
          requester: { reference: actor }, authoredOn: recorded,
        };
        let annotation;
        if (repairing) {
          const plan = await sourcePlan(tx, actor, task, responses, latest, repairs!, expires);
          if (!plan) throw new SearchError("No eligible source authorship decision", 409);
          annotation = plan.confirm(decision, digest);
          task.businessStatus = state("source-reviewed");
        } else if (linking) {
          const plan = await navigationPlan(tx, actor, task, latest, navigation!, bindings, expires);
          if (!plan) throw new SearchError("No eligible profile link decision", 409);
          annotation = plan.confirm(decision, digest);
          task.businessStatus = state("profile-link-reviewed");
        } else if (confirming) {
          annotation = (await attributionPlan(tx, actor, task, latest, current, true, expires)).confirm(decision, digest);
        }
        task.lastModified = recorded;
        if (submitting) {
          task.status = "requested";
          task.businessStatus = state("review");
          delete task.statusReason;
          task.input.push({ type: { text: prior ? "Additional evidence" : "Review request" }, valueReference: { reference: formRef } });
        } else {
          if (!confirming) {
            task.status = closing ? (outcome === "withdrawn" ? "cancelled" : "rejected") : "on-hold";
            task.businessStatus = state(closing ? outcome : "needs-evidence");
            task.statusReason = { text: reason };
          }
          (task.note ??= []).push({ authorReference: { reference: actor }, time: recorded, text: reason });
        }
        const entry: any[] = [prior ?
          { resource: task, request: { method: "PUT", url: target, ifMatch: match } } :
          { fullUrl: taskRef, resource: task, request: { method: "POST", url: "Task" } }];
        if (submitting) entry.push({
          fullUrl: formRef, resource: { ...qr, subject: { reference: taskRef }, authored: recorded, author: { reference: actor } },
          request: { method: "POST", url: "QuestionnaireResponse" },
        });
        if (annotation) entry.push(annotation);
        entry.push({ resource: {
          resourceType: "Provenance", recorded,
          target: entry.map(e => ({ reference: e.fullUrl ?? e.request.url })),
          activity: { coding: [operationCoding(prior ? "UPDATE" : "CREATE")] },
          agent: provenanceAgents(actor.slice(13), method),
        }, request: { method: "POST", url: "Provenance" } });
        return { resourceType: "Bundle", type: "transaction", entry };
      };
    });
  const { resource, response } = result.entry[0];
  return new Response(serializeResource(resource), { headers: { ...headers, etag: response.etag } });
}
