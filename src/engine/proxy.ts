// Local rehearsal adapter. server.ts authenticates the request first. A
// credential can still be revoked while waiting for the decision lock.
import { SQL } from "bun";
import { basicToToken, isTokenBasic, tokenState } from "../agent/model";
import type { Agent } from "../agent/server";
import { transition } from "./transition";
import { parseResource } from "./wire";
import { SearchError } from "./query";

export function rehearsalDecisions(dsn: string, upstream: string) {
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
  return async function decide(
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
    const key = req.headers.get("idempotency-key") ?? crypto.randomUUID();
    if (!key || key.length > 160)
      throw new SearchError("Invalid operation key");
    const ifMatch = req.headers.get("if-match");
    if (!ifMatch) throw new SearchError("A decision requires If-Match", 428);
    let change: { sent: any; current: any } | undefined;
    const res = await transition(
      db,
      {
        scope: "public",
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
          change = { sent, current };
        },
      },
      {
        task,
        key,
        ifMatch,
        transition: body?.transition,
        questionnaireResponse: body?.questionnaireResponse,
      }
    );
    return { res, change };
  };
}
export { SearchError };
