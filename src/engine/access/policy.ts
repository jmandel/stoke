import { isIdentityScope } from "../../community/account";
import { NS } from "../../model";
import { rosterSpace, termsOf } from "../../wiki/membership";

export const authorityScope = "authority";
export const subscriptionScope = "system:subscription";
export const membershipGroup = "Group/verified-hl7-members";
const policySystem = NS + "/CodeSystem/engine-policy";
export const adminRoster = "Group/stoke-space-admins";
export const policyExtension = (name: string) => NS + "/StructureDefinition/read-policy-" + name;
const url = policyExtension;
export const person = /^Practitioner\/[A-Za-z0-9.-]{1,64}$/;

// One private scope per person ("user:<id>"), granted only to that person's own
// undelegated session. No read policy, delegation or admin role can claim it.
export const userScopePrefix = "user:";
export function userScope(practitioner: string): string {
  const id = practitioner.startsWith("Practitioner/") ? practitioner.slice("Practitioner/".length) : practitioner;
  if (!/^[A-Za-z0-9.-]{1,64}$/.test(id)) throw new Error("Invalid practitioner for a user scope");
  return userScopePrefix + id;
}
export const isUserScope = (scope: string) => typeof scope === "string" && scope.startsWith(userScopePrefix);
const group = /^Group\/[A-Za-z0-9.-]{1,64}$/;
const unit = /^[A-Za-z0-9.-]{1,64}$/;

type Reader =
  | { kind: "person" | "group"; reference: string }
  | { kind: "member" | "signed-in" }
  | { kind: "cochair"; unit?: string };
type Policy = {
  id: string;
  scope: string;
  root: string;
  managers: string[];
  readers: Reader[];
};

export function policyResource(policy: Policy) {
  const ref = (name: string, reference: string) => ({
    url: url(name),
    valueReference: { reference },
  });
  return {
    resourceType: "Basic",
    id: policy.id,
    code: { coding: [{ system: policySystem, code: "read" }] },
    subject: { reference: policy.root },
    extension: [
      { url: url("scope"), valueString: policy.scope },
      ...policy.managers.map((m) => ref("manager", m)),
      ...policy.readers.map((r) => {
        if ("reference" in r) return ref(r.kind, r.reference);
        if (r.kind === "cochair")
          return { url: url(r.kind), valueString: r.unit ?? "*" };
        return { url: url(r.kind), valueBoolean: true };
      }),
    ],
  };
}

// Authority data stays private. The caller receives only allowed scope keys
// and a digest of the evidence revisions that justified them.
export type Fact = { key: string; version: number; body: any };
export function policyOf(fact: Fact) {
  const b = fact.body;
  if (
    b.resourceType !== "Basic" ||
    b.code?.coding?.length !== 1 ||
    b.code.coding[0].system !== policySystem ||
    b.code.coding[0].code !== "read"
  )
    return;
  const root = b.subject?.reference;
  const ext = b.extension ?? [];
  const scopes = ext.filter((e: any) => e.url === url("scope"));
  const scope = scopes[0]?.valueString;
  if (
    scopes.length !== 1 ||
    !scope ||
    scope === "public" ||
    scope === authorityScope ||
    scope === subscriptionScope ||
    isIdentityScope(scope) ||
    isUserScope(scope) ||
    !/^(Group|Basic)\/[A-Za-z0-9.-]{1,64}$/.test(root)
  )
    return;
  return { fact, scope, root };
}

function activePeriod(period: any, now: string) {
  // Stoke uses inclusive UTC roster days. Other group memberships may
  // specify full instants. Ambiguous partial dates never widen a grant.
  function effective(s: string, start: boolean) {
    if (/^\d{4}-\d\d-\d\d$/.test(s))
      return start ? s <= now.slice(0, 10) : s >= now.slice(0, 10);
    if (!s.includes("T")) return false;
    return start
      ? Date.parse(s) <= Date.parse(now)
      : Date.parse(s) >= Date.parse(now);
  }
  return (
    !period ||
    ((!period._start || period.start) &&
      (!period._end || period.end) &&
      (!period.start || effective(period.start, true)) &&
      (!period.end || effective(period.end, false)))
  );
}

export function directMember(g: any, who: string, now: string): boolean {
  if (
    g?.active !== true ||
    g.actual !== true ||
    g.type !== "practitioner" ||
    g.modifierExtension ||
    !Array.isArray(g.member)
  )
    return false;
  return g.member.some(
    (m: any) =>
      m?.entity?.reference === who &&
      !m.inactive &&
      !m._inactive &&
      !m.modifierExtension &&
      activePeriod(m.period, now)
  );
}

export function evidence(
  fact: Fact,
  groups: Map<string, Fact>,
  who: string,
  now: string
) {
  const ext = fact.body.extension;
  const managers = ext.filter((e: any) => e.url === url("manager"));
  if (
    fact.body.modifierExtension ||
    !managers.length ||
    !managers.every((m: any) => person.test(m.valueReference?.reference))
  )
    return;

  function member(key: string) {
    const record = groups.get(key);
    if (directMember(record?.body, who, now)) return record;
  }
  function cochair(scope: string) {
    if (scope !== "*" && !unit.test(scope)) return;
    const day = now.slice(0, 10);
    for (const record of groups.values()) {
      const g = record.body;
      const space = rosterSpace(g);
      if (
        !space ||
        !unit.test(space) ||
        (scope !== "*" && space !== scope) ||
        g.active === false ||
        g._active ||
        g.modifierExtension ||
        g.member?.some(
          (m: any) => m.modifierExtension || m._inactive || m.period?._end
        )
      )
        continue;
      try {
        if (
          termsOf(g).some(
            (t) =>
              "Practitioner/" + t.person === who &&
              t.role === "cochair" &&
              t.start <= day &&
              (!t.end || day <= t.end)
          )
        )
          return record;
      } catch {
        // A malformed roster cannot certify this grant.
      }
    }
  }

  const proof = new Set<Fact>();
  for (const e of ext) {
    const reference = e.valueReference?.reference;
    if (
      (e.url === url("manager") || e.url === url("person")) &&
      reference === who
    )
      proof.add(fact);
    if (e.url === url("signed-in") && e.valueBoolean === true) proof.add(fact);
    let source: Fact | undefined;
    if (e.url === url("group") && group.test(reference))
      source = member(reference);
    if (e.url === url("member") && e.valueBoolean === true)
      source = member(membershipGroup);
    if (e.url === url("cochair") && e.valueString)
      source = cochair(e.valueString);
    if (source) proof.add(source);
  }
  if (!proof.size) return;
  proof.add(fact);
  return Array.from(proof, (r) => [r.key, r.version]);
}
