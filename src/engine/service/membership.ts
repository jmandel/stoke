import type { SQL, TransactionSQL } from "bun";
import { provenanceAgents } from "../../agent/server";
import { membershipRoster, reportedBasis, reportedRole, reportedTerm, representativeInput } from "../../community/membership";
import { operationCoding } from "../../provenance";
import { executeCommand } from "../commit";
import { SearchError } from "../query";
import type { Access } from "../store";
import type { RequiredCheck } from "../validation";
import { isSubsetted, parseResource, serializeResource, validateResource } from "../wire";
import { isSteward } from "./contact";

const unavailable = () => new SearchError("Membership record unavailable", 404);
const changed = () => new SearchError("The membership or role changed. Review both records.", 412);
const invalid = () => new SearchError("Supply a representative, a dated action and a reason.", 422);

export async function representative(
  db: SQL, actor: string, method: "picked" | "github", req: Request, basisKey: string,
  viewer: (tx: TransactionSQL) => Promise<Access>, requiredCheck?: RequiredCheck,
) {
  if (req.method !== "POST") throw new SearchError("Expected POST", 405);
  if (!/^application\/fhir\+json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? ""))
    throw new SearchError("Expected FHIR JSON Parameters", 415);
  if (new URL(req.url).search || req.headers.has("if-none-match") || req.headers.has("if-none-exist"))
    throw new SearchError("Unexpected membership request parameters");
  const key = req.headers.get("idempotency-key");
  if (!key || key.length > 255) throw new SearchError("Supply a stable Idempotency-Key");
  const match = req.headers.get("if-match");
  if (!match || !/^W\/"[1-9]\d*"$/.test(match)) throw new SearchError("Supply the reviewed membership ETag", 428);
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 16384) throw new SearchError("Membership request too large", 413);
  let claim;
  try {
    const input = parseResource(raw);
    validateResource(input);
    claim = representativeInput(input);
  } catch { throw invalid(); }
  if (!claim) throw invalid();
  const { person, previous, reason } = claim;

  // The role, evidence and prior version must share the basis audience.
  // Neither a directory listing nor the membership roster grants read access.
  async function membership(tx: TransactionSQL, lock: boolean) {
    if (!await isSteward(tx, actor, lock, membershipRoster))
      throw new SearchError("Membership stewardship is required", 403);
    const access = await viewer(tx);
    if (access.only || !access.scopes.length) throw unavailable();
    const [row] = await tx`select r.scope,v.body from resource r join revision v
      on r.key=v.key and v.version=r.current_version where r.key=${basisKey} and not r.deleted
      and r.scope not in ('public','authority') and r.scope in ${tx(access.scopes)}
      ${lock ? tx`for update of r` : tx``}`;
    if (!row) throw unavailable();
    const basis = parseResource(row.body);
    if (!reportedBasis(basis)) throw unavailable();
    return { scope: row.scope as string, basis };
  }

  const { scope } = await db.begin("isolation level repeatable read read only", tx => membership(tx, false));
  const bundle = await executeCommand(
    db, { actor, scope, key, requiredCheck }, "representative", JSON.stringify([basisKey, match, raw]),
    async tx => {
      const current = await membership(tx, true);
      if (current.scope !== scope) throw unavailable();
      const { basis } = current;
      const org = basis.participatingOrganization.reference;
      const parties = new Set([person, org]);
      if (basis.organization.reference) parties.add(basis.organization.reference);
      const rows = await tx`select r.key,v.body from resource r join revision v
        on r.key=v.key and v.version=r.current_version where r.key in ${tx([...parties])}
        and not r.deleted and (r.scope='public' or (r.kind='Organization' and r.scope=${scope}))
        order by r.key for share of r`;
      if (rows.length !== parties.size) throw unavailable();
      for (const row of rows) {
        const r = parseResource(row.body);
        if (r.modifierExtension || r.implicitRules || r._active || isSubsetted(r) ||
            (row.key !== person && (r.active === false || !r.name?.trim()))) throw unavailable();
      }
      // Also catches simultaneous identical creations with different request
      // keys. The predicate is rechecked on a serializable transaction retry.
      const candidates: { key: string; body: string }[] = await tx`select r.key,v.body from resource r join revision v
        on r.key=v.key and v.version=r.current_version
        where r.kind='PractitionerRole' and not r.deleted and r.scope=${scope} and r.key in (
          select key from term where scope=${scope} and code='practitioner'
            and folded_digest=md5(lower(${person}))::uuid and value=${person})
        order by r.key for update of r`;
      const terms = candidates.flatMap(row => {
        const role = parseResource(row.body);
        const kind = reportedRole(role, person, org, basisKey);
        return kind ? [{ key: row.key as string, kind, role }] : [];
      });
      const prior = previous && terms.find(t => t.key === previous.key);
      if (previous && !prior) throw unavailable();
      await tx`select generation from decision_guard for share`;

      return async () => {
        if (match !== 'W/"' + basis.meta.versionId + '"' ||
            (previous && prior?.role.meta.versionId !== previous.version)) throw changed();
        const kind = claim.kind ?? prior?.kind;
        const period = claim.period ?? { ...prior?.role.period, end: claim.end };
        if (claim.end && prior?.role.period?.end && claim.end > prior.role.period.end)
          throw new SearchError("Use correct to extend an existing term.", 422);
        if (!kind || (period.start && period.end && period.start > period.end) ||
            (period.end && period.end < basis.period?.start) ||
            (period.start && period.start > basis.period?.end))
          throw new SearchError("The role must overlap the membership term.", 422);
        if (terms.some(t => t.kind === kind && t.role.period?.start === period.start &&
            t.role.period?.end === period.end)) throw new SearchError("This term is already recorded.", 409);
        const role = reportedTerm(person, org, basisKey, kind, period);
        const target = previous?.key ?? "urn:uuid:" + crypto.randomUUID();
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const proof = {
          resourceType: "Provenance", recorded: now.toISOString(),
          target: [{ reference: target }],
          entity: [
            { role: "source", what: { reference: basisKey + "/_history/" + basis.meta.versionId } },
            ...(previous ? [{ role: "revision", what: { reference: previous.key + "/_history/" + previous.version } }] : []),
          ],
          activity: { coding: [operationCoding(previous ? "UPDATE" : "CREATE")] },
          reason: [{ text: reason }], agent: provenanceAgents(actor.slice(13), method),
        };
        return { resourceType: "Bundle", type: "transaction", entry: [
          previous ? {
            resource: { ...prior!.role, period, ...(claim.kind && { code: role.code }) },
            request: { method: "PUT", url: target, ifMatch: 'W/"' + previous.version + '"' },
          } : { fullUrl: target, resource: role, request: { method: "POST", url: "PractitionerRole" } },
          { resource: proof, request: { method: "POST", url: "Provenance" } },
        ] };
      };
    }
  );
  const { resource, response } = bundle.entry[0];
  return new Response(serializeResource(resource), { status: previous ? 200 : 201,
    headers: { "content-type": "application/fhir+json", "cache-control": "private, no-store", etag: response.etag } });
}
