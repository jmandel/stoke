import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { archiveRoot } from "../../wiki/archive";
import { spaceOf, isPageSubmission, pageSubmissionSystem, type Questionnaire, type QuestionnaireResponse } from "../../forms/model";
import { validateResponse } from "../../forms/validateResponse";
import { hasExpressions } from "../../forms/sdc";
import { collectionExtension, responseCollection, isSharedDocument, type Collection } from "../../forms/collection";
import { answerScope } from "../access/collections";
import { executeCommand } from "../commit";
import { bindEvidence } from "../publication";
import { directoryEntry } from "../../connectathon/directory";
import { proposalEvent, scheduleOn } from "../../connectathon/schedule";
import { SearchError } from "../query";
import { isSubsetted, parseResource, validateResource } from "../wire";
import {
  actions,
  collectionEntry,
  currentCollection,
  evidenceFor,
  homePage,
  templateFor,
  written,
} from "./collections";
import type { IssueWriter } from "./issueWriter";

const missing = () => new SearchError("Page or response unavailable", 404);
const invalid = () => new SearchError("Expected a submission to one collection or a new document on one page", 422);

export async function validatedPageItems(tx: TransactionSQL, actor: string, q: Questionnaire, qr: QuestionnaireResponse) {
  let user = { resourceType: "Practitioner", id: actor.slice("Practitioner/".length) };
  if (hasExpressions(q)) {
    const [row] = await tx`select v.body from resource r join revision v on r.key=v.key and v.version=r.current_version
      where r.key=${actor} and not r.deleted`;
    if (row) user = parseResource(row.body);
  }
  try {
    return validateResponse(q, qr, { user }, qr.status === "in-progress");
  } catch (err) {
    throw new SearchError((err as Error).message, 422);
  }
}

export async function pageResponse(db: SQL, ctx: IssueWriter, req: Request, path: string) {
  const create = req.method === "POST";
  const match = req.headers.get("if-match"),
    condition = req.headers.get("if-none-exist");
  if (new URL(req.url).search || req.headers.has("if-none-match") || (create ? match !== null : condition !== null))
    throw invalid();
  if (!create && !/^W\/"[1-9]\d*"$/.test(match ?? "")) throw new SearchError("Use the current response ETag", 428);
  const raw = await req.text();
  let qr;
  try {
    qr = parseResource(raw);
    validateResource(qr);
  } catch {
    throw invalid();
  }
  const nonce = qr.identifier?.value,
    page = qr.subject?.reference;
  const id = responseCollection(qr);
  const document = qr.status === "in-progress";
  const implicit = create && !qr.extension && /^Composition\/[A-Za-z0-9.-]{1,64}$/.test(page ?? "");
  if (
    !isPageSubmission(qr) ||
    typeof qr.questionnaire !== "string" ||
    typeof nonce !== "string" ||
    !/^[a-zA-Z0-9.-]{1,64}$/.test(nonce) ||
    (!implicit && (!id || qr.extension.length !== 1 || qr.subject)) ||
    qr.implicitRules ||
    qr.modifierExtension ||
    isSubsetted(qr) ||
    (!document && qr.status !== (create ? "completed" : "amended")) ||
    (create ? qr.id : "QuestionnaireResponse/" + qr.id !== path)
  )
    throw invalid();
  const token = new URLSearchParams(condition ?? "");
  if (create && (token.size !== 1 || token.get("identifier") !== pageSubmissionSystem + "|" + nonce)) throw invalid();
  const collectionId =
    id ??
    "fc-" +
      createHash("sha256")
        .update(JSON.stringify([ctx.actor, nonce]))
        .digest("hex")
        .slice(0, 48);
  async function audience(tx: TransactionSQL, lock: boolean) {
    const access = await ctx.access(tx);
    const record = id ? await currentCollection(tx, access, id, lock) : undefined;
    const home = record ?? (await homePage(tx, access, page.slice(12), lock, document));
    const scope = record?.c.visibility === "private" ? answerScope(collectionId, ctx.actor) : home.scope;
    return { record, home, scope };
  }
  const initial = await db.begin("isolation level repeatable read read only", (tx) => audience(tx, false));
  const scope = initial.scope;
  const result = await executeCommand(
    db,
    {
      scope,
      actor: ctx.actor,
      base: ctx.base,
      requiredCheck: ctx.requiredCheck,
      bindEvidence,
      ...(scope !== initial.home.scope && {
        collectionParent: { key: "Basic/" + collectionId, scope: initial.home.scope },
      }),
    },
    "page-response",
    raw,
    async (tx) => {
      await tx`select generation from decision_guard for share`;
      const latest = await audience(tx, true);
      if (latest.scope !== scope || latest.home.scope !== initial.home.scope) throw missing();
      const q = await templateFor(tx, qr.questionnaire, true, document && !create);
      if (!q) throw new SearchError("Form version unavailable", 422);
      const c: Collection = latest.record?.c ?? {
        id: collectionId,
        home: page.slice(12),
        title: q.title || q.name || q.id,
        questionnaire: qr.questionnaire,
        status: "open",
        submit: "disabled",
        amend: document ? "editors" : "author",
        visibility: "readers",
      };
      if (document !== isSharedDocument(c)) throw invalid();
      if (document && !latest.home.editDocument) throw new SearchError("Page edit access required", 403);
      const policy = actions(c, true, latest.home, true);
      if (policy.reason) throw new SearchError(policy.reason, 409);
      if (create) {
        if (id && req.headers.get("x-stoke-collection-version") !== c.versionId)
          throw new SearchError(
            "Collection settings changed. Review who can read your response before submitting.",
            412,
          );
        if (c.questionnaire !== qr.questionnaire)
          throw new SearchError("The questions changed. Review the current version before submitting.", 409);
        if (!implicit && !policy.submit) throw new SearchError("New responses are disabled", 403);
        const [duplicate] =
          await tx`select 1 from term where scope=${scope} and code='identifier' and system=${pageSubmissionSystem} and value=${nonce} limit 1`;
        if (duplicate) throw new SearchError("Submission already recorded. Retrieve it by identifier.", 409);
      } else {
        if (!policy.amend) throw new SearchError("Amendments are disabled", 403);
        const [row] =
          await tx`select v.body from resource r join revision v on r.key=v.key and v.version=r.current_version
 where r.key=${path} and r.scope=${scope} and not r.deleted for update of r`;
        const prior = row && parseResource(row.body);
        if (
          !isPageSubmission(prior) ||
          responseCollection(prior) !== id ||
          prior.identifier.value !== nonce ||
          prior.questionnaire !== qr.questionnaire ||
          !(document ? prior.status === "in-progress" : ["completed", "amended"].includes(prior.status))
        )
          throw missing();
        if (!document && prior.author?.reference !== ctx.actor)
          throw new SearchError("Only the author can amend a response", 403);
      }
      const items = await validatedPageItems(tx, ctx.actor, q, qr);
      const event = proposalEvent(q);
      if (event) {
        // Lock the exact published pages through commit so cancellation and
        // submission have a single order, even with a stale form in the browser.
        const schedule = latest.record && scheduleOn(latest.record.resource);
        if (schedule?.event !== event) throw invalid();
        const fields = items?.filter((i: any) => i.linkId === "tracks");
        const choices = fields?.[0]?.answer;
        const reject = () =>
          new SearchError("Select available tracks for this event. Reload the list if a track changed.", 422);
        if (fields?.length !== 1 || !Array.isArray(choices) || !choices.length) throw reject();
        const refs = choices.map((a: any) => a.valueReference?.reference);
        if (
          refs.some((ref: any) => typeof ref !== "string" || !/^Composition\/[A-Za-z0-9.-]{1,64}$/.test(ref)) ||
          new Set(refs).size !== refs.length
        )
          throw reject();
        const rows =
          await tx`select r.key,v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
          where r.key in ${tx(refs)} and r.scope=${latest.home.scope} and not r.deleted order by r.key for share of r`;
        if (rows.length !== refs.length) throw reject();
        for (const row of rows) {
          const page = parseResource(row.body);
          const track = directoryEntry(page, event);
          if (
            !track ||
            track.cancelled ||
            track.example ||
            page.subject?.reference !== "Group/" + spaceOf(q) ||
            archiveRoot(page)
          )
            throw reject();
          choices[refs.indexOf(row.key)] = { valueReference: { reference: row.key, display: track.title } };
        }
      }
      return () => {
        const target = create ? "urn:uuid:" + crypto.randomUUID() : path;
        const resource = {
          resourceType: "QuestionnaireResponse",
          ...(!create && { id: qr.id }),
          identifier: { system: pageSubmissionSystem, value: nonce },
          extension: [collectionExtension(collectionId)],
          author: { reference: ctx.actor },
          authored: new Date().toISOString(),
          questionnaire: qr.questionnaire,
          status: qr.status,
          ...(items && { item: items }),
        };
        return {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              ...(create && { fullUrl: target }),
              resource,
              request: { url: path, method: req.method, ...(create ? { ifNoneExist: condition } : { ifMatch: match }) },
            },
            evidenceFor(ctx, target, create),
            ...(implicit ? [collectionEntry(c, ctx.actor, null), evidenceFor(ctx, "Basic/" + collectionId, true)] : []),
          ],
        };
      };
    },
  );
  return written(result, ctx, create);
}
