import { editIssue } from "../community/issueEdit";
import { installedSourceRepairs } from "../community/sourceRepair";
import { installedNavigation } from "../community/profileNavigation";
import { isIdentityScope } from "../community/account";
import { identityBindings } from "./service/contact";
import { FHIR_BASE } from "../serverOrigin";
import { reassign } from "../community/reassignment";
import { spaceAdministration } from "./access/admin";
import { prepareForm } from "./service/form";
import { pageReads } from "./service/pages";
import { arg as workflowArg } from "../workflow/server";
// Local rehearsal adapter. server.ts authenticates the request first. A
// credential can still be revoked while waiting for the decision lock.
import { refreshHub } from "./events/refresh";
import { executeCommand } from "./commit";
import { bindEvidence } from "./publication";
import { draftIdOf } from "../wiki/model";
import { ScopedService, viewer, publicPractitioner, verifyDraftAgent } from "./service";
import { SQL } from "bun";
import { requestPoolSize } from "./search/admission";
import { admitWrite, admitBallot, ballotHeaders } from "./writeAdmission";
import { basicToToken, isTokenBasic, tokenState } from "../agent/model";
import type { Agent } from "../agent/server";
import { transition, transitionKey } from "./transition";
import { isResourceType, parseResource, serializeResource } from "./wire";
import { SearchError } from "./query";

// Standard reads and read-only batches must resolve the viewer through
// the same service, even for resource types the app itself rarely uses.
function scopedGet(path: string) {
  if (path === "/fhir" || path === "/fhir/" ||
      /^\/fhir\/[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}\/(?:[A-Z][A-Za-z]+|\*)$/.test(path)) return true;
  if (path === "/fhir/Task/$or" || path === "/fhir/_history") return true;
  const match = /^\/fhir\/([A-Z][A-Za-z]+)(?:\/([A-Za-z0-9.-]+))?(?:\/_history(?:\/[0-9]+)?)?$/.exec(path);
  if (!match || !isResourceType(match[1])) return false;
  const [, type, id] = match;
  // Live subscriptions have their own ownership checks. The host also
  // serves generated analytics libraries and Stoke operation definitions.
  return type !== "Subscription" &&
    !(type === "Library" && id?.startsWith("analytics-")) &&
    !(type === "OperationDefinition" && id?.startsWith("stoke-"));
}

export async function rehearsalEngine(dsn: string, upstream: string) {
  const url = new URL(dsn);
  if (
    url.hostname !== "127.0.0.1" ||
    !/^\/journey_[a-f0-9]{32}$/.test(url.pathname) ||
    new URL(upstream).hostname !== "127.0.0.1" ||
    process.env.STOKE_DEMO_BIND !== "127.0.0.1" ||
    process.env.STOKE_DEMO !== "1"
  )
    throw Error("Expected disposable loopback workspace");
  const db = new SQL(dsn, { max: requestPoolSize(process.env.STOKE_ENGINE_POOL_SIZE) });
  const locks = new SQL(dsn, {max:4, idleTimeout:30});
  const coordinateBallot = <T>(job: () => Promise<T>) => admitBallot(locks, db, job);
  const coordinate = <T>(keys: Set<string>, job: () => Promise<T>) => admitWrite(locks, keys, job);
  const mixed = process.env.STOKE_ENGINE_MIXED === "1";
  const service = mixed
    ? new ScopedService(
        db,
        FHIR_BASE,
        process.env.SESSION_SECRET!,
        undefined,
        undefined,
        process.env.STOKE_ENGINE_TRACKER_INTAKE === "1",
        process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
          ? identityBindings(process.env.STOKE_IDENTITY_BINDINGS) : undefined,
        await installedNavigation(db),
        installedSourceRepairs(),
        process.env.STOKE_DEMO === "1"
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
    p: { practitioner?: string; method?: string; agent?: Agent }
  ) {
    const who = p.practitioner;
    if (!who)
      throw new SearchError("Sign in before submitting a decision", 401);
    const { method, agent } = p;
    if (method !== "picked" && method !== "token")
      throw new SearchError("Unsupported rehearsal identity", 403);
    const practitioner = "Practitioner/" + who;
    const task = "Task/" + id;
    const preview = new URL(req.url).pathname.endsWith("/$validate-transition");
    const code = workflowArg(body, "transition");
    if ((code === reassign || code === editIssue) && (!mixed || method !== "picked" || agent))
      throw new SearchError("Use the scoped workflow service", 403);
    const key = transitionKey(req, code, preview);
    const ifMatch = req.headers.get("if-match");
    if (!ifMatch) throw new SearchError("A decision requires If-Match", 428);
    let change: { sent: any; current: any } | undefined;
    const scope = mixed
      ? (
          await db`select scope from resource where key=${task} and kind='Task' and not deleted`
        )[0]?.scope
      : "public";
    if (!scope || scope === "authority" || isIdentityScope(scope) || (agent && scope !== "public"))
      throw new SearchError("Unavailable", 404);
    const res = await transition(
      db,
      {
        scope,
        base: service?.base,
        communityDecisions: mixed && method === "picked" && !agent,
        explicitKey: req.headers.has("idempotency-key"),
        practitioner,
        device: agent ? "Device/" + agent.device : undefined,
        authenticate: async (tx) => {
          if (method === "token") {
            if (!agent) return null;
            const [row] =
              await tx`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
           where r.key=${
             "Basic/" + agent.token
           } and not r.deleted and r.scope='public' for share of r`;
            if (!row) return null;
            const credential = parseResource(row.body);
            if (!isTokenBasic(credential)) return null;
            const live = basicToToken(credential);
            if (
              live.owner !== who ||
              live.device !== agent.device ||
              !Number.isFinite(Date.parse(live.expires)) ||
              tokenState(live) !== "active"
            )
              return null;
            if (live.scope !== "issue:" + id)
              throw new SearchError("Outside delegated issue", 403);
          }
          return {
            method,
            agent,
            principal: {
              actor: who,
              practitioner,
              epoch: agent?.token ?? "demo",
            },
          };
        },
        committed: (sent, current) => {
          // Only public changes can enter the legacy cache and broadcast path.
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
      }
    );
    return { res, change };
  }
  const hub = mixed
    ? await refreshHub(db, process.env.SESSION_SECRET!)
    : undefined;
  const observe = hub
    ? (id: string, send: (event: string, data: object) => void) => {
        const person = "Practitioner/" + id;
        return hub(
          person,
          () =>
            db.begin("isolation level repeatable read read only", (tx) =>
              viewer(tx, person)
            ),
          send
        );
      }
    : undefined;
  // Never borrow a signed-in reader's scopes when deriving shared data.
  // The calendar and account list have public-only equivalents on the bridge.
  // Mixed workspaces must still resolve their outlines for the actual viewer.
  const sharedReads = {db, access:{actor:"public",epoch:"1",scopes:["public"]}};
  const publicOutline = !mixed && process.env.STOKE_PUBLIC_PROJECTIONS === "1";
  const administerSpaces = spaceAdministration(db, mixed, service?.base);
  const [features] = await db`select to_regprocedure('public.issue_context_keys(text)') is not null as discovery`;
  const knownPractitioner = async (id: string, historical: boolean) =>
    !!(await publicPractitioner(db, "Practitioner/" + id, historical));
  // Keep the verified grant in process. Revalidate on every serializable
  // attempt, then use the same public draft and Provenance graph as the bridge.
  async function saveAgentDraft(agent: Agent, bundle: any) {
    if (!service || agent.scope.kind !== "draft") throw new SearchError("Draft grant required", 403);
    const id = agent.scope.id;
    const request = bundle.entry?.[0]?.request;
    if (request?.method !== "PUT" || request.url !== "Composition/" + draftIdOf(id) ||
        (!request.ifMatch && request.ifNoneMatch !== "*"))
      throw new SearchError("Conditional draft save required", 428);
    const raw = serializeResource(bundle);
    const result = await executeCommand(db, {
      actor: "Basic/" + agent.token, scope: "public", device: "Device/" + agent.device,
      base: service.base, bindEvidence,
    }, "draft", raw, async tx => {
      await verifyDraftAgent(tx, agent, id);
      return () => parseResource(raw);
    });
    return new Response(serializeResource(result));
  }
  return { saveAgentDraft, scopedGet, knownPractitioner, issueDiscovery: !!features.discovery, coordinate, coordinateBallot, ballotHeaders, decide, populate, service, SearchError, pageReads, observe, publicOutline, sharedReads, administerSpaces };
}
