import type { TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import type { Access } from "../store";
import { parseResource } from "../wire";
import { authorityScope, evidence, person, policyOf } from "./policy";
import type { Fact } from "./policy";
export { authorityScope, membershipGroup, policyResource } from "./policy";

// Supplied by a trusted session adapter after verifying the credential and
// any delegation. Neither HTTP parameters nor the FHIR profile identify a user.
export type Principal = {
  actor: string;
  practitioner: string;
  epoch: string;
  delegation?: { scope: string; issue?: string };
};

async function issueKeys(tx: TransactionSQL, scope: string, issue: string) {
  if (!/^Task\/[A-Za-z0-9.-]{1,64}$/.test(issue)) return [];
  const [task] = await tx`select key from resource where key=${issue}
    and scope=${scope} and kind='Task' and not deleted`;
  if (!task) return [];

  // A key grants history too. Reject shared and reparented comments or
  // responses unless every stored version belongs to this single Task.
  const rows =
    await tx`select r.key,v.body from resource r join revision v using(key)
    where r.scope=${scope} and not r.deleted and v.body is not null
      and r.kind in ('Communication','QuestionnaireResponse')
      and exists(select from term t where t.key=r.key and t.value=${issue}
         and t.code = case r.kind when 'Communication' then 'part-of' else 'subject' end)
    order by r.key`;
  const owned = new Map<string, boolean>();
  for (const row of rows) {
    const b = parseResource(row.body);
    const single =
      b.resourceType === "Communication"
        ? b.partOf?.length === 1 && b.partOf[0].reference === issue
        : b.subject?.reference === issue;
    owned.set(row.key, owned.get(row.key) !== false && single);
  }
  return [
    issue,
    ...Array.from(owned)
      .filter(([, ok]) => ok)
      .map(([key]) => key),
  ];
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
  const rows =
    await tx`select r.key,v.version,v.body,transaction_timestamp() as stamp
    from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.scope=${authorityScope} and r.kind in ('Basic','Group') and not r.deleted
    order by r.key`;
  const groups = new Map<string, Fact>();
  const policies = new Map<string, ReturnType<typeof policyOf>>();
  for (const row of rows) {
    const body = parseResource(row.body);
    const fact = { key: row.key, version: row.version, body };
    if (body.resourceType === "Group") groups.set(row.key, fact);
    const policy = policyOf(fact);
    if (!policy || (delegation && delegation.scope !== policy.scope)) continue;
    // Competing policies must never accidentally combine their audiences.
    policies.set(policy.scope, policies.has(policy.scope) ? undefined : policy);
  }
  if (policies.size) {
    const roots = Array.from(policies.values(), (p) => p?.root).filter(Boolean);
    const live = await tx`select key,scope from resource where key in
      (select jsonb_array_elements_text(${JSON.stringify(
        roots
      )}::text::jsonb)) and not deleted`;
    const current = new Map(
      live.map((r: { key: string; scope: string }) => [r.key, r.scope])
    );
    const now = new Date(rows[0].stamp).toISOString();
    for (const p of policies.values()) {
      if (!p || current.get(p.root) !== p.scope) continue;
      const revisions = evidence(p.fact, groups, practitioner, now);
      if (!revisions) continue;
      proof.update(JSON.stringify(revisions));
      scopes.push(p.scope);
    }
  }
  const access: Access = { actor, epoch: proof.digest("hex"), scopes };
  if (delegation?.issue !== undefined)
    access.only =
      scopes.includes(delegation.scope) && delegation.scope !== "public"
        ? await issueKeys(tx, delegation.scope, delegation.issue)
        : [];
  return access;
}
