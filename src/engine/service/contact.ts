// The host resolves the signed or simulation identity. Every operation also
// requires current membership of its protected FHIR stewardship group.
import type { SQL, TransactionSQL } from "bun";
import { provenanceAgents } from "../../agent/server";
import { contactScope, employmentCode, isWorkEmail, stewardRoster, validDay } from "../../community/account";
import { operationCoding } from "../../provenance";
import { directMember, person } from "../access/policy";
import { executeCommand } from "../commit";
import { requireGeneration } from "../generations";
import { SearchError } from "../query";
import type { RequiredCheck } from "../validation";
import { isSubsetted, parseResource, serializeResource, subsettedTag, validateResource } from "../wire";

const denied = () => new SearchError("Identity stewardship is required", 403);
const unavailable = () => new SearchError("Contact record unavailable", 404);
const invalid = () => new SearchError("Supply one work email and a reason for the correction", 422);

export function identityBindings(config?: string) {
  if (!config) return;
  const invalidConfig = () => Error("Invalid STOKE_IDENTITY_BINDINGS");
  let bindings;
  try {
    bindings = JSON.parse(config);
  } catch {
    throw invalidConfig();
  }
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) throw invalidConfig();
  const result = new Map<string, number>();
  const subjects = new Set<number>();
  for (const [id, subject] of Object.entries(bindings)) {
    const actor = "Practitioner/" + id;
    if (!person.test(actor) || typeof subject !== "number" || !Number.isSafeInteger(subject) ||
        subject <= 0 || subjects.has(subject)) throw invalidConfig();
    subjects.add(subject);
    result.set(actor, subject);
  }
  return result.size ? result : undefined;
}

export async function isSteward(tx: TransactionSQL, actor: string, lock = false, rosterKey = stewardRoster) {
  const rows = await tx`select r.key,v.body,transaction_timestamp() as stamp from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where not r.deleted and ((r.key=${actor} and r.scope='public')
      or (r.key=${rosterKey} and r.scope='authority'))
    order by r.key ${lock ? tx`for share of r` : tx``}`;
  if (rows.length !== 2) return false;
  const roster = parseResource(rows[0].body);
  const user = parseResource(rows[1].body);
  if (rows[0].key !== rosterKey || rows[1].key !== actor) return false;
  return user.active !== false && !user._active && !user.modifierExtension && !user.implicitRules &&
    !roster.implicitRules && directMember(roster, actor, new Date(rows[0].stamp).toISOString());
}

// Use the native practitioner index only to locate candidates. Read each
// current role and both referenced heads in the same snapshot. A correction
// locks all three before checking its precondition or replaying a receipt.
async function employmentRoles(tx: TransactionSQL, target: { person: string } | { role: string }) {
  const writing = "role" in target;
  const rows = await tx`select r.key,v.version,v.body,pv.body as practitioner,ov.body as employer,
      transaction_timestamp() as stamp
    from resource r join revision v on v.key=r.key and v.version=r.current_version
    join resource p on p.key=v.body::jsonb#>>'{practitioner,reference}'
    join revision pv on pv.key=p.key and pv.version=p.current_version
    join resource o on o.key=v.body::jsonb#>>'{organization,reference}'
    join revision ov on ov.key=o.key and ov.version=o.current_version
    where r.kind='PractitionerRole' and not r.deleted and r.scope=${contactScope}
      and p.kind='Practitioner' and p.scope='public' and not p.deleted
      and o.kind='Organization' and o.scope='public' and not o.deleted
      and ${writing ? tx`r.key=${target.role}` : tx`p.key=${target.person} and r.key in (
        select key from term where code='practitioner' and scope=${contactScope}
          and folded_digest=md5(lower(${target.person}))::uuid and value=${target.person})`}
    order by r.key ${writing ? tx`for update of r for share of p,o` : tx``}`;
  const matches = [];
  for (const row of rows) {
    const role = parseResource(row.body);
    const employer = parseResource(row.employer);
    const practitioner = parseResource(row.practitioner);
    const day = new Date(row.stamp).toISOString().slice(0, 10);
    const details = employmentDetails(role, day);
    if (!details || (writing && !details.point) || "PractitionerRole/" + role.id !== row.key || role.meta?.versionId !== String(row.version) ||
        !available(practitioner) || !available(employer) || !employer.name?.trim() ||
        role.practitioner.reference !== "Practitioner/" + practitioner.id ||
        role.organization.reference !== "Organization/" + employer.id) continue;
    matches.push({ role, point: details.point, day, display: employer.name as string });
  }
  return matches;
}

// Reuse exactly the same visibility and supported-role checks as $work-contacts.
export async function employmentReferences(tx: TransactionSQL, person: string): Promise<string[]> {
  return (await employmentRoles(tx, { person })).map(({ role }) =>
    "PractitionerRole/" + role.id + "/_history/" + role.meta.versionId);
}

function available(resource: any) {
  return resource.active !== false && understood(resource);
}

function understood(resource: any) {
  return !resource._active && !resource.modifierExtension &&
    !resource.implicitRules && !resource._implicitRules && !isSubsetted(resource);
}

// The one supported role capacity is explicit. Do not infer a job from a
// membership, a public office or a ContactPoint that happens to say 'work'.
function employmentDetails(role: any, day: string): { point?: any } | undefined {
  const coding = role.code?.[0]?.coding;
  if (role.resourceType !== "PractitionerRole" || !understood(role) || typeof role.active !== "boolean" ||
      !person.test(role.practitioner?.reference) || !/^Organization\/[A-Za-z0-9.-]{1,64}$/.test(role.organization?.reference) ||
      role.code?.length !== 1 || coding?.length !== 1 || coding[0].system !== employmentCode.system ||
      coding[0].code !== employmentCode.code || !role.period?.start || !validPeriod(role.period)) return;
  const current = role.active && inPeriod(role.period, day);
  const emails = (role.telecom ?? []).filter((point: any) => point.system === "email" && point.use === "work");
  // A former employer's address need not be retained to keep the dated job.
  if (!current && !emails.length) return {};
  if (emails.length !== 1) return;
  const point = emails[0];
  // Unknown annotations might assert verification of the old address.
  if (!isWorkEmail(point.value) || (point.period && !validPeriod(point.period)) ||
      Object.keys(point).some(k => !["id", "system", "use", "value", "rank", "period"].includes(k))) return;
  if (!current) return {};
  if (point.period && !inPeriod(point.period, day)) return;
  return { point };
}

function validPeriod(period: any) {
  return !period._start && !period._end &&
    (!period.start || validDay(period.start)) && (!period.end || validDay(period.end)) &&
    (!period.start || !period.end || period.start <= period.end);
}

function inPeriod(period: any, day: string) {
  return (!period.start || period.start <= day) && (!period.end || day <= period.end);
}

// The full role can include unrelated contact details and evidence. Project
// the selected work email and current public employer name on both endpoints.
function project(role: any, point: any, display: string) {
  return {
    resourceType: "PractitionerRole", id: role.id,
    meta: { versionId: role.meta.versionId, tag: [subsettedTag] },
    practitioner: { reference: role.practitioner.reference },
    organization: { reference: role.organization.reference, display },
    active: role.active,
    period: { start: role.period.start, end: role.period.end },
    code: [{ coding: [employmentCode], text: "Employment" }],
    ...(point && { telecom: [{ system: "email", use: "work", value: point.value }] }),
  };
}

function correction(raw: string) {
  let input;
  try {
    input = parseResource(raw);
    validateResource(input);
  } catch {
    throw invalid();
  }
  if (input.resourceType !== "Parameters" || Object.keys(input).length !== 2 || input.parameter?.length !== 2)
    throw invalid();
  const contact = input.parameter.find((p: any) => p.name === "contact");
  const reason = input.parameter.find((p: any) => p.name === "reason");
  const point = contact?.valueContactPoint;
  if (point?.system !== "email" || point.use !== "work" || !isWorkEmail(point.value) ||
      Object.keys(point).length !== 3 || Object.keys(contact).length !== 2 ||
      !reason?.valueString?.trim() || Object.keys(reason).length !== 2) throw invalid();
  return { value: point.value, reason: reason.valueString.trim() };
}

export async function workContacts(
  db: SQL,
  actor: string, method: "picked" | "github",
  request: Request,
  path: RegExpExecArray,
  base: string,
  requiredCheck?: RequiredCheck
) {
  const [, practitioner, key] = path;
  if (request.method !== (key ? "POST" : "GET")) throw new SearchError("Unsupported contact action", 405);
  if (new URL(request.url).search || request.headers.has("if-none-match") || request.headers.has("if-none-exist"))
    throw new SearchError("Unexpected contact request parameters");
  const headers = { "content-type": "application/fhir+json", "cache-control": "private, no-store" };
  if (!key) {
    const resource = await db.begin("isolation level repeatable read read only", async tx => {
      await requireGeneration(tx);
      if (!await isSteward(tx, actor)) throw denied();
      const roles = await employmentRoles(tx, { person: practitioner });
      const [{ now }] = await tx`select transaction_timestamp() as now`;
      return {
        resourceType: "Bundle", type: "collection", timestamp: now.toISOString(),
        ...(roles.length && { entry: roles.map(({role, point, display}) => ({
          fullUrl: base + "/PractitionerRole/" + role.id, resource: project(role, point, display),
        })) }),
      };
    });
    return new Response(serializeResource(resource), { headers });
  }

  if (!/^application\/fhir\+json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? ""))
    throw new SearchError("Expected FHIR JSON Parameters", 415);
  const ifMatch = request.headers.get("if-match");
  if (!ifMatch || !/^W\/"[1-9]\d*"$/.test(ifMatch)) throw new SearchError("Supply the reviewed contact ETag", 428);
  const requestId = request.headers.get("idempotency-key");
  if (!requestId || requestId.length > 255) throw new SearchError("Supply a stable Idempotency-Key");
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 16384) throw new SearchError("Contact request too large", 413);
  const { value, reason } = correction(raw);
  let current: Awaited<ReturnType<typeof employmentRoles>>[number] | undefined;
  const result = await executeCommand(
    db,
    { actor, scope: contactScope, key: requestId, requiredCheck },
    "correct-contact",
    JSON.stringify([key, ifMatch, raw]),
    async tx => {
      if (!await isSteward(tx, actor, true)) throw denied();
      [current] = await employmentRoles(tx, { role: key });
      if (!current) throw unavailable();
      const { role, point } = current;
      return async () => {
        if (ifMatch !== 'W/"' + role.meta.versionId + '"')
          throw new SearchError("The contact changed. Review the current record.", 412);
        if (point.value === value) throw new SearchError("The work email is unchanged", 422);
        point.value = value;
        const [{ now }] = await tx`select clock_timestamp() as now`;
        const proof = {
          resourceType: "Provenance", recorded: now.toISOString(),
          target: [{ reference: key }],
          entity: [{ role: "revision", what: { reference: key + "/_history/" + role.meta.versionId } }],
          activity: { coding: [operationCoding("UPDATE")] },
          reason: [{ text: reason }], agent: provenanceAgents(actor.slice(13), method),
        };
        return {
          resourceType: "Bundle", type: "transaction",
          entry: [
            { resource: role, request: { method: "PUT", url: key, ifMatch } },
            { resource: proof, request: { method: "POST", url: "Provenance" } },
          ],
        };
      };
    }
  );
  const { resource, response } = result.entry[0];
  // A previously committed response must still describe an eligible role
  // for this person and employer. Never expose the unprojected receipt.
  if (!current || resource.practitioner.reference !== current.role.practitioner.reference ||
      resource.organization.reference !== current.role.organization.reference) throw unavailable();
  const point = employmentDetails(resource, current.day)?.point;
  if (!point) throw unavailable();
  return new Response(serializeResource(project(resource, point, current.display)), {
    headers: { ...headers, etag: response.etag },
  });
}
