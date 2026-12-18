// A current inventory for independent review. This operation never produces
// approval material or rebinds a credential, a claim or an attribution.
import type { TransactionSQL } from "bun";
import { isUserScope, resolveAccess } from "../access";
import { SearchError } from "../query";
import { isSubsetted, parseResource } from "../wire";
import { employmentReferences } from "./contact";

type Citation = { key: string; version: number };
const versioned = (c: Citation) => c.key + "/_history/" + c.version;
const ref = (name: string, reference: string) => ({ name, valueReference: { reference } });
const links = (relation: string, count: number, examples: string[]) => ({
  name: "links", part: [
    { name: "relation", valueCode: relation },
    { name: "count", valueInteger: count },
    ...examples.slice(0, 3).map(key => ref("example", key)),
  ],
});

// Only unversioned direct links to the person in CURRENT public resources.
// Never expand protected work, check grants via public roles or reinterpret
// the actor of a pinned historical version. A repeated link counts once.
const relations = [
  "PractitionerRole.practitioner", "List.item", "Group.member", "Task.owner",
  "Task.requester", "Communication.sender", "Composition.author", "Provenance.agent",
];
async function publicLinks(tx: TransactionSQL, person: string) {
  const rows = await tx`with hits as (
      select distinct r.kind||'.'||t.code as relation,r.key,r.current_version
      from term t join resource r on r.key=t.key
      where t.scope='public' and r.scope='public' and not r.deleted
        and t.code in ${tx(relations.map(relation => relation.split(".")[1]))}
        and t.folded_digest=md5(lower(${person}))::uuid and t.value=${person}
        and r.kind||'.'||t.code in ${tx(relations)}
    ), samples as (
      select *, count(*) over(partition by relation)::integer as total,
        row_number() over(partition by relation order by key) as ordinal from hits
    )
    select * from samples where ordinal<=3 order by relation,ordinal`;
  return relations.map(relation => {
    const hits = rows.filter((row: any) => row.relation === relation);
    return links(relation, hits[0]?.total ?? 0, hits.map((row: any) => row.key + "/_history/" + row.current_version));
  });
}

async function account(tx: TransactionSQL, side: string, citation: Citation, configured: boolean) {
  const practitioner = citation.key;
  const [row] = await tx`select body from revision where key=${practitioner}
    and scope='public' and version=${citation.version}`;
  const person = row?.body && parseResource(row.body);
  if (!person || person.implicitRules || person._implicitRules || person.modifierExtension ||
      person._active || isSubsetted(person))
    throw new SearchError("Review requires complete Practitioner records", 409);
  const jobs = await employmentReferences(tx, practitioner);
  const parameter = {
    name: "account", part: [
      { name: "side", valueCode: side },
      ref("person", versioned(citation)),
      ...(person.active === undefined ? [] : [{ name: "active", valueBoolean: person.active }]),
      { name: "configuredBinding", valueBoolean: configured },
      links("work-contacts", jobs.length, jobs),
      ...await publicLinks(tx, practitioner),
    ],
  };
  // Compare the policy results only. Never use either set to read work or
  // disclose a scope, grant, count or direction of the difference.
  const access = await resolveAccess(tx, { actor: practitioner, practitioner, epoch: "identity-impact" });
  // Each person has their own private user scope; that never makes two accounts differ.
  return { parameter, scopes: new Set(access.scopes.filter(scope => !isUserScope(scope))), active: person.active };
}

export async function identityImpact(
  tx: TransactionSQL, task: any, proposal: { action: string; refs: Citation[] }, bindings: ReadonlyMap<string, number>
) {
  const [a, b, evidence] = proposal.refs;
  const merge = proposal.action === "merge-people";
  const left = await account(tx, merge ? "retain" : "source", a, bindings.has(a.key));
  const right = await account(tx, merge ? "retire" : "destination", b, bindings.has(b.key));
  const [{ stamp }] = await tx`select transaction_timestamp() as stamp`;
  const review = [];
  if (left.scopes.size !== right.scopes.size || [...left.scopes].some(scope => !right.scopes.has(scope)))
    review.push("Read policies differ. Ask an access administrator to review both accounts separately.");
  if (left.active === false || right.active === false)
    review.push("An account is inactive. Preserve its history and review the reason before considering reactivation.");
  if (bindings.has(a.key) && bindings.has(b.key))
    review.push("Both accounts have separate configured identities. Verify each independently.");
  if (task.output)
    review.push("Check the private correction in this case. Public links still show the original actor.");
  review.push(
    merge ? "Check each relationship before retiring a duplicate. Shared work or a matching name does not establish identity."
      : "Allocate source accounts, dated roles and disputed records individually. Leave uncertain records for review.",
    "Inspect the import ledger and provider records separately. Configured bindings cover only the protected identity service.",
    "This preview covers supported work contacts and selected current public links. Review private work, credentials, grants and ballots separately.",
  );
  return {
    resourceType: "Parameters", parameter: [
      ref("case", "Task/" + task.id + "/_history/" + task.meta.versionId),
      { name: "action", valueCode: proposal.action },
      ref("evidence", versioned(evidence)),
      { name: "asOf", valueInstant: stamp.toISOString() },
      left.parameter, right.parameter,
      ...review.map(valueString => ({ name: "review", valueString })),
    ],
  };
}
