import {answerScopes, managesPolicy} from "./collections";
import type { TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import type { Access } from "../store";
import { parseRevision } from "../wire";
import { adminRoster,directMember,evidence, isUserScope, person, policyOf, userScope } from "./policy";
import type { Fact } from "./policy";
export { authorityScope, subscriptionScope, membershipGroup, policyResource, userScope, isUserScope, userScopePrefix } from "./policy";

// Supplied by a trusted session adapter after verifying the credential and
// any delegation. Neither HTTP parameters nor the FHIR profile identify a user.
export type Principal = {
  actor: string;
  practitioner: string;
  epoch: string;
  delegation?: { scope: string; issue?: string };
};

async function hasLiveTask(tx: TransactionSQL, scope: string, issue: string) {
  if (!/^Task\/[A-Za-z0-9.-]{1,64}$/.test(issue)) return false;
  const [task] = await tx`select 1 from resource where key=${issue}
    and scope=${scope} and kind='Task' and not deleted`;
  return !!task;
}

// Public data stays public. On restricted scopes, constrain all-issues
// grants natively in SQL RLS via resource_owner_task (Tasks and records
// whose entire history belongs to a live Task in that scope).
// A private wiki page in the same space never becomes searchable here.
export async function issueAccess(tx: TransactionSQL, principal: Principal): Promise<Access> {
  const access = await resolveAccess(tx, principal);
  const scopes = access.scopes.filter(scope => scope !== "public" && !isUserScope(scope));
  if (!scopes.length) return access;
  return { ...access, issuesOnly: true };
}

// Start from the viewer's direct group references, then expand matching
// policies to *all* policies in each scope. A competing policy must defeat
// the grant even when its audience or root would not match this reader.
async function authorityCandidates(tx: TransactionSQL, practitioner: string) {
  // Look up the body only when a current evidence row cannot stand in
  // for the group. Joining revision here can scan every historical version
  // of a frequently edited group before checking the current head.
  // Keep the head lookup behind a lateral boundary. Pushing the scope
  // filter into it can scan every authority group for each membership.
  return tx`with member_keys as materialized (
      select distinct t.key from term t where t.scope='authority' and t.code='member'
        and t.folded_digest=md5(lower(${practitioner}))::uuid and t.value=${practitioner}
    ), groups as materialized (
      select r.key,r.current_version as version,
        coalesce(m.evidence,(select v.body from revision v
          where v.key=r.key and v.version=r.current_version)) as body,
        m.key is null as possible_roster
      from member_keys k cross join lateral (
        select key,current_version,scope,deleted,kind from resource where key=k.key offset 0
      ) r
      left join authority_member m on m.key=r.key and m.version=r.current_version and m.person=${practitioner}
      where r.scope='authority' and not r.deleted and r.kind='Group'
    )
    select key,version,body,null::text as live_scope,transaction_timestamp() as stamp from groups
    union all
    select p.*,transaction_timestamp() from public.read_policy_candidates(
      array['*',${practitioner}::text] || array(
        select key from groups union all
        select '@cochair' where exists(select from groups where possible_roster)
      )
    ) p
    order by key`;
}

// Run once inside the reader's repeatable-read transaction, before switching
// to engine_reader. No policy, roster or member list is returned to the client.
export async function resolveAccess(
  tx: TransactionSQL,
  principal: Principal | null
): Promise<Access> {
  if (
    !principal ||
    !principal.actor ||
    !principal.epoch ||
    !person.test(principal.practitioner)
  )
    return { actor: "anonymous", epoch: "public", scopes: ["public"] };
  const { actor, practitioner, epoch, delegation } = principal;
  const scopes = ["public"];
  const proof = createHash("sha256").update(
    JSON.stringify([practitioner, epoch, delegation])
  );
  const rows = await authorityCandidates(tx, practitioner);
  const groups = new Map<string, Fact>();
  const live = new Map<string, string>();
  const policies = new Map<string, ReturnType<typeof policyOf>>();
  for (const row of rows) {
    const body = parseRevision(row.body);
    const fact = { key: row.key, version: row.version, body };
    if (body.resourceType === "Group") groups.set(row.key, fact);
    const policy = policyOf(fact);
    if (!policy || (delegation && delegation.scope !== policy.scope)) continue;
    if (row.live_scope) live.set(policy.root, row.live_scope);
    // Competing policies must never accidentally combine their audiences.
    policies.set(policy.scope, policies.has(policy.scope) ? undefined : policy);
  }
  const managed = new Set<string>();
  if (policies.size) {
    const now = new Date(rows[0].stamp).toISOString();
    for (const p of policies.values()) {
      if (!p || live.get(p.root) !== p.scope) continue;
      const revisions = evidence(p.fact, groups, practitioner, now);
      if (!revisions) continue;
      proof.update(JSON.stringify(revisions));
      scopes.push(p.scope);
      if(managesPolicy(p.fact.body,practitioner))managed.add(p.scope);
    }
  }
  const admin = !delegation && groups.has(adminRoster) &&
    directMember(groups.get(adminRoster)?.body,practitioner,new Date(rows[0].stamp).toISOString());
  let answers: string[] = [];
  // The person's own private scope: only their own session (the actor is the
  // person, as "Practitioner/<id>" or "<id>"), never a delegated issue token or an
  // account-wide agent token (actor "Basic/<token>").
  const ownSession = actor === practitioner || "Practitioner/" + actor === practitioner;
  if (!delegation && ownSession) scopes.push(userScope(practitioner));
  if (!delegation) {
    answers = await answerScopes(tx, practitioner, scopes, managed,admin);
    if(answers.length) proof.update(JSON.stringify(answers));
    scopes.push(...answers);
  }
  const access: Access = { actor, epoch: proof.digest("hex"), scopes };
  if (managed.size) access.managed = [...managed];
  if (admin) access.workspaceAdmin = true;
  if (answers.length) access.responseScopes = answers;
  if (delegation?.issue !== undefined) {
    if (
      scopes.includes(delegation.scope) &&
      delegation.scope !== "public" &&
      !isUserScope(delegation.scope) &&
      (await hasLiveTask(tx, delegation.scope, delegation.issue))
    ) {
      access.only = [delegation.issue];
      access.ownerTask = delegation.issue;
    } else {
      access.only = [];
    }
  }
  return access;
}
