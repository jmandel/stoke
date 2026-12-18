import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import {
  collectionOf,
  collectionResource,
  effectiveStatus,
  isSharedDocument,
  type Collection,
} from "../../forms/collection";
import { scheduleUrl } from "../../connectathon/schedule";
import { canonicalOf } from "../../forms/model";
import { isPageDocumentTemplate, isPageQuestionnaire } from "../../forms/pageEligibility";
import { isDraft, pageTypeOf } from "../../wiki/model";
import { archiveRoot } from "../../wiki/archive";
import { operationCoding } from "../../provenance";
import { provenanceAgents } from "../../agent/server";
import { executeCommand } from "../commit";
import { bindEvidence } from "../publication";
import { SearchError } from "../query";
import type { Access } from "../store";
import { parseResource, serializeResource, validateResource, isSubsetted } from "../wire";
import type { IssueWriter } from "./issueWriter";

const missing = () => new SearchError("Page or collection unavailable", 404);
async function readable(tx: TransactionSQL, access: Access, key: string, lock: boolean) {
  if (access.only || access.ownerTask || access.issuesOnly || !access.scopes.length) throw missing();
  const [row] =
    await tx`select r.scope,v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
 where r.key=${key} and not r.deleted and r.scope in ${tx(access.scopes)} ${lock ? tx`for share of r` : tx``}`;
  if (!row) throw missing();
  return { scope: row.scope as string, resource: parseResource(row.body) };
}
export async function homePage(tx: TransactionSQL, access: Access, id: string, lock: boolean, allowShell = false) {
  const { scope, resource } = await readable(tx, access, "Composition/" + id, lock);
  if (
    pageTypeOf(resource) !== "wiki-page" ||
    isDraft(resource) ||
    resource.implicitRules ||
    resource.modifierExtension ||
    !(
      ["final", "amended"].includes(resource.status) ||
      (allowShell && resource.status === "preliminary" && !resource.section?.length)
    )
  )
    throw missing();
  const archived = !!archiveRoot(resource);
  // The wiki editor is available to signed-in participants on public pages.
  // A readable private page does not confer edit rights.
  const editDocument = !archived && access.actor !== "anonymous" && scope === "public";
  return { scope, subject: resource.subject?.reference, archived, editDocument, published: resource.status !== "preliminary" };
}
export async function currentCollection(
  tx: TransactionSQL,
  access: Access,
  id: string,
  lock: boolean,
  allowShell = false,
) {
  const { scope, resource } = await readable(tx, access, "Basic/" + id, lock);
  const c = collectionOf(resource);
  if (!c || resource.implicitRules || resource.modifierExtension) throw missing();
  const home = await homePage(tx, access, c.home, lock, isSharedDocument(c));
  if (scope !== home.scope) throw missing();
  return { c, resource, ...home };
}
export async function templateFor(tx: TransactionSQL, canonical: string, lock: boolean, existingDocument = false) {
  const url = canonical.split("|")[0];
  const rows = await tx`select v.body from resource r join revision v on r.key=v.key and v.version=r.current_version
 where r.kind='Questionnaire' and r.scope='public' and not r.deleted and exists(select from term t where t.key=r.key and t.code='url' and t.folded_digest=md5(lower(${url}::text))::uuid and t.value=${url}) ${lock ? tx`for share of r` : tx``}`;
  const matches = rows.map((r: any) => parseResource(r.body)).filter((q: any) => canonicalOf(q) === canonical);
  const eligible = existingDocument ? isPageDocumentTemplate : isPageQuestionnaire;
  return matches.length === 1 && eligible(matches[0]) ? matches[0] : undefined;
}
function manager(access: Access, record: Awaited<ReturnType<typeof currentCollection>>) {
  return (
    access.actor !== "anonymous" &&
    record.c.id.startsWith("fc-") &&
    (record.resource.author?.reference === access.actor ||
      access.managed?.includes(record.scope) ||
      access.workspaceAdmin === true)
  );
}
export function actions(
  c: Collection,
  signedIn: boolean,
  home: { archived: boolean; editDocument: boolean; scope: string },
  available: boolean,
) {
  const status = effectiveStatus(c);
  const unavailable = home.archived
    ? "The home page is archived."
    : isSharedDocument(c) && !home.editDocument && (signedIn || home.scope !== "public")
      ? "You need edit access to the original page."
      : status === "scheduled"
        ? "This collection has not opened yet."
        : status !== "open"
          ? "This collection is " + status + "."
          : !available
            ? "This version is no longer accepting responses."
            : undefined;
  const canSubmit = !unavailable && c.submit === "signed-in-readers";
  return {
    status,
    reason: unavailable ?? (!signedIn ? "Sign in to respond." : undefined),
    submit: signedIn && canSubmit,
    submitAfterSignIn: !signedIn && canSubmit,
    amend:
      !home.archived &&
      status === "open" &&
      signedIn &&
      (isSharedDocument(c) ? home.editDocument : available && c.amend === "author"),
  };
}
function parameters(values: Record<string, unknown>) {
  return {
    resourceType: "Parameters",
    parameter: Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([name, v]) => ({
        name,
        [typeof v === "boolean" ? "valueBoolean" : name === "status" ? "valueCode" : "valueString"]: v,
      })),
  };
}
export const collectionOperation =
  /^(?:Basic\/([A-Za-z0-9.-]{1,64})\/\$(allowed-actions|where-used)|Composition\/([A-Za-z0-9.-]{1,64})\/\$collection-actions)$/;
export async function collectionInfo(tx: TransactionSQL, access: Access, match: RegExpExecArray) {
  const signedIn = access.actor !== "anonymous";
  if (match[3]) {
    const home = await homePage(tx, access, match[3], false, true);
    return parameters({
      manage: signedIn && !home.archived && home.published,
      editDocument: home.editDocument,
      public: home.scope === "public",
    });
  }
  const record = await currentCollection(tx, access, match[1], false);
  const { c } = record;
  if (match[2] === "allowed-actions") {
    const available = effectiveStatus(c) === "open" && !!(await templateFor(tx, c.questionnaire, false));
    return parameters({
      manage: manager(access, record),
      ...actions(c, signedIn, record, available),
    });
  }
  const key = "Basic/" + c.id;
  const direct =
    await tx`select t.key from term t where t.code='collection'
 and t.folded_digest=md5(lower(${key}))::uuid and t.value=${key} and t.scope in ${tx(access.scopes)}`;
  const refs = [key, ...direct.map((t: any) => t.key)];
  const refDigests = refs.map((v) => createHash("md5").update(v.toLowerCase()).digest("hex"));
  const rows =
    await tx`select v.body from (select distinct t.key from term t where t.code='@form-placement'
 and t.folded_digest is not null
 and t.folded_digest=any(${tx.array(refDigests)}::uuid[]) and t.scope in ${tx(access.scopes)}
 and t.value=any(${tx.array(refs)}::text[])) p join resource r using(key)
 join revision v on v.key=r.key and v.version=r.current_version
 where r.kind='Composition' and not r.deleted and r.scope in ${tx(access.scopes)} order by r.key`;
  const entry = rows
    .map((r: any) => parseResource(r.body))
    .filter((r: any) => !isDraft(r) && pageTypeOf(r) === "wiki-page")
    .map((resource: any) => ({ resource }));
  return { resourceType: "Bundle", type: "searchset", total: entry.length, entry };
}
export function evidenceFor(ctx: IssueWriter, target: string, create: boolean) {
  return {
    resource: {
      resourceType: "Provenance",
      recorded: new Date().toISOString(),
      target: [{ reference: target }],
      activity: { coding: [operationCoding(create ? "CREATE" : "UPDATE")] },
      agent: provenanceAgents(ctx.actor.slice(13), ctx.method),
    },
    request: { method: "POST", url: "Provenance" },
  };
}
export function collectionEntry(c: Collection, actor: string, match: string | null, prior?: any) {
  const resource = {
    ...collectionResource(c),
    author: prior?.author ?? { reference: actor },
    created: prior?.created ?? new Date().toISOString().slice(0, 10),
  };
  const directory = prior?.extension?.find((e: any) => e.url === scheduleUrl);
  if (directory) resource.extension.push(directory);
  return {
    resource,
    request: { method: "PUT", url: "Basic/" + c.id, ...(match ? { ifMatch: match } : { ifNoneMatch: "*" }) },
  };
}
export function written(result: any, ctx: IssueWriter, create: boolean) {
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
export async function putCollection(db: SQL, ctx: IssueWriter, req: Request, path: string) {
  const match = req.headers.get("if-match"),
    create = req.headers.get("if-none-match") === "*";
  if (
    new URL(req.url).search ||
    req.headers.has("if-none-exist") ||
    (create ? match !== null : req.headers.has("if-none-match") || !/^W\/"[1-9]\d*"$/.test(match ?? ""))
  )
    throw new SearchError("Use If-None-Match: * or the current collection ETag", 428);
  const raw = await req.text();
  let r;
  try {
    r = parseResource(raw);
    validateResource(r);
  } catch {
    throw new SearchError("Invalid collection", 422);
  }
  const c = collectionOf(r);
  if (
    !c ||
    path !== "Basic/" + c.id ||
    !/^fc-[A-Za-z0-9.-]{1,61}$/.test(c.id) ||
    r.modifierExtension ||
    r.implicitRules ||
    isSubsetted(r)
  )
    throw new SearchError("Check collection settings and opening dates", 422);
  const { scope } = await db.begin("isolation level repeatable read read only", async (tx) =>
    homePage(tx, await ctx.access(tx), c.home, false),
  );
  const result = await executeCommand(
    db,
    { scope, actor: ctx.actor, base: ctx.base, requiredCheck: ctx.requiredCheck, bindEvidence },
    "form-collection",
    raw,
    async (tx) => {
      await tx`select generation from decision_guard for share`;
      const access = await ctx.access(tx);
      const home = await homePage(tx, access, c.home, true);
      if (home.scope !== scope || home.archived) throw missing();
      if (isSharedDocument(c) && !home.editDocument) throw new SearchError("Page edit access required", 403);
      const prior = create ? undefined : await currentCollection(tx, access, c.id, true);
      if (prior) {
        if (!manager(access, prior)) throw new SearchError("Collection manager required", 403);
        if (prior.resource.extension?.some((e: any) => e.url === scheduleUrl) &&
          (prior.c.questionnaire !== c.questionnaire || isSharedDocument(c) || c.visibility !== "readers"))
          throw new SearchError("Keep the event template and readable session schedule.", 422);
        if (prior.c.home !== c.home || prior.c.questionnaire.split("|")[0] !== c.questionnaire.split("|")[0])
          throw new SearchError("Start another collection for a different home or template", 422);
        if (prior.c.status === "archived" && c.status !== "closed")
          throw new SearchError("Restore this collection before reopening it", 422);
        if (prior.c.visibility !== c.visibility || isSharedDocument(prior.c) !== isSharedDocument(c)) {
          const [answer] = await tx`select 1 from term where code='collection'
            and folded_digest=md5(lower(${path}))::uuid and value=${path} limit 1`;
          if (answer)
            throw new SearchError(
              "Responses already exist. Start another collection to change the audience or switch between shared editing and submissions.",
              409,
            );
        }
      }
      if (
        (!prior || c.status === "open" || c.questionnaire !== prior.c.questionnaire) &&
        !(await templateFor(tx, c.questionnaire, true))
      )
        throw new SearchError("Choose an active version of this template", 422);
      return () => ({
        resourceType: "Bundle",
        type: "transaction",
        entry: [collectionEntry(c, ctx.actor, match, prior?.resource), evidenceFor(ctx, path, create)],
      });
    },
  );
  return written(result, ctx, create);
}
