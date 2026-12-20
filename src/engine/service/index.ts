import { membershipPath, membershipRoster } from "../../community/membership";
import { representative } from "./membership";
import type { SourceRepairs } from "../../community/sourceRepair";
import type { Navigation } from "../../community/profileNavigation";
import { identityReview, reviewAccess } from "./identity";
import { contactPath, contactScope, directoryScope, reviewPath, reviewScope } from "../../community/account";
import { unitHomePath, unitRoster } from "../../community/unitHome";
import { createWithHome } from "./unitHome";
import { workContacts, isSteward } from "./contact";
import { startEventPath, startConnectathon } from "./connectathon";
import {collectionOperation,collectionInfo,putCollection} from "./collections";
import {formsDirectoryOperation,formsDirectory} from "./formsDirectory";
import { myAgendaPath, putMyAgenda } from "./meetingAgenda";
import { pageResponse } from "./pageResponse";
import { issueComment } from "./comments";
import { publicPractitioner } from "../account";
import { intake } from "./intake";
import { trackerRules } from "./trackerRules";
import { operator } from "../access/admin";
import { encodeTrackerRules } from "../../community/trackerRules";
import { prepareForm } from "./form";
import { agentAuth, pgAgentTokenStore } from "../../agent/server";
import { broadAgent, broadScope, credential, createNativeCredential, authenticateDraft, draftTarget } from "./credentials";
import type { RequiredCheck } from "../validation";
// Mixed-scope reads and decisions for the isolated rehearsal proxy.
import type { SQL, TransactionSQL } from "bun";
import { createHmac } from "node:crypto";
import {
  basicToToken,
  isTokenBasic,
  parseScope,
  type TokenRecord,
  TOKEN_PREFIX,
} from "../../agent/model";
import { requireGeneration } from "../generations";
import { scopedCapability } from "./definitions";
import { authorityScope, isUserScope, issueAccess, resolveAccess } from "../access";
import type { BinaryFiles } from "../blobs";

import { SearchError } from "../query";
import { Engine, type Access } from "../store";
import { allowedOriginsFor, checkCsrf, checkJsonContentType, jsonNestingExceeds } from "../../server/csrf";
import { parsePatch, PatchError } from "../../patch";
import { acceptsFormat, acceptsJson, issueCode } from "../wire/http";
import { tree } from "../../wiki/engineTree";
import { transition, transitionKey, FormFailure } from "../transition";
import { editTasks } from "../taskEdit";
import { parseJson } from "../wire/codec";
import { parseResource, serializeResource, validateResource } from "../wire";
import { deliverOne } from "../events";
import type { Notice } from "../events";

export { publicPractitioner };
export { verifyDraftAgent } from "./credentials";

const headers = {
  "content-type": "application/fhir+json",
  "cache-control": "private, no-store",
};
const denied = () => new SearchError("Credential unavailable", 401);
const unavailable = () => new SearchError("Unavailable", 404);
const format = new RegExp(
  "^Bearer\\s+" + TOKEN_PREFIX + "([A-Za-z0-9-]{1,64})\\.([A-Za-z0-9_-]{43,})$",
  "i"
);

// Keep the Basic ID as a routing handle. Never retain the request or secret
// on a queue. A consumer's actor is the credential ID, not just its owner.
async function session(
  tx: TransactionSQL,
  token: string,
  proof?: Buffer,
  lock = false,
  target?: string
) {
  const record = await credential(tx, token, proof, lock);
  // Narrow each broader grant to the requested Task, including the
  // in-transaction recheck. Never inherit unrelated rights in the workflow.
  if (target && broadScope(record.scope)) {
    await broadAgent(tx, record, lock);
    return issueSession(tx, token, { ...record, scope: "issue:" + target.slice("Task/".length) });
  }
  return issueSession(tx, token, record);
}

async function issueSession(tx: TransactionSQL, token: string, record: TokenRecord) {
  const key = "Basic/" + token;
  const grant = parseScope(record.scope);
  if (grant?.kind !== "issue")
    throw new SearchError("Expected an issue credential", 403);
  const practitioner = "Practitioner/" + record.owner;
  const device = "Device/" + record.device;
  const issue = "Task/" + grant.id;
  const nativePgToken = record.versionId === "pg";
  const rows =
    await tx`select r.key,r.scope,v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key in (${practitioner},${device},${issue}) and (r.scope<>${authorityScope} or r.key=${device}) and r.scope not in (${contactScope},${directoryScope},${reviewScope}) and not r.deleted`;
  const facts = new Map<string, { body: string; scope: string }>(
    rows.map((r: any) => [r.key, r])
  );
  const scope = facts.get(issue)?.scope;
  if (
    !scope ||
    !facts.has(practitioner) ||
    (!nativePgToken && (!facts.has(device) || parseResource(facts.get(device)!.body).status !== "active")) ||
    parseResource(facts.get(practitioner)!.body).active === false
  )
    throw denied();
  return {
    principal: {
      actor: key,
      practitioner,
      epoch: record.versionId!,
      delegation: { scope, issue },
    },
    method: "token" as const,
    agent: {
      device: record.device,
      owner: record.owner,
      label: record.label,
      scope: grant,
      token,
    },
  };
}

/**
 * Security #7: Restrict an agent token's resolved Access so it NEVER inherits
 * workspaceAdmin, user:<id> scopes, or cross-user answer-* scopes.
 */
export function restrictAgentAccess(raw: Access): Access {
  const scopes = raw.scopes.filter((s) => !isUserScope(s) && !s.startsWith("answer-"));
  const { workspaceAdmin: _wa, responseScopes: _rs, ...rest } = raw;
  return { ...rest, scopes };
}

export async function viewer(tx: TransactionSQL, practitioner?: string) {
  if (!practitioner) return resolveAccess(tx, null);
  const version = await publicPractitioner(tx, practitioner);
  if (!version) throw denied();
  return resolveAccess(tx, {
    actor: practitioner,
    practitioner,
    epoch: String(version),
  });
}

export class ScopedService {
  private reader: Engine;
  onTaskCommitted?: (sent: any, originals: Map<string, any>) => void;
  constructor(
    private db: SQL,
    readonly base: string,
    private pepper: string,
    files?: BinaryFiles,
    private requiredCheck?: RequiredCheck,
    readonly trackerIntake = true,
    private bindings?: ReadonlyMap<string, number>,
    private navigation?: Navigation,
    private repairs?: SourceRepairs,
    private demo = false
  ) {
    if (!pepper) throw Error("Missing token pepper");
    this.reader = new Engine(db, base, files);
  }

  outlineJson(id: string, practitioner?: string) {
    return tree(this.db, id, tx => viewer(tx, practitioner));
  }

  private proof(secret: string) {
    return Buffer.from(createHmac("sha256", this.pepper).update(secret).digest("base64url"));
  }

  // This is an identity for the draft routes only. Never pass the owner to
  // viewer() or use this as a general grant to the owner's private workspace.
  async draftAgent(request: Request, editPage?: string) {
    const parts = format.exec(request.headers.get("authorization") ?? "");
    if (!parts) throw denied();
    const proof = this.proof(parts[2]);
    return this.db.begin("isolation level repeatable read read only", async tx => {
      await requireGeneration(tx);
      const result = await authenticateDraft(tx, parts[1], proof, editPage);
      if (!result) return;
      if ("issue" in result) {
        await issueSession(tx, parts[1], result.issue!);
        return undefined;
      }
      return result;
    });
  }

  // Reuse the same management API and issuance rules as the public demo.
  // Only this trusted route can read the owner's credential records.
  async manage(req: Request, user: string) {
    const actor = "Practitioner/" + user;
    const read = async (path: string) => {
      if (path.startsWith("Composition/"))
        return this.db.begin("isolation level repeatable read read only",
          tx => draftTarget(tx, actor, path.slice("Composition/".length)));
      const response = await this.handle(
        new Request(this.base + "/" + path),
        actor
      );
      if (response.status === 404) return undefined;
      if (!response.ok)
        throw new SearchError("Cannot load workspace data", response.status);
      return parseResource(await response.text());
    };
    const baseStore = pgAgentTokenStore(this.db, {
      accepts: (scope) => scope.kind === "issue" || scope.kind === "draft" || broadScope(scope.kind),
    });
    const store = {
      ...baseStore,
      create: (record: TokenRecord) => createNativeCredential(this.db, actor, record),
    };
    const registry = agentAuth({
      upstream: this.base,
      pepper: this.pepper,
      allowedOrigin: new URL(this.base).origin,
      read,
      practitionerName: async (id) =>
        (await read("Practitioner/" + id))?.name?.[0]?.text ?? id,
      resolveForm: async () => undefined,
      deny: (status, message) => new SearchError(message, status),
      store,
    });
    return registry.route(req, user);
  }

  // Trusted, per-consumer worker. The registered actor names a non-reusable
  // authority credential, rechecked every time, including crash recovery.
  deliver(id: string, send: (n: Notice) => Promise<void>) {
    return deliverOne(this.db, id, {
      send,
      resolveAccess: async (tx, actor, key) => {
        if (!/^Basic\/[A-Za-z0-9-]{1,64}$/.test(actor)) return null;
        try {
          const { principal } = await session(tx, actor.slice(6));
          const access = await resolveAccess(tx, principal);
          // A single issue subscription never emits unrelated public keys.
          return key === principal.delegation.issue ? access : null;
        } catch (e) {
          if (e instanceof SearchError && [401, 403].includes(e.status))
            return null;
          throw e;
        }
      },
    });
  }

  // A deployment with signed identity bindings never accepts a picked steward.
  private get demoStewards() { return this.demo && !this.bindings?.size; }
  get contactsEnabled() { return this.demoStewards || !!this.bindings?.size; }

  private csrfReject(request: Request, opts: { sensitiveRead?: boolean } = {}) {
    const origins = allowedOriginsFor(request, [this.base]);
    return checkCsrf(request, origins, opts);
  }

  private stewardCandidate(request: Request, actor: string | undefined, method: "github" | "picked", githubId?: number) {
    if (!actor || request.headers.has("authorization") || request.headers.has("x-stoke-time") ||
        this.csrfReject(request, { sensitiveRead: true })) return false;
    const picked = request.headers.get("x-stoke-acting-as");
    return method === "picked"
      ? this.demoStewards && githubId === undefined && !!picked && actor === "Practitioner/" + picked
      : picked === null && !!githubId && this.bindings?.get(actor) === githubId;
  }

  // Shared by the account menu and CapabilityStatement. Mutations always
  // re-read the relevant roster under lock, including on idempotent retries.
  async stewardAccess(request: Request, actor: string | undefined, method: "github" | "picked", githubId?: number) {
    if (!actor || !this.stewardCandidate(request, actor, method, githubId)) return;
    return this.db.begin("isolation level repeatable read read only", async tx => {
      const identity = await isSteward(tx, actor);
      return {
        practitioner: actor.slice(13),
        identity,
        cases: identity && await reviewAccess(tx, actor),
        units: await isSteward(tx, actor, false, unitRoster),
        memberships: await isSteward(tx, actor, false, membershipRoster),
      };
    });
  }

  // Bind by stable provider subject. An imported profile can predate
  // GitHub sign-in and need not have a gh-* resource ID.
  async githubAccount(githubId: number, fallbackId: string) {
    if (!Number.isSafeInteger(githubId) || githubId <= 0) throw denied();
    for (const [ref, id] of this.bindings ?? []) {
      if (id !== githubId) continue;
      if (!await publicPractitioner(this.db, ref)) throw denied();
      return ref.slice("Practitioner/".length);
    }
    // A renamed login must not resolve to another person's bound account.
    if (this.bindings?.has("Practitioner/" + fallbackId)) throw denied();
    return undefined;
  }

  // The host supplies a candidate Practitioner reference under its sign-in
  // or demo policy. viewer verifies it inside the read. Bearer grants take precedence.
  async handle(request: Request, practitioner?: string, method: "picked" | "github" = "picked", githubId?: number): Promise<Response> {
    try {
      const url = new URL(request.url);
      const prefix = new URL(this.base).pathname + "/";
      if (!url.pathname.startsWith(prefix) && url.pathname !== prefix.slice(0,-1))
        throw unavailable();
      const path = url.pathname.slice(prefix.length);
      if (request.method === "GET" && path === "metadata") {
        const formats = url.searchParams.getAll("_format");
        if (formats.length > 1) throw new SearchError("Duplicate _format");
        if (formats.length === 1) {
          if (!acceptsFormat(formats[0]))
            throw new SearchError("Only FHIR JSON is supported", 406);
        } else if (!acceptsJson(request.headers.get("accept"))) {
          throw new SearchError("Only FHIR JSON is supported", 406);
        }
        await requireGeneration(this.db);
        const access = await this.stewardAccess(request, practitioner, method, githubId);
        return Response.json(scopedCapability(this.trackerIntake, this.demoStewards ? !!access?.identity : this.contactsEnabled,
          access?.cases, method === "github" && !!this.navigation, access?.units, access?.memberships,
          method === "github" && !!this.repairs?.size), { headers });
      }
      const formOp=collectionOperation.exec(path);
      if(formOp){
        if(request.method!=="GET"||url.search||request.headers.has("authorization"))throw denied();
        await requireGeneration(this.db);
        const result=await this.db.begin("isolation level repeatable read read only",async tx=>collectionInfo(tx,await viewer(tx,practitioner),formOp));
        return Response.json(result,{headers});
      }
      if(formsDirectoryOperation.test(path)){
        if(request.method!=="GET"||request.headers.has("authorization"))throw denied();
        const result=await formsDirectory(this.db,tx=>viewer(tx,practitioner),path,url.searchParams,this.base);
        return Response.json(result,{headers});
      }
      if (path === "Basic/$tracker-rules") {
        if (request.method !== "GET") throw new SearchError("Read only", 405);
        if (url.search) throw new SearchError("Expected no parameters");
        if (!acceptsJson(request.headers.get("accept"))) throw new SearchError("Only FHIR JSON is supported", 406);
        const forbidden = () => new SearchError("Workspace administrator required", 403);
        const githubEnabled = Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
        if (!practitioner?.startsWith("Practitioner/") || request.headers.has("authorization") ||
            this.csrfReject(request, { sensitiveRead: true }) ||
            !(method === "github" || (method === "picked" && this.demo && !githubEnabled))) throw forbidden();
        const report = await this.db.begin("isolation level repeatable read read only", async tx => {
          if (!await operator(tx, practitioner.slice(13))) throw forbidden();
          const access = await viewer(tx, practitioner);
          return trackerRules(tx, access.scopes, this.trackerIntake);
        });
        return Response.json(encodeTrackerRules(report), { headers });
      }
      const candidate = this.stewardCandidate(request, practitioner, method, githubId);
      const membership = membershipPath.exec(path);
      if (membership) {
        if (!this.contactsEnabled) throw unavailable();
        if (!candidate || !practitioner) throw new SearchError("Membership stewardship is required", 403);
        if (!acceptsJson(request.headers.get("accept"))) throw new SearchError("Only FHIR JSON is supported", 406);
        return await representative(this.db, practitioner, method, request, membership[1],
          tx => viewer(tx, practitioner), this.requiredCheck);
      }
      const contact = contactPath.exec(path);
      const review = reviewPath.exec(path);
      if (contact || review) {
        if (!this.contactsEnabled) throw unavailable();
        if (!candidate || !practitioner)
          throw new SearchError("Identity stewardship is required", 403);
        if (!acceptsJson(request.headers.get("accept")))
          throw new SearchError("Only FHIR JSON is supported", 406);
        if (review) return await identityReview(this.db, practitioner, method, request, review, this.base,
          this.bindings ?? new Map(), this.requiredCheck,
          method === "github" ? this.navigation : undefined, method === "github" ? this.repairs : undefined);
        return await workContacts(this.db, practitioner, method, request, contact!, this.base, this.requiredCheck);
      }
      if (unitHomePath.test(path)) {
        if (!this.contactsEnabled) throw unavailable();
        if (!candidate || !practitioner) throw new SearchError("Unit stewardship is required", 403);
        if (!acceptsJson(request.headers.get("accept"))) throw new SearchError("Only FHIR JSON is supported", 406);
        return await createWithHome(this.db, practitioner, method, request, this.requiredCheck);
      }
      const auth = request.headers.get("authorization");
      const parts = auth === null ? null : format.exec(auth);
      if (auth !== null && !parts) throw denied();
      const proof = parts ? this.proof(parts[2]) : undefined;
      const writer = async () => {
        const settings = { base: this.base, requiredCheck: this.requiredCheck };
        if (!parts) {
          if (!practitioner) throw denied();
          const csrfErr = this.csrfReject(request);
          if (csrfErr) throw new SearchError(csrfErr, 403);
          return { ...settings, actor: practitioner, method, access: (tx: TransactionSQL) => viewer(tx, practitioner) };
        }
        const authenticateAgent = async (tx: TransactionSQL, lock: boolean) =>
          broadAgent(tx, await credential(tx, parts[1], proof, lock), lock);
        const agent = await this.db.begin(tx => authenticateAgent(tx, false));
        const actor = "Practitioner/" + agent.owner;
        // Security #7: pass token-scoped Principal (`actor: "Basic/<token>"`) and strip
        // workspaceAdmin / user:<id> / answer-* scopes so agent tokens never escalate privileges.
        const agentAccess = async (tx: TransactionSQL) => {
          const rec = await credential(tx, parts[1], proof, false);
          const live = await broadAgent(tx, rec, false);
          const principal = {
            actor: "Basic/" + live.token,
            practitioner: "Practitioner/" + live.owner,
            epoch: (rec.versionId ?? "1") + ":" + rec.scope,
          };
          return restrictAgentAccess(await resolveAccess(tx, principal));
        };
        return { ...settings, actor, method: "token" as const, authenticateAgent,
          access: agentAccess };
      };
      const event = startEventPath.exec(path);
      if (event) {
        if (parts) throw new SearchError("Starting a Connectathon event requires a signed-in participant; agent tokens are not supported here", 403);
        if (!practitioner || this.csrfReject(request)) throw denied();
        if (request.method !== "POST" || url.search) throw new SearchError("POST Parameters to the parent page", 400);
        const ctErr = checkJsonContentType(request);
        if (ctErr) throw new SearchError(ctErr, 415);
        return await startConnectathon(this.db, await writer(), request, event[1]);
      }
      if (myAgendaPath.test(path) && request.method === "PUT") {
        if (parts) throw new SearchError("Editing a personal meeting agenda requires a signed-in participant; agent tokens are not supported here", 403);
        if (!practitioner || this.csrfReject(request)) throw denied();
        if (!acceptsJson(request.headers.get("accept"))) throw new SearchError("Only FHIR JSON is supported", 406);
        const ctErr = checkJsonContentType(request);
        if (ctErr) throw new SearchError(ctErr, 415);
        return await putMyAgenda(this.db, await writer(), request, path);
      }
      if(/^Basic\/fc-[A-Za-z0-9.-]{1,61}$/.test(path)&&request.method==="PUT"){
        if (parts) throw new SearchError("Managing form collections requires a signed-in participant; agent tokens are not supported here", 403);
        if(!practitioner||this.csrfReject(request))throw denied();
        const ctErr = checkJsonContentType(request);
        if (ctErr) throw new SearchError(ctErr, 415);
        return await putCollection(this.db,await writer(),request,path);
      }
      if ((path === "QuestionnaireResponse" && request.method === "POST") ||
          (/^QuestionnaireResponse\/[A-Za-z0-9.-]{1,64}$/.test(path) && request.method === "PUT")) {
        if (parts) throw new SearchError("Submitting or amending form responses requires a signed-in participant; agent tokens are not supported here", 403);
        if (!practitioner || this.csrfReject(request)) throw denied();
        if (!acceptsJson(request.headers.get("accept"))) throw new SearchError("Only FHIR JSON is supported", 406);
        const ctErr = checkJsonContentType(request);
        if (ctErr) throw new SearchError(ctErr, 415);
        return await pageResponse(this.db, await writer(), request, path);
      }
      if (path === "Task/$populate" || path === "Task/$create") {
        if (!this.trackerIntake) throw unavailable();
        if (!acceptsJson(request.headers.get("accept")))
          throw new SearchError("Only FHIR JSON is supported", 406);
        if (path === "Task/$create") {
          const ctErr = checkJsonContentType(request);
          if (ctErr) throw new SearchError(ctErr, 415);
        }
        const response = await intake(this.db, await writer(), request, path === "Task/$create");
        return new Response(response.body, {status:response.status, headers});
      }
      if ((path === "Communication" && request.method === "POST") ||
          (/^Communication\/[A-Za-z0-9.-]{1,64}$/.test(path) && request.method === "PUT")) {
        if (!acceptsJson(request.headers.get("accept"))) throw new SearchError("Only FHIR JSON is supported", 406);
        const ctErr = checkJsonContentType(request);
        if (ctErr) throw new SearchError(ctErr, 415);
        return await issueComment(this.db, await writer(), request, path);
      }
      if (/^Task\/[A-Za-z0-9.-]{1,64}$/.test(path) && (request.method === "PATCH" || request.method === "PUT")) {
        if (url.search) throw new SearchError("Conditional Task writes are not supported", 400);
        if (!acceptsJson(request.headers.get("accept"))) throw new SearchError("Only FHIR JSON is supported", 406);
        if (request.method === "PUT") {
          const ctErr = checkJsonContentType(request);
          if (ctErr) throw new SearchError(ctErr, 415);
        }
        const rawBody = await request.text();
        if (Buffer.byteLength(rawBody) > 1024 * 1024) throw new SearchError("Request too large", 413);
        if (rawBody && jsonNestingExceeds(rawBody)) throw new SearchError("JSON nesting limit exceeded", 400);
        let body: any;
        try {
          body = request.method === "PATCH" ? parseJson(rawBody) : parseResource(rawBody);
        } catch {
          throw new SearchError("Invalid JSON body", 400);
        }
        let patch;
        if (request.method === "PATCH") {
          try { patch = parsePatch(body, request.headers.get("content-type") ?? undefined); }
          catch (err) {
            if (err instanceof PatchError) throw new SearchError(err.message, err.status);
            throw err;
          }
        }
        let scope: string;
        let actorRef: string;
        let device: string | undefined;
        let authenticate: (tx: TransactionSQL) => Promise<any>;
        if (parts) {
          const { agent, principal } = await this.db.begin((tx) => session(tx, parts[1], proof, false, path));
          if (principal.delegation.issue !== path) throw unavailable();
          scope = principal.delegation.scope;
          actorRef = principal.practitioner;
          device = "Device/" + agent.device;
          authenticate = async (tx) => ({
            ...(await session(tx, parts[1], proof, true, path)),
            restrictAccess: restrictAgentAccess,
          });
        } else {
          if (!practitioner) throw denied();
          const csrfErr = this.csrfReject(request);
          if (csrfErr) throw new SearchError(csrfErr, 403);
          const [row] = await this.db`select scope from resource where key=${path} and kind='Task' and not deleted`;
          if (!row) throw unavailable();
          scope = row.scope;
          actorRef = practitioner;
          authenticate = async () => ({
            method,
            principal: { actor: practitioner, practitioner, epoch: method },
          });
        }
        const result = await editTasks(
          this.db,
          {
            scope,
            base: this.base,
            practitioner: actorRef,
            device,
            key: transitionKey(request),
            requiredCheck: this.requiredCheck,
            authenticate,
            committed: (sent, _committedRes, originals) => {
              if (scope === "public") this.onTaskCommitted?.(sent, originals);
            },
          },
          [
            {
              task: path,
              method: request.method,
              ifMatch: request.headers.get("if-match") ?? undefined,
              patch,
              resource: request.method === "PUT" ? body : undefined,
            },
          ],
        );
        const entry = result.entry[0];
        return new Response(serializeResource(entry.resource), {
          headers: {
            ...headers,
            etag: entry.response.etag,
            location: this.base + "/" + entry.response.location,
          },
        });
      }
      const taskOp =
        /^(Task\/[A-Za-z0-9.-]{1,64})\/\$(populate|transition|validate-transition)$/.exec(
          path
        );
      const target = taskOp?.[1];
      const action = taskOp?.[2];
      const identify = async (tx: TransactionSQL) => {
        if (!parts)
          return {
            access: await viewer(tx, practitioner),
            person: practitioner,
          };
        const { principal } = await session(tx, parts[1], proof, false, target);
        if (principal.delegation.issue !== target) throw unavailable();
        return {
          access: await resolveAccess(tx, principal),
          person: principal.practitioner,
          delegated: true,
        };
      };
      if (target && action === "populate" && request.method === "GET") {
        if (
          [...url.searchParams.keys()].some(
            (key) =>
              !["transition", "previousOnly"].includes(key) ||
              url.searchParams.getAll(key).length !== 1
          )
        )
          throw new SearchError("Unexpected form parameters");
        return await prepareForm(
          this.db,
          target,
          Object.fromEntries(url.searchParams),
          identify
        );
      }
      if (!target || request.method !== "POST")
        return this.reader.handle(request, async (tx) => {
          if (!parts) return viewer(tx, practitioner);
          const record = await credential(tx, parts[1], proof);
          if (!broadScope(record.scope))
            return resolveAccess(tx, (await issueSession(tx, parts[1], record)).principal);
          const agent = await broadAgent(tx, record);
          const principal = {
            actor: "Basic/" + agent.token, practitioner: "Practitioner/" + agent.owner,
            epoch: (record.versionId ?? "1") + ":" + record.scope,
          };
          const raw = record.scope === "account"
            ? await resolveAccess(tx, principal)
            : await issueAccess(tx, principal);
          return restrictAgentAccess(raw);
        });
      if (!parts) throw denied();
      if (
        url.search ||
        !/^application\/(fhir\+)?json(?:\s*;|$)/i.test(
          request.headers.get("content-type")?.trim() ?? ""
        )
      )
        throw new SearchError("Expected FHIR JSON Parameters", 415);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 1024 * 1024)
        throw new SearchError("Operation too large", 413);
      let input: any;
      try {
        input = parseResource(raw);
        validateResource(input);
      } catch {
        throw new SearchError("Invalid FHIR Parameters");
      }
      if (action === "populate") {
        if (
          input.resourceType !== "Parameters" ||
          input.parameter?.length !== 1 ||
          input.parameter[0].name !== "transition" ||
          !input.parameter[0].valueCode
        )
          throw new SearchError("Expected a transition");
        return await prepareForm(this.db, target, input, identify);
      }
      const authorize = (tx: TransactionSQL) =>
        session(tx, parts[1], proof, true, target);
      const { agent, principal } = await this.db.begin(async (tx) =>
        session(tx, parts[1], proof, false, target)
      );
      if (principal.delegation.issue !== target) throw unavailable();
      if (input.resourceType !== "Parameters" || input.parameter?.length !== 2)
        throw new SearchError("Expected transition and questionnaireResponse");
      const code = input.parameter.find(
        (p: any) => p.name === "transition"
      )?.valueCode;
      const qr = input.parameter.find(
        (p: any) => p.name === "questionnaireResponse"
      )?.resource;
      const ifMatch = request.headers.get("if-match");
      if (!ifMatch) throw new SearchError("Expected If-Match", 428);
      const key = transitionKey(request, code, action === "validate-transition");
      const result = await transition(
        this.db,
        {
          scope: principal.delegation.scope,
          communityDecisions: true,
          base: this.base,
          explicitKey: request.headers.has("idempotency-key"),
          practitioner: principal.practitioner,
          device: "Device/" + agent.device,
          authenticate: authorize,
          requiredCheck: this.requiredCheck,
        },
        {
          task: target,
          preview: action === "validate-transition",
          key,
          transition: code,
          questionnaireResponse: qr,
          ifMatch,
        }
      );
      if (action === "validate-transition")
        return Response.json(result, { headers });
      const entry = result.entry[0];
      return new Response(serializeResource(entry.resource), {
        headers: {
          ...headers,
          etag: entry.response.etag,
          location: this.base + "/" + entry.response.location,
        },
      });
    } catch (e) {
      if (e instanceof FormFailure)
        return Response.json(e.outcome, { status: e.status, headers });
      const status = e instanceof SearchError ? e.status : 500;
      const code = issueCode(status);
      return Response.json(
        {
          resourceType: "OperationOutcome",
          issue: [
            {
              severity: "error",
              code,
              diagnostics:
                e instanceof SearchError ? e.message : "Cannot process request",
            },
          ],
        },
        { status, headers: status === 503 ? { ...headers, "retry-after": "2" } : headers }
      );
    }
  }
}
