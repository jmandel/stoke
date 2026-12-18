import type { TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { collectionOf } from "../../forms/collection";
import { parseRevision } from "../wire";
import { policyExtension } from "./policy";

// The answer and all versions of its evidence share a scope. A grant
// depends on current access to the home, including for the original author.
export function answerScope(id: string, actor: string) {
  return (
    "answer-" +
    createHash("sha256")
      .update(JSON.stringify([id, actor]))
      .digest("hex")
  );
}
export function managesPolicy(policy: any, actor: string) {
  return !!policy?.extension?.some(
    (e: any) => e.url === policyExtension("manager") && e.valueReference?.reference === actor,
  );
}
export async function answerScopes(
  tx: TransactionSQL,
  actor: string,
  scopes: string[],
  managed: Set<string>,
  admin: boolean,
) {
  // Interactive IDs are reserved under fc-. Historical imports use
  // page-reader visibility and never contribute additional grants.
  const rows =
    await tx`select v.body,r.scope from resource r join revision v on r.key=v.key and r.current_version=v.version
 where r.key>='Basic/fc-' and r.key<'Basic/fc.' and r.scope in ${tx(scopes)} and not r.deleted
 order by r.key`;
  if (!rows.length) return [];
  const grants = new Set<string>(),
    all: string[] = [];
  for (const row of rows) {
    const b = parseRevision(row.body),
      c = collectionOf(b);
    if (c?.visibility !== "private") continue;
    if (admin || managed.has(row.scope) || b.author?.reference === actor) all.push("Basic/" + c.id);
    grants.add(answerScope(c.id, actor));
  }
  if (all.length) {
    const digests = all.map((v) => createHash("md5").update(v.toLowerCase()).digest("hex"));
    const authors = await tx`select distinct t.scope from term t where t.code='collection'
 and t.folded_digest is not null
 and t.folded_digest=any(${tx.array(digests)}::uuid[])
 and t.value=any(${tx.array(all)}::text[]) and t.scope like 'answer-%' order by t.scope`;
    for (const row of authors) grants.add(row.scope);
  }
  return [...grants];
}
