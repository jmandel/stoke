import { rosterSpace, rosterId } from "../wiki/membership";
import { isAttendanceResponse as isRoll } from "../wiki/attendance-fhir";
import { draftIdOf, EXT_PAGE, isDraft, isPageResource } from "../wiki/model";
// Agent tokens on the proxy (docs/agent-pivots.md, "Tokens"): the /auth/agent-tokens
// endpoints, bearer verification, the per-write scope check and the Provenance agents for a
// token write.
//
//  - Native PG mode (`store: pgAgentTokenStore(db)`): tokens live in `public.agent_tokens` with
//    atomic `revoked_at` and conditional `last_used_at` updates (no 30 s JS cache, no `revokedHere`
//    race Set, no async If-Match PUT loops).
//  - Fallback FHIR mode (when `store` is omitted): legacy Basic+Device transaction store.
//  - CSRF protection (Security #3): `POST /auth/agent-tokens*` enforces strict `Origin` +
//    `Sec-Fetch-Site: same-origin` (blocking same-site `*.exe.xyz` and cross-site attacks) and
//    requires `application/json` / `application/fhir+json` `Content-Type` on token creation.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readLimited } from "../binary/server";
import { CS_KIND, SYS_SPACE_KEY, taskSpaceId } from "../model";
import { spaceOf } from "../forms/model";
import {
  authMethodExtension, type AuthMethod, DEFAULT_LABEL, DEFAULT_LIFETIME_DAYS, MAX_LIFETIME_DAYS, TOKEN_PREFIX, basicToToken, formatScope, isTokenBasic, parseScope,
  tokenDevice, tokenState, tokenToBasic, type Scope, type TokenRecord,
} from "./model";
import { pgAgentTokenStore, ensureAgentTokensTable, memoryAgentTokenStore, type AgentTokenStore } from "./pgStore";

export { pgAgentTokenStore, ensureAgentTokensTable, memoryAgentTokenStore, type AgentTokenStore };

/** The agent behind a token write: who it acts for, its Device and its scope. */
export interface Agent { token: string; device: string; label: string; owner: string; scope: Scope }
/** The proxy's view of one write (server.ts `Write`). */
export interface AgentWrite { method: "POST" | "PUT" | "DELETE"; type: string; id?: string; resource?: any; current?: any; ifMatch?: string; fullUrl?: string }

type Deny = (status: number, message: string, code?: string) => Error;
interface Deps {
  /** Native PostgreSQL agent_tokens store (preferred; eliminates Basic+Device cache & races). */
  store?: AgentTokenStore;
  /** Optional private registry for hosts that separate credentials from workspace searches. */
  registry?: {
    accepts(scope: Scope): boolean;
    load(id: string): Promise<TokenRecord | undefined>;
    mine(owner: string): Promise<TokenRecord[]>;
    commit(entry: any[]): Promise<unknown>;
  };
  upstream: string;
  /** SESSION_SECRET; without it tokens are refused (503). */
  pepper: string | undefined;
  /** Optional allowed origin override (defaults to request URL origin). */
  allowedOrigin?: string;
  deny: Deny;
  /** A read from the FHIR server (undefined when not found). */
  read: (path: string) => Promise<any>;
  /** The form a canonical names (url|version, or the latest version of a url). */
  resolveForm: (canonical: string | undefined) => Promise<any>;
  practitionerName: (id: string) => Promise<string>;
}

const LAST_USED_EVERY = 10 * 60_000;
const CACHE_FOR = 30_000;

/** Provenance agents for a write: the user as author, plus the token's Device as performer on their behalf. */
export function provenanceAgents(who: string | undefined, method: AuthMethod | undefined, a?: Agent): any[] {
  const author = {
    extension: [authMethodExtension(who ? method ?? "picked" : "anonymous")],
    type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author", display: "Author" }] },
    who: who ? { reference: `Practitioner/${who}` } : { display: "Anonymous" },
  };
  if (!a) return [author];
  return [author, {
    type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "performer", display: "Performer" }] },
    who: { reference: `Device/${a.device}`, display: a.label },
    onBehalfOf: { reference: `Practitioner/${a.owner}` },
  }];
}

import { allowedOriginsFor } from "../server/csrf";

/** Check strict Origin + Sec-Fetch-Site: same-origin on mutating agent-token requests. */
function csrfError(req: Request, allowedOrigin?: string): string | undefined {
  const allowed = allowedOriginsFor(req, allowedOrigin ? [allowedOrigin] : []);
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite != null && fetchSite !== "same-origin") {
    return `Cross-origin or same-site request refused (Sec-Fetch-Site: ${fetchSite})`;
  }
  const origin = req.headers.get("origin");
  if (origin != null && !allowed.has(origin)) {
    return `Origin ${origin} is not allowed`;
  }
  const hasCookie = Boolean(req.headers.get("cookie"));
  if (hasCookie && (!origin || !allowed.has(origin))) {
    return "Cookie-authenticated mutation requires a same-origin Origin header";
  }
  if (hasCookie && fetchSite != null && fetchSite !== "same-origin") {
    return "Cookie-authenticated mutation requires Sec-Fetch-Site: same-origin";
  }
  return undefined;
}

export function agentAuth(d: Deps) {
  const noPepper = () => d.deny(503, "Agent tokens are disabled: the server has no SESSION_SECRET", "security");
  const hash = (secret: string) => { if (!d.pepper) throw noPepper(); return createHmac("sha256", d.pepper).update(secret).digest("base64url"); };
  // Legacy fallback cache (unused when native PG `d.store` is provided).
  const cache = new Map<string, { t: TokenRecord; at: number }>();
  const revokedHere = new Set<string>();

  async function put(path: string, body: any, ifMatch?: string) {
    const r = await fetch(`${d.upstream}/${path}`, { method: "PUT", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json", ...(ifMatch ? { "if-match": `W/"${ifMatch}"` } : {}) }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`PUT ${path}: ${r.status} ${(await r.text()).slice(0, 300)}`);
    return r.json();
  }
  async function transaction(entry: any[]) {
    if (d.registry) return d.registry.commit(entry);
    const r = await fetch(d.upstream, { method: "POST", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" }, body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }) });
    if (!r.ok) throw Object.assign(new Error(`Agent transaction failed (${r.status})`), { status: r.status });
    return r.json();
  }
  async function load(id: string, fresh = false): Promise<TokenRecord | undefined> {
    if (d.store) return d.store.get(id);
    if (d.registry) return d.registry.load(id);
    const c = cache.get(id);
    if (!fresh && c && Date.now() - c.at < CACHE_FOR) return c.t;
    const b = await d.read(`Basic/${id}`);
    if (!b || !isTokenBasic(b)) { cache.delete(id); return; }
    const t = basicToToken(b);
    cache.set(id, { t, at: Date.now() });
    return t;
  }

  /** Who a request acts as when it carries a bearer token (throws 401 for a bad one); undefined without one. */
  async function fromBearer(req: Request): Promise<Agent | undefined> {
    const h = req.headers.get("authorization");
    if (!h) return;
    const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
    if (!m) throw d.deny(401, "Authorization must be `Bearer jft_<id>.<secret>` (an agent token from /agents)", "login");
    if (!d.pepper) throw noPepper();
    const tm = new RegExp(`^${TOKEN_PREFIX}([A-Za-z0-9-]{1,64})\\.([A-Za-z0-9_-]{43,})$`).exec(m[1]);
    const t = tm ? await load(tm[1]) : undefined;
    const want = t?.secretHash, got = tm ? hash(tm[2]) : "";
    if (!t || !want || want.length !== got.length || !timingSafeEqual(Buffer.from(want), Buffer.from(got))) throw d.deny(401, "Unknown agent token", "login");
    if (!d.store && revokedHere.has(t.id)) throw d.deny(401, "This agent token was revoked", "login");
    const state = tokenState(t);
    if (state !== "active") throw d.deny(401, `This agent token was ${state === "revoked" ? `revoked on ${t.revoked}` : `valid until ${t.expires}`}; ask its owner for a new one`, "login");
    const scope = parseScope(t.scope);
    if (!scope || (scope.kind === "all-issues" && !d.registry && !d.store)) throw d.deny(401, `This agent token has an unreadable scope (${t.scope})`, "login");
    if (d.store) {
      if (!t.lastUsed || Date.now() - Date.parse(t.lastUsed) > LAST_USED_EVERY) {
        d.store.touchLastUsed(t.id, LAST_USED_EVERY).catch(() => {});
      }
    } else if (!t.lastUsed || Date.now() - Date.parse(t.lastUsed) > LAST_USED_EVERY) {
      t.lastUsed = new Date().toISOString();
      load(t.id, true).then((cur) => cur && !revokedHere.has(t.id) && !cur.revoked && cur.versionId && put(`Basic/${t.id}`, tokenToBasic({ ...cur, lastUsed: t.lastUsed }), cur.versionId)).catch(() => {});
    }
    return { token: t.id, device: t.device, label: t.label, owner: t.owner, scope };
  }

  // ---------- scope ----------
  /** Is this resource (of `type`) inside the space Group/<groupId> with key `key`? */
  async function inSpace(type: string, r: any, all: AgentWrite[], groupId: string, key: string, depth = 0): Promise<boolean> {
    if (!r) return false;
    switch (type) {
      case "Task": return taskSpaceId(r) === groupId;
      case "Group": return r.id === groupId || (r.id === rosterId(groupId) && rosterSpace(r) === groupId);
      case "Basic": return r.code?.coding?.some((c: any) => c.system === CS_KIND && c.code === "sprint") && r.subject?.reference === `Group/${groupId}`;
      case "Questionnaire": return spaceOf(r) === groupId;
      case "Composition": return r.subject?.reference === `Group/${groupId}`;
      case "QuestionnaireResponse": {
        if (isRoll(r) && /^Composition\/[a-z0-9.-]+-draft$/i.test(r.subject?.reference))
          return (await d.read(r.subject.reference))?.subject?.reference === "Group/" + groupId;
        const f = await d.resolveForm(r.questionnaire); return Boolean(f && spaceOf(f) === groupId);
      }
      case "Communication": {
        const about = r.partOf?.[0]?.reference as string | undefined;
        if (!about || depth > 2) return false;
        const inTx = all.find((w) => w.resource && (w.fullUrl === about || `${w.type}/${w.id}` === about));
        if (inTx) return inSpace(inTx.type, inTx.resource, all, groupId, key, depth + 1);
        const [t, id] = about.split("/");
        return inSpace(t, await d.read(`${t}/${id}`), all, groupId, key, depth + 1);
      }
      default: return false;
    }
  }

  /**
   * Hold one write to the token's scope (throws 403/428). Called for every write of a
   * request made with a token, before the type's own rule.
   */
  async function checkScope(w: AgentWrite, all: AgentWrite[], a: Agent) {
    const what = `${w.method} ${w.type}${w.id ? `/${w.id}` : ""}`;
    const refuse = (why: string) => d.deny(403, `The agent token “${a.label}” has scope ${formatScope(a.scope)}: ${why} (${what})`);
    if (w.method === "PUT" && !w.ifMatch && w.current) throw d.deny(428, `${what}: agent writes must send If-Match: W/"<versionId>" with the version they read`, "required");
    const s = a.scope;
    if (s.kind === "all-issues") throw refuse("use the native issue workflow");
    if (s.kind === "account") return;
    if (s.kind === "draft") {
      if (w.method === "PUT" && isRoll(w.current) && isRoll(w.resource) && w.current.subject?.reference === "Composition/" + draftIdOf(s.id) &&
         w.resource.subject?.reference === w.current.subject.reference) {
        const draft = await d.read(w.current.subject.reference);
        if (draft?.extension?.some((e: any) => e.url === EXT_PAGE.draftOf && e.valueReference?.reference === "Composition/" + s.id)) return;
      }
      if (w.type !== "Composition" || w.method !== "PUT" || w.id !== draftIdOf(s.id) || !w.resource)
        throw refuse("only edits to the specified shared draft are permitted");
      for (const r of [w.current, w.resource]) {
        if (!r) continue;
        const targets = (r.extension ?? []).filter((e: any) => e.url === EXT_PAGE.draftOf);
        if (targets.length !== 1 || targets[0].valueReference?.reference !== "Composition/" + s.id)
          throw refuse("draft-of must match the authorized page");
      }
      return;
    }
    if (s.kind === "issues") {
      if (w.type === "Task" && w.method === "PUT" && w.id && s.ids.includes(w.id)) return;
      if (w.type === "Communication" && w.method !== "DELETE" && w.resource) {
        for (const r of [w.resource, w.current]) {
          if (r && (r.partOf?.length !== 1 || !s.ids.some((id) => r.partOf[0].reference === "Task/" + id)))
            throw refuse("each comment must belong to one selected issue");
        }
        return;
      }
      throw refuse("only updates and comments on the selected issues are permitted");
    }
    if (w.type === "Binary" || w.type === "DocumentReference") {
      if (s.kind === "form") throw refuse("it may not upload or delete images");
      const key = s.kind === "space" ? (await d.read(`Group/${s.id}`))?.identifier?.find((i: any) => i.system === SYS_SPACE_KEY)?.value : undefined;
      for (const r of [w.resource, w.current]) {
        const ref: string = (w.type === "Binary" ? r?.securityContext?.reference : r?.context?.related?.[0]?.reference) ?? "";
        if (!r) continue;
        const [t, id] = ref.split("/");
        const target = /^[A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/.test(ref) ? await d.read(`${t}/${id}`) : undefined;
        const ok = s.kind === "issue"
          ? ref === `Task/${s.id}` || (t === "Communication" && target?.partOf?.[0]?.reference === `Task/${s.id}`)
          : Boolean(key && target && (await inSpace(t, target, all, s.id, key)));
        if (!ok) throw refuse(`the image belongs to ${ref || "nothing"} (securityContext), which is outside its scope`);
      }
      return;
    }
    if (s.kind === "form") {
      if (isRoll(w.current) || isRoll(w.resource)) throw refuse("attendance requires access to the shared draft");
      if (w.type !== "QuestionnaireResponse" || w.method === "DELETE") throw refuse("it may only create and amend responses to its form");
      for (const r of [w.resource, w.current]) if (r && (r.questionnaire ?? "").split("|")[0] !== s.url) throw refuse(`the response is to ${r.questionnaire ?? "no form"}, not ${s.url}`);
      return;
    }
    if (s.kind === "issue") {
      if (w.type === "Task") {
        if (w.method !== "PUT" || w.id !== s.id) throw refuse(`it may only update Task/${s.id}`);
        return;
      }
      if (w.type === "Communication" && w.method !== "DELETE") {
        for (const r of [w.resource, w.current]) if (r && r.partOf?.[0]?.reference !== `Task/${s.id}`) throw refuse(`comments must be on Task/${s.id} (partOf), not ${r.partOf?.[0]?.reference ?? "nothing"}`);
        return;
      }
      throw refuse(`it may only update Task/${s.id} and post or edit comments on it`);
    }
    const g = await d.read(`Group/${s.id}`);
    const key = g?.identifier?.find((i: any) => i.system === SYS_SPACE_KEY)?.value;
    if (!key) throw refuse(`the space Group/${s.id} no longer exists`);
    for (const r of [w.resource, w.current]) {
      if (r && !(await inSpace(w.type, r, all, s.id, key))) throw refuse(`${w.type}${r.id ? `/${r.id}` : ""} is not in the space ${key}`);
    }
  }

  /** For every caller: agent-token records are never written through /fhir. */
  function guard(w: AgentWrite) {
    if (w.type === "Basic" && (isTokenBasic(w.resource) || isTokenBasic(w.current))) throw d.deny(403, "Agent tokens are managed with /auth/agent-tokens (or /agents), not written through /fhir");
  }

  // ---------- /auth/agent-tokens ----------
  const json = (body: any, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  const err = (status: number, message: string) => json({ error: message }, status);
  const publicView = (t: TokenRecord, writes?: number) => {
    const { secretHash: _h, ...rest } = t;
    return { ...rest, state: tokenState(t), ...(writes != null ? { writes } : {}) };
  };

  /** Every token the account owns. */
  async function mine(owner: string): Promise<TokenRecord[]> {
    if (d.store) return d.store.listByOwner(owner);
    if (d.registry) return d.registry.mine(owner);
    const out: TokenRecord[] = [];
    const base = new URL(d.upstream).pathname.replace(/\/$/, "");
    let path: string | undefined = `Basic?code=${encodeURIComponent(`${CS_KIND}|agent-token`)}&author=Practitioner/${owner}&_count=500`;
    for (let n = 0; path; n++) {
      if (n >= 1000) throw new Error("listing agent tokens: too many pages");
      const b = await d.read(path);
      if (!b) throw new Error("listing agent tokens: the FHIR server did not answer");
      for (const e of b.entry || []) if (isTokenBasic(e.resource)) out.push(basicToToken(e.resource));
      const next: string | undefined = b.link?.find((l: any) => l.relation === "next")?.url;
      if (!next) break;
      const u = new URL(next);
      path = u.pathname.slice(base.length).replace(/^\//, "") + u.search;
    }
    const seen = new Set<string>();
    return out.filter((t) => !seen.has(t.id) && seen.add(t.id)).sort((x, y) => y.created.localeCompare(x.created));
  }

  async function revoke(t: TokenRecord, owner: string): Promise<TokenRecord | undefined> {
    if (d.store) {
      try { return await d.store.revoke(t.id, owner); } catch { return; }
    }
    const timestamp = new Date().toISOString();
    revokedHere.add(t.id);
    try {
      const name = await d.practitionerName(owner);
      for (let attempt = 0; attempt < 3; attempt++) {
        const revoked = { ...t, revoked: timestamp };
        try {
          await transaction([
            { resource: tokenToBasic(revoked), request: { method: "PUT", url: `Basic/${t.id}`,
              ...(t.versionId && { ifMatch: `W/"${t.versionId}"` }) } },
            { resource: tokenDevice(revoked, name), request: { method: "PUT", url: `Device/${t.device}` } },
          ]);
          return revoked;
        } catch (e: any) {
          if (![409, 412].includes(e.status)) return;
          const current = await load(t.id, true);
          if (!current || current.owner !== owner || current.device !== t.device) return;
          if (current.revoked) return current;
          t = current;
        }
      }
    } catch {
      return;
    } finally {
      cache.delete(t.id);
    }
  }
  const revokeError = () => err(503, "Could not confirm revocation. Retry revocation before leaving this page.");

  async function checkTarget(s: Scope): Promise<string | undefined> {
    if (s.kind === "form") return (await d.resolveForm(s.url)) ? undefined : `No form has the url ${s.url}`;
    if (s.kind === "draft") {
      const page = await d.read("Composition/" + s.id);
      return page && isPageResource(page) && !isDraft(page) ? undefined : "Choose a published wiki page";
    }
    if (s.kind === "issues") {
      const bundle = await d.read("Task?_id=" + s.ids.join(",") + "&_elements=id&_count=" + s.ids.length);
      const present = new Set(bundle?.entry?.map((e: any) => e.resource?.id));
      if (s.ids.some((id) => !present.has(id))) return "Some selected issues are unavailable. Refresh the list.";
    }
    if (s.kind === "issue") return (await d.read(`Task/${s.id}`)) ? undefined : `Task/${s.id} does not exist`;
    if (s.kind === "space") return (await d.read(`Group/${s.id}`)) ? undefined : `Group/${s.id} does not exist`;
  }

  /**
   * POST /auth/agent-tokens {label, scope, expiresInDays}   create (answers with the bearer once)
   * GET  /auth/agent-tokens                                  your tokens, with the writes each made
   * POST /auth/agent-tokens/<id>/revoke                      revoke one
   * POST /auth/agent-tokens/revoke-all                       revoke all of yours
   */
  async function route(req: Request, user: string | undefined): Promise<Response> {
    if (req.headers.get("authorization")) return err(403, "Agent tokens cannot create or manage tokens; use the site (/agents) as yourself");
    if (!user) return err(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) first");
    if (!d.pepper) return err(503, "Agent tokens are disabled: the server has no SESSION_SECRET");
    const path = new URL(req.url).pathname.replace(/^\/auth\/agent-tokens\/?/, "");
    if (req.method === "GET" && !path) {
      const ts = await mine(user);
      if (new URL(req.url).searchParams.get("counts") === "false")
        return json({ tokens: ts.map((t) => publicView(t)) });
      const counts: number[] = [];
      for (let i = 0; i < ts.length; i += 8) {
        counts.push(...await Promise.all(ts.slice(i, i + 8).map((t) => d.read(`Provenance?agent=Device/${t.device}&_summary=count`).then((b) => b?.total ?? 0))));
      }
      return json({ tokens: ts.map((t, k) => publicView(t, counts[k])) });
    }
    if (req.method !== "POST") return err(405, `${req.method} is not supported here`);
    // Security #3: enforce strict Origin + Sec-Fetch-Site: same-origin on all mutating routes.
    const csrf = csrfError(req, d.allowedOrigin);
    if (csrf) return err(403, csrf);

    if (path === "revoke-all") {
      if (d.store) {
        try {
          const revoked = await d.store.revokeAll(user);
          return json({ revoked });
        } catch {
          return revokeError();
        }
      }
      const live = (await mine(user)).filter((t) => tokenState(t) === "active");
      let failed = false;
      for (const t of live) if (!(await revoke(t, user))) failed = true;
      if (failed) return revokeError();
      return json({ revoked: live.length });
    }
    const rm = /^([A-Za-z0-9-]{1,64})\/revoke$/.exec(path);
    if (rm) {
      const t = await load(rm[1], true);
      if (!t || t.owner !== user) return err(404, `You have no agent token ${rm[1]}`);
      const result = t.revoked ? t : await revoke(t, user);
      return result ? json(publicView(result)) : revokeError();
    }
    if (path) return err(404, "Not found");

    // Security #3: require JSON Content-Type on POST /auth/agent-tokens creation (blocks simple-request form CSRF).
    const ct = req.headers.get("content-type") ?? "";
    if (!/^application\/(?:fhir\+)?json(?:\s*;|$)/i.test(ct)) {
      return err(415, "Content-Type must be application/json");
    }
    const limited = await readLimited(req, 10_000);
    if ("refused" in limited) {
      return err(
        limited.refused === "busy" ? 503 : 413,
        limited.refused === "busy" ? "Server is busy; retry shortly" : "Request body too large",
      );
    }
    let body: any = null;
    try {
      body = JSON.parse(limited.text);
    } catch {
      body = null;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return err(400, "Request body must be a JSON object");
    }
    const rawLabel = body.label == null ? DEFAULT_LABEL : String(body.label);
    if (/[\x00-\x1f\x7f]/.test(rawLabel)) return err(400, "Token label cannot contain control characters");
    const label = rawLabel.trim().slice(0, 60) || DEFAULT_LABEL;
    const scope = parseScope(String(body.scope ?? ""));
    if (!scope) return err(400, "scope must be draft:<page id>, form:<Questionnaire url>, issue:<Task id>, issues:<comma-separated Task ids>, space:<Group id> or account");
    if (d.store) {
      if (d.store.accepts && !d.store.accepts(scope)) return err(400, "This credential registry does not support the requested scope");
    } else if ((!d.registry && scope.kind === "all-issues") || (d.registry && !d.registry.accepts(scope))) {
      return err(400, "This credential registry does not support the requested scope");
    }
    const bad = await checkTarget(scope);
    if (bad) return err(400, bad);
    const days = body.expiresInDays == null ? DEFAULT_LIFETIME_DAYS : Number(body.expiresInDays);
    if (!Number.isFinite(days) || days <= 0 || days > MAX_LIFETIME_DAYS) return err(400, `expiresInDays must be between 1 and ${MAX_LIFETIME_DAYS}`);
    const suffix = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url"); // 256 bits
    const now = new Date();
    const t: TokenRecord = {
      id: `at-${suffix}`, device: `agent-${suffix}`, label, scope: formatScope(scope), owner: user,
      created: now.toISOString(), expires: new Date(now.getTime() + days * 864e5).toISOString(), secretHash: hash(secret),
    };
    const ownerName = await d.practitionerName(user);
    if (d.store) {
      await d.store.create(t, ownerName);
    } else {
      await transaction([
        { resource: tokenDevice(t, ownerName), request: { method: "PUT", url: `Device/${t.device}` } },
        { resource: tokenToBasic(t), request: { method: "PUT", url: `Basic/${t.id}` } },
      ]);
    }
    return json({ ...publicView(t), token: `${TOKEN_PREFIX}${t.id}.${secret}` }, 201);
  }

  return { fromBearer, checkScope, guard, provenanceAgents, route };
}
