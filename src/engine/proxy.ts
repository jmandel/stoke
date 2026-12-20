import { calendarAccess } from "./current";
import { administrators, adminGroup } from "../workflow/access";
import { callScope, fromAppointment } from "../calendar/model";
import type { Actor } from "../calendar/types";
import type { ScopedRow } from "../calendar/service";
import { editIssue } from "../community/issueEdit";
import { viewerDecisionUnits } from "../community/authority";
import { installedSourceRepairs } from "../community/sourceRepair";
import { installedNavigation } from "../community/profileNavigation";
import { isIdentityScope } from "../community/account";
import { isUserScope, subscriptionScope } from "./access/policy";
import { identityBindings } from "./service/contact";
import { FHIR_BASE } from "../serverOrigin";
import { reassign } from "../community/reassignment";
import { operator, spaceAdministration } from "./access/admin";
import { prepareForm } from "./service/form";
import { pageReads } from "./service/pages";
import { arg as workflowArg } from "../workflow/server";
import { refreshChannel, refreshHub } from "./events/refresh";
import { executeCommand, transaction, type Writer } from "./commit";
import { bindEvidence } from "./publication";
import { draftIdOf } from "../wiki/model";
import { BinaryFiles } from "./blobs";
import { ScopedService, viewer, publicPractitioner, verifyDraftAgent } from "./service";
import { Engine } from "./store";
import { nativeFhirStore } from "../server/fhirStore";
import { SQL } from "bun";
import { requestPoolSize } from "./search/admission";
import { admitWrite, admitBallot, ballotHeaders } from "./writeAdmission";
import { basicToToken, isTokenBasic, tokenState, type TokenRecord } from "../agent/model";
import { rowToTokenRecord } from "../agent/pgStore";
import type { Agent } from "../agent/server";
import { transition, transitionKey } from "./transition";
import { isResourceType, parseResource, serializeResource } from "./wire";
import { SearchError } from "./query";

// Standard reads and read-only batches must resolve the viewer through
// the same service, even for resource types the app itself rarely uses.
export function scopedGet(path: string) {
  if (
    path === "/fhir" ||
    path === "/fhir/" ||
    /^\/fhir\/[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}\/(?:[A-Z][A-Za-z]+|\*)$/.test(path)
  )
    return true;
  if (path === "/fhir/Task/$or" || path === "/fhir/_history") return true;
  const match = /^\/fhir\/([A-Z][A-Za-z]+)(?:\/([A-Za-z0-9.-]+))?(?:\/_history(?:\/[0-9]+)?)?$/.exec(path);
  if (!match || !isResourceType(match[1])) return false;
  const [, type, id] = match;
  // Live subscriptions have their own ownership checks. The host also
  // serves generated analytics libraries and Stoke operation definitions.
  return (
    type !== "Subscription" &&
    !(type === "Library" && id?.startsWith("analytics-")) &&
    !(type === "OperationDefinition" && id?.startsWith("stoke-"))
  );
}

/**
 * Native PostgreSQL engine adapter (R1).
 * Connects directly to PostgreSQL in-process (no loopback HTTP bridge, no
 * disposable `journey_*` / `127.0.0.1` / `STOKE_DEMO` production guard).
 */
/**
 * Dedicated scheduling-lock pool cap. Raised from 4 -> 16 so concurrent writers
 * on unrelated issues/ballots never queue behind a 4-connection lock pool while
 * keeping total connections (db=10 + locks=16 + listen<=2 = 28) well below PG's
 * default max_connections=100.
 */
export const LOCKS_POOL_MAX = 16;

export async function nativeEngine(dsn: string) {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw Error("Invalid PostgreSQL DSN");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw Error("Expected a postgres:// DSN for the native engine");
  }
  const db = new SQL(dsn, { max: requestPoolSize(process.env.STOKE_ENGINE_POOL_SIZE) });
  const locks = new SQL(dsn, { max: LOCKS_POOL_MAX, idleTimeout: 30 });
  const coordinateBallot = <T>(job: () => Promise<T>, scope?: string) => admitBallot(locks, db, job, scope);
  const coordinate = <T>(keys: Set<string>, job: () => Promise<T>) => admitWrite(locks, keys, job);
  const mixed = process.env.STOKE_ENGINE_MIXED === "1";
  const objectsDir = process.env.STOKE_ENGINE_OBJECTS?.trim();
  if (objectsDir && !objectsDir.startsWith("/")) {
    throw Error("STOKE_ENGINE_OBJECTS must be an absolute path");
  }
  const files = objectsDir ? new BinaryFiles(objectsDir) : undefined;
  const engine = new Engine(db, FHIR_BASE, files);
  const store = nativeFhirStore(db, engine, FHIR_BASE);
  const subscriptionStore = nativeFhirStore(db, engine, FHIR_BASE, subscriptionScope);
  const [legacySub] = await db`select exists(select 1 from resource where kind = 'Subscription' and scope <> ${subscriptionScope}) as found`;
  if (legacySub?.found) {
    await Promise.allSettled([locks.close(), db.close()]);
    throw Error(
      `Legacy Subscription rows exist outside ${subscriptionScope} scope. Run src/engine/access/subscription-scope.sql before starting.`,
    );
  }

  const githubEnabled = Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
  const secret = process.env.SESSION_SECRET ?? "";
  const service = mixed
    ? new ScopedService(
        db,
        FHIR_BASE,
        secret,
        files,
        undefined,
        process.env.STOKE_ENGINE_TRACKER_INTAKE === "1",
        githubEnabled ? identityBindings(process.env.STOKE_IDENTITY_BINDINGS) : undefined,
        await installedNavigation(db),
        installedSourceRepairs(),
        process.env.STOKE_DEMO === "1" && !githubEnabled,
      )
    : undefined;

  async function populate(id: string, input: any, who?: string) {
    if (!service) throw new SearchError("Scoped service required", 503);
    const person = who ? "Practitioner/" + who : undefined;
    return prepareForm(db, "Task/" + id, input, async (tx) => ({
      access: await viewer(tx, person),
      person,
    }));
  }

  async function decide(
    req: Request,
    id: string,
    body: any,
    p: { practitioner?: string; method?: string; agent?: Agent },
  ) {
    const who = p.practitioner;
    if (!who) throw new SearchError("Sign in before submitting a decision", 401);
    const { method, agent } = p;
    if (method !== "picked" && method !== "github" && method !== "token") {
      throw new SearchError("Unsupported identity for workflow decision", 403);
    }
    const practitioner = "Practitioner/" + who;
    const task = "Task/" + id;
    const preview = new URL(req.url).pathname.endsWith("/$validate-transition");
    const code = workflowArg(body, "transition");
    const interactive = method === "picked" || method === "github";
    if ((code === reassign || code === editIssue) && (!mixed || !interactive || agent)) {
      throw new SearchError("Use the scoped workflow service", 403);
    }
    const key = transitionKey(req, code, preview);
    const ifMatch = req.headers.get("if-match");
    if (!ifMatch) throw new SearchError("A decision requires If-Match", 428);
    let change: { sent: any; current: any } | undefined;
    const scope = mixed
      ? (await db`select scope from resource where key=${task} and kind='Task' and not deleted`)[0]?.scope
      : "public";
    if (!scope || scope === "authority" || scope === subscriptionScope || isIdentityScope(scope) || isUserScope(scope) || (agent && scope !== "public")) {
      throw new SearchError("Unavailable", 404);
    }
    const res = await transition(
      db,
      {
        scope,
        base: service?.base ?? FHIR_BASE,
        communityDecisions: mixed && interactive && !agent,
        explicitKey: req.headers.has("idempotency-key"),
        practitioner,
        device: agent ? "Device/" + agent.device : undefined,
        authenticate: async (tx) => {
          if (method === "token") {
            if (!agent) return null;
            let live: TokenRecord | undefined;
            const [hasTbl] = await tx`select to_regclass('public.agent_tokens') is not null as exists`;
            if (hasTbl?.exists) {
              const [pgRow] = await tx`select id, device, owner, label, scope, secret_hash, created_at, expires_at, last_used_at, revoked_at
                from public.agent_tokens where id=${agent.token} for share`;
              if (pgRow) live = rowToTokenRecord(pgRow);
            }
            if (!live) {
              const [row] = await tx`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
                where r.key=${"Basic/" + agent.token} and not r.deleted and r.scope='public' for share of r`;
              if (!row) return null;
              const credential = parseResource(row.body);
              if (!isTokenBasic(credential)) return null;
              live = basicToToken(credential);
            }
            if (
              live.owner !== who ||
              live.device !== agent.device ||
              !Number.isFinite(Date.parse(live.expires)) ||
              tokenState(live) !== "active"
            )
              return null;
            if (live.scope !== "issue:" + id) {
              throw new SearchError("Outside delegated issue", 403);
            }
            // Security #7: pass token-scoped Principal with actor "Basic/<token>" and delegation,
            // never an ownSession principal that inherits user:<id> or workspaceAdmin.
            return {
              method,
              agent,
              principal: {
                actor: "Basic/" + agent.token,
                practitioner,
                epoch: agent.token,
                delegation: { scope, issue: task },
              },
            };
          }
          return {
            method,
            agent: undefined,
            principal: {
              actor: practitioner,
              practitioner,
              epoch: method,
            },
          };
        },
        committed: (sent, current) => {
          if (scope === "public") change = { sent, current };
        },
      },
      {
        task,
        key,
        ifMatch,
        preview,
        transition: code,
        questionnaireResponse: workflowArg(body, "questionnaireResponse"),
      },
    );
    return { res, change };
  }

  const hub = mixed && secret ? await refreshHub(db, secret) : undefined;
  const observe = hub
    ? (id: string, send: (event: string, data: object) => void) => {
        const person = "Practitioner/" + id;
        return hub(
          person,
          () => db.begin("isolation level repeatable read read only", (tx) => viewer(tx, person)),
          send,
        );
      }
    : undefined;

  // R3: Drive cache & directory invalidation directly from PG LISTEN/NOTIFY (`stoke_refresh`),
  // replacing the 4-second HTTP `_history` polling backstop on native PG.
  const refreshListeners = new Set<(tag: string) => void>();
  let listening = false;
  async function onRefresh(listener: (tag: string) => void) {
    refreshListeners.add(listener);
    if (!listening) {
      listening = true;
      await db.listen(
        refreshChannel,
        (tag) => {
          for (const fn of refreshListeners) {
            try { fn(tag); } catch { /* listener errors must not kill PG listener */ }
          }
        },
        () => {
          for (const fn of refreshListeners) {
            try { fn("reconnect"); } catch { /* ignore */ }
          }
        },
      );
    }
    return () => { refreshListeners.delete(listener); };
  }

  // Never borrow a signed-in reader's scopes when deriving shared data.
  const sharedReads = { db, access: { actor: "public", epoch: "1", scopes: ["public"] } };
  const publicOutline = !mixed && process.env.STOKE_PUBLIC_PROJECTIONS === "1";
  const administerSpaces = spaceAdministration(db, mixed, service?.base ?? FHIR_BASE);
  const [features] = await db`select to_regprocedure('public.issue_context_keys(text)') is not null as discovery`;
  const knownPractitioner = async (id: string, historical: boolean) =>
    !!(await publicPractitioner(db, "Practitioner/" + id, historical));

  const isOperator = async (who: string): Promise<boolean> => {
    try {
      return await db.begin("isolation level repeatable read read only", (tx) => operator(tx, who));
    } catch {
      return false;
    }
  };

  // Direct PG scoped read/commit hooks for calendar R2 (native RLS scopes, zero loopback HTTP).
  async function readScoped(path: string, scope?: string): Promise<any | null> {
    const clean = path.replace(/^\/+/, "");
    const [row] = scope !== undefined
      ? await db`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
          where r.key=${clean} and r.scope=${scope} and not r.deleted`
      : await db`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
          where r.key=${clean} and (r.scope='public' or r.scope like 'user:%' or r.scope like 'calendar:%') and not r.deleted`;
    return row ? parseResource(row.body) : null;
  }

  async function commitScoped(
    rows: (Omit<ScopedRow, "version"> & { version?: string })[],
    actor: Actor,
  ): Promise<{ version: string; updated: string }[]> {
    if (!rows.length) return [];
    const actorRef = actor.practitioner ? "Practitioner/" + actor.practitioner : "synthetic-proxy";
    const scope = rows[0].scope;
    const calls = rows.every(row => row.resource.resourceType === "Appointment");
    if (calls && !actor.practitioner)
      throw new SearchError("Calendar account required", 403);
    if (!calls && rows.some(row => row.scope !== scope || row.previousScope))
      throw new SearchError("Invalid scoped batch", 403);
    const entry = rows.map(({ resource, version }) => ({
      resource,
      request: {
        method: "PUT",
        url: `${resource.resourceType}/${resource.id}`,
        ...(version ? { ifMatch: `W/"${version}"` } : { ifNoneMatch: "*" }),
      },
    }));
    const calendar: Writer["calendar"] = calls ? {
      rows: new Map(entry.map(({ request }, i) => [request.url, rows[i]])),
      // Recheck chair authority and the locked source host on every retry.
      async authorizeMoves(tx, hosts) {
        const grant = await calendarAccess(tx, actor);
        let admin = false;
        if (process.env.STOKE_DEMO === "1" && !actor.agent) {
          const [group] = await tx`select v.body from resource r join revision v
            on v.key=r.key and v.version=r.current_version
            where r.key=${"Group/" + adminGroup} and r.scope='public' and not r.deleted`;
          admin = !!group && administrators(parseResource(group.body)).includes(actor.practitioner!);
        }
        const sources = await tx`select r.key, v.body from resource r join revision v
          on v.key=r.key and v.version=r.current_version where r.key in ${tx([...hosts.keys()])}`;
        if (sources.length !== hosts.size) throw new SearchError("Calendar changed", 412);
        for (const source of sources) {
          const call = fromAppointment(parseResource(source.body));
          const host = hosts.get(source.key)!;
          if (!call || callScope({ ...call, audience: "chairs" }) !== host || (!admin && !grant.scopes.includes(host)))
            throw new SearchError("Calendar move forbidden", 403);
        }
      },
    } : undefined;
    const res = await transaction(
      db,
      { actor: actorRef, scope, base: FHIR_BASE, calendar },
      { resourceType: "Bundle", type: "transaction", entry },
    );
    return res.entry.map(({ resource }: any) => ({
      version: resource.meta.versionId,
      updated: resource.meta.lastUpdated,
    }));
  }

  // Keep the verified grant in process. Revalidate on every serializable
  // attempt, then use the same public draft and Provenance graph as the bridge.
  async function saveAgentDraft(agent: Agent, bundle: any) {
    if (!service || agent.scope.kind !== "draft") throw new SearchError("Draft grant required", 403);
    const id = agent.scope.id;
    const request = bundle.entry?.[0]?.request;
    if (
      request?.method !== "PUT" ||
      request.url !== "Composition/" + draftIdOf(id) ||
      (!request.ifMatch && request.ifNoneMatch !== "*")
    ) {
      throw new SearchError("Conditional draft save required", 428);
    }
    const raw = serializeResource(bundle);
    const result = await executeCommand(
      db,
      {
        actor: "Basic/" + agent.token,
        scope: "public",
        device: "Device/" + agent.device,
        base: service.base,
        bindEvidence,
      },
      "draft",
      raw,
      async (tx) => {
        await verifyDraftAgent(tx, agent, id);
        return () => parseResource(raw);
      },
    );
    return new Response(serializeResource(result));
  }

  async function close() {
    refreshListeners.clear();
    await Promise.allSettled([locks.close(), db.close()]);
  }

  return {
    db,
    engine,
    store,
    subscriptionFetch: subscriptionStore.fetch,
    files,
    mixed,
    saveAgentDraft,
    scopedGet,
    knownPractitioner,
    isOperator,
    issueDiscovery: !!features.discovery,
    coordinate,
    coordinateBallot,
    ballotHeaders,
    decide,
    populate,
    service,
    SearchError,
    pageReads,
    observe,
    onRefresh,
    readScoped,
    commitScoped,
    publicOutline,
    sharedReads,
    decisionUnits: (practitionerId: string) => viewerDecisionUnits(db, practitionerId),
    administerSpaces,
    close,
  };
}

export type NativeEngine = Awaited<ReturnType<typeof nativeEngine>>;
