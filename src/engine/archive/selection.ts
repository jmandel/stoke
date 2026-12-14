import type { TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { resolveAccess, authorityScope } from "../access";
import type { Principal } from "../access";
import { policyOf, person } from "../access/policy";
import { parseResource } from "../wire";

// A trusted operator supplies the authenticated identity and requests
// complete ownership boundaries. Never turn a partial grant into a backup.
export type Selection = { principal: Principal; scopes: string[] };
export type Projection = {
  scopes: string[];
  policies: { scope: string; root: string; revisionDigest: string }[];
  omitted: Record<string, number>;
};

export async function selectScopes(tx: TransactionSQL, request: Selection) {
  const deny = () => new Error("Export scope unavailable");
  if (
    !request?.principal ||
    request.principal.delegation ||
    !person.test(request.principal.practitioner) ||
    !Array.isArray(request.scopes) ||
    !request.scopes.length
  )
    throw deny();
  const principal = { ...request.principal };
  const scopes = [...new Set(request.scopes)].sort();
  const [actor] =
    await tx`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
 where r.key=${principal.practitioner} and r.scope='public' and not r.deleted`;
  if (!actor || parseResource(actor.body).active === false) throw deny();
  const access = await resolveAccess(tx, principal);
  if (
    access.actor !== principal.actor ||
    access.only ||
    scopes.some((s) => s === authorityScope || !access.scopes.includes(s))
  )
    throw deny();
  const projection: Projection = { scopes, policies: [], omitted: {} };
  const policies =
    await tx`select r.key,v.version,v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
 where r.scope=${authorityScope} and r.kind='Basic' and not r.deleted order by r.key`;
  for (const row of policies) {
    const policy = policyOf({ ...row, body: parseResource(row.body) });
    if (!policy || !scopes.includes(policy.scope)) continue;
    projection.policies.push({
      scope: policy.scope,
      root: policy.root,
      revisionDigest: createHash("sha256").update(row.body).digest("hex"),
    });
  }
  await tx`set local role engine_reader`;
  await tx`select set_config('engine.access',${JSON.stringify({
    ...access,
    scopes,
  })},true)`;
  const [guard] = await tx`select row_security_active('resource') and row_security_active('revision') as active`;
  if (!guard.active) throw deny();
  return projection;
}

// Count omissions by the referring FHIR element. Only compare against
// exported keys. A missing target and a private one are indistinguishable.
export class Dependencies {
  private pending: { key: string; version: number | null; path: string }[] = [];
  constructor(readonly projection: Projection) {}
  async flush(tx: TransactionSQL) {
    if (!this.pending.length) return;
    const rows = await tx`select d.path,count(*)::int as n
      from jsonb_to_recordset(${JSON.stringify(this.pending)}::text::jsonb) d(key text,version integer,path text)
      left join resource r on r.key=d.key
      left join revision v on v.key=r.key and v.version=coalesce(d.version,r.current_version)
      where v.body is null group by d.path`;
    const omissions = this.projection.omitted;
    for (const { path, n } of rows) omissions[path] = (omissions[path] ?? 0) + n;
    this.pending = [];
  }
  scan(resource: any) {
    const visit = (node: any, path: string) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) visit(child, path);
        return;
      }
      for (const [name, value] of Object.entries(node)) {
        if (name === "reference" && typeof value === "string") {
          const match = /^([A-Z][A-Za-z0-9]+\/[A-Za-z0-9.-]{1,64})(?:\/_history\/([A-Za-z0-9.-]{1,64}))?$/.exec(
            value
          );
          if (!match) continue;
          // Version zero cannot exist. Use it for opaque or oversized pins.
          const version =
            match[2] === undefined
              ? null
              : /^[1-9]\d*$/.test(match[2]) && Number(match[2]) <= 2147483647
              ? Number(match[2])
              : 0;
          this.pending.push({ key: match[1], version, path });
        } else visit(value, path + "." + name);
      }
    };
    if (resource) visit(resource, resource.resourceType);
  }
}
