// The trusted host authenticates the actor, checks scoped tracker read access
// and permits only a new, unassigned issue in the tracker's triage state.
import type { TransactionSQL } from "bun";
import { isDeepStrictEqual as same } from "node:util";
import { NS } from "../model";
import { authorityScope, person } from "../engine/access/policy";
import { SearchError } from "../engine/query";
import { isSubsetted, parseResource, validateResource } from "../engine/wire";

const system = NS + "/CodeSystem/engine-policy";
const prefix = NS + "/StructureDefinition/intake-";
const active = prefix + "active";
const eligible = prefix + "eligible";
const signedIn = prefix + "signed-in";
const policyCode = () => ({ coding: [{ system, code: "create-issue" }] });
const flag = (url: string, valueBoolean = true) => ({ url, valueBoolean });
const filer = (reference: string) => ({ url: eligible, valueReference: { reference } });

// Provision separately in authority scope. There is no default audience.
export function intakePolicy(tracker: string, filers: readonly string[] | "signed-in", id = "intake", enabled = true) {
  return {
    resourceType: "Basic",
    id,
    code: policyCode(),
    subject: { reference: tracker },
    extension: [flag(active, enabled), ...(filers === "signed-in" ? [flag(signedIn)] : filers.map(filer))],
  };
}

function allow(condition: unknown): asserts condition {
  if (!condition) throw new SearchError("Intake unavailable", 403);
}

function head(row: { key: string; current_version: number; body: string }) {
  try {
    const r = parseResource(row.body);
    validateResource(r);
    allow(r.resourceType + "/" + r.id === row.key && r.meta?.versionId === String(row.current_version));
    return r;
  } catch {
    allow(false);
  }
}

function understood(r: any) {
  return !r.modifierExtension && !r.implicitRules && !r._implicitRules && !isSubsetted(r);
}

export async function authorizeIntake(
  tx: TransactionSQL,
  actor: string,
  tracker: string,
  write: boolean
): Promise<void> {
  allow(
    typeof actor === "string" && person.test(actor) &&
    typeof tracker === "string" && /^Basic\/[A-Za-z0-9.-]{1,64}$/.test(tracker) &&
    typeof write === "boolean"
  );
  // Authority changes, including competing inserts, advance this guard.
  // Let serialization failures reach the host's retry loop unchanged.
  if (write) {
    const [guard] = await tx`select generation from decision_guard for share`;
    allow(guard);
  }
  const [row] = await tx.unsafe(
    `select r.key,r.current_version,v.body,current_setting('transaction_isolation') as isolation
     from resource r join revision v on v.key=r.key and v.version=r.current_version
     where r.key=$1 and r.scope='public' and not r.deleted ${write ? "for share of r" : ""}`,
    [actor]
  );
  allow(row && (row.isolation === "serializable" || (!write && row.isolation === "repeatable read")));
  const practitioner = head(row);
  allow(understood(practitioner) && practitioner.active === true && !practitioner._active);

  // Only protected, current Basic heads can speak for this tracker. Include
  // version-pinned subjects as competitors, but never accept them as grants.
  const rows = await tx`select r.key,r.current_version,v.body
    from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.kind='Basic' and r.scope=${authorityScope} and not r.deleted
      and exists(select from term t where t.key=r.key and t.scope=${authorityScope}
        and t.code='subject' and split_part(t.value,'/_history/',1)=${tracker})`;
  const policy = protectedIntake(rows.map(head), tracker);
  allow(policy.signedIn || policy.eligible.includes(actor));
}

// Use the same candidate, subject and audience checks for the trusted installer.
// Only the installer can inspect a disabled policy to replace or revoke it.
export function protectedIntake(basics: any[], tracker: string, provisioning = false) {
  const candidates = intakeCandidates(basics);
  allow(candidates.length === 1);
  const b = candidates[0];
  allow(understood(b) && same(b.subject, { reference: tracker }) && same(b.code, policyCode()));
  const parts = (url: string): any[] => b.extension?.filter((x: any) => x.url === url) ?? [];
  const enabled = parts(active)[0]?.valueBoolean;
  allow((enabled === true || (provisioning && enabled === false)) && same(parts(active), [flag(active, enabled)]));
  const readers = parts(signedIn);
  if (readers.length) {
    allow(same(readers, [flag(signedIn)]) && b.extension.length === 2);
    return { enabled, activeUrl: active, signedIn: true, eligible: [] as string[] };
  }
  const filers: string[] = parts(eligible).map((x) => {
    const ref = x.valueReference?.reference;
    allow(typeof ref === "string" && person.test(ref) && same(x, filer(ref)));
    return ref;
  });
  allow(filers.length && b.extension.length === filers.length + 1 && new Set(filers).size === filers.length);
  return { enabled, activeUrl: active, signedIn: false, eligible: filers };
}

export function intakeCandidates(basics: any[]) {
  return basics.filter((b: any) =>
    b.code?.coding?.some((c: any) => c.system === system && c.code === "create-issue") ||
    b.extension?.some((x: any) => [active, eligible, signedIn].includes(x.url))
  );
}
