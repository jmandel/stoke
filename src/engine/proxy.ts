import { BinaryFiles } from "./blobs";
import { pageReads } from "./service/pages";
import { arg as workflowArg, workflowServer } from "../workflow/server";
// Local rehearsal adapter. server.ts authenticates the request first. A
// credential can still be revoked while waiting for the decision lock.
import { refreshHub } from "./events/refresh";
import { ScopedService, viewer } from "./service";
import { SQL } from "bun";
import { basicToToken, isTokenBasic, tokenState } from "../agent/model";
import type { Agent } from "../agent/server";
import { transition } from "./transition";
import { parseResource } from "./wire";
import { SearchError } from "./query";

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
  const db = new SQL(dsn);
  const mixed = process.env.STOKE_ENGINE_MIXED === "1";
  const service = mixed
    ? new ScopedService(
        db,
        process.env.PUBLIC_URL! + "/fhir",
        process.env.SESSION_SECRET!,
        new BinaryFiles(process.env.STOKE_ENGINE_OBJECTS!)
      )
    : undefined;
  async function populate(id: string, input: any, who?: string) {
    if (!service) throw new SearchError("Scoped service required", 503);
    const { get } = pageReads(service, who);
    const read = async (path: string) => {
      try {
        return await get(path);
      } catch (e) {
        if (e instanceof SearchError && e.status === 404) return undefined;
        throw e;
      }
    };
    const wf = workflowServer({
      read,
      readCached: read,
      practitionerName: async (id) =>
        (await read("Practitioner/" + id))?.name?.[0]?.text ?? id,
      deny: (status, message) => new SearchError(message, status),
      send: async () => {
        throw Error("Unexpected write during population");
      },
    });
    const result = await wf.populate(id, input, { practitioner: who });
    result.headers.set("cache-control", "private, no-store");
    return result;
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
    const key = req.headers.get("idempotency-key") ?? crypto.randomUUID();
    if (!key || key.length > 160)
      throw new SearchError("Invalid operation key");
    const ifMatch = req.headers.get("if-match");
    if (!ifMatch) throw new SearchError("A decision requires If-Match", 428);
    let change: { sent: any; current: any } | undefined;
    const scope = mixed
      ? (
          await db`select scope from resource where key=${task} and kind='Task' and not deleted`
        )[0]?.scope
      : "public";
    if (!scope || scope === "authority" || (agent && scope !== "public"))
      throw new SearchError("Unavailable", 404);
    const res = await transition(
      db,
      {
        scope,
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
        transition: workflowArg(body, "transition"),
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
  return { decide, populate, service, SearchError, pageReads, observe };
}
