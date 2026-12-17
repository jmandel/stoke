import type { TransactionSQL } from "bun";
import type { Agent } from "../../agent/server";
import { SearchError } from "../query";
import type { Access } from "../store";
import type { RequiredCheck } from "../validation";
import { broadScope } from "./credentials";

export type IssueWriter = {
  base: string;
  actor: string;
  method: "picked" | "github" | "token";
  access: (tx: TransactionSQL) => Promise<Access>;
  authenticateAgent?: (tx: TransactionSQL, lock: boolean) => Promise<Agent>;
  requiredCheck?: RequiredCheck;
};

// Filing and discussion use the owner's live permissions. Both require an
// explicit broad grant. Authenticate once to choose the receipt's Device,
// then pin the same credential before any write or receipt replay.
export async function issueAgent(tx: TransactionSQL, ctx: IssueWriter, initial?: Agent) {
  if (ctx.method !== "token") return;
  const agent = await ctx.authenticateAgent?.(tx, !!initial);
  if (!agent || "Practitioner/" + agent.owner !== ctx.actor ||
      (initial && (agent.token !== initial.token || agent.device !== initial.device ||
        agent.scope.kind !== initial.scope.kind)))
    throw new SearchError("Credential unavailable", 401);
  if (!broadScope(agent.scope.kind))
    throw new SearchError("Broader issue access required", 403);
  return agent;
}
