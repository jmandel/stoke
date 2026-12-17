import type { TransactionSQL } from "bun";
import type { RequiredCheck } from "../validation";
import { append } from "../commit";
import { SearchError } from "../query";

// Only for trusted, checked administration records. Their references may
// cross scopes, so callers validate every endpoint before staging them in
// the same serializable command as their private Provenance.
export async function stage(tx: TransactionSQL, body: any, scope: string, prior = 0, check?: RequiredCheck) {
  const key = body.resourceType + "/" + body.id;
  const version = prior + 1;
  if (prior) {
    const [row] = await tx`update resource set current_version=${version} where key=${key} and scope=${scope}
      and not deleted and current_version=${prior} returning key`;
    if (!row) throw new SearchError("The policy changed. Reload before saving.", 412);
  } else
    await tx`insert into resource(key,kind,scope,current_version) values(${key},${body.resourceType},${scope},1)`;
  await append(tx, body, version, scope, check);
  await tx`insert into outbox(key,version) values(${key},${version})`;
  return key + "/_history/" + version;
}
