// Descriptive membership terms are separate from ballot and authority appointments.
import { capacityNames, capacitySystem, membershipBasis, type Capacity } from "../profileMembership";
import { validDay } from "./account";

export const membershipRoster = "Group/stoke-membership-stewards";
export const membershipPath = /^(OrganizationAffiliation\/[A-Za-z0-9.-]{1,64})\/\$representative$/;

type Kind = Exclude<Capacity, "individual">;
type Term = { start?: string; end?: string };
const roles: Kind[] = ["representative", "key-contact", "voting-representative"];
const only = (o: any, keys: string[]) => o && Object.keys(o).every(k => keys.includes(k));
const ref = (r: any) => only(r, ["reference"]) && typeof r.reference === "string" ? r.reference : "";
const tag = { system: capacitySystem, code: "self-reported" };
function validTerm(p: any) {
  return only(p, ["start", "end"]) && (p.start || p.end) &&
    (p.start === undefined || validDay(p.start)) && (p.end === undefined || validDay(p.end)) &&
    (!p.start || !p.end || p.start <= p.end);
}

export function representativeInput(input: any) {
  if (input?.resourceType !== "Parameters" || !only(input, ["resourceType", "parameter"])) return;
  const fields = new Map<string, any>();
  for (const p of input.parameter ?? []) {
    if (fields.has(p.name) || Object.keys(p).length !== 2) return;
    fields.set(p.name, p);
  }
  const reason = fields.get("reason")?.valueString?.trim();
  const action = fields.get("action")?.valueCode;
  const person = ref(fields.get("practitioner")?.valueReference);
  if (!reason || reason.length > 512 || !/^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(person)) return;
  const prior = /^(PractitionerRole\/[A-Za-z0-9.-]{1,64})\/_history\/([1-9]\d*)$/.exec(ref(fields.get("role")?.valueReference));
  if (action === "record" ? fields.has("role") : !prior) return;
  const previous = prior ? { key: prior[1], version: prior[2] } : undefined;
  if (action === "end") {
    const end = fields.get("end")?.valueDate;
    if (fields.size !== 5 || !validDay(end)) return;
    return { person, reason, previous, end };
  }
  const kind: Kind = fields.get("capacity")?.valueCode;
  const period: Term = fields.get("period")?.valuePeriod;
  if ((action !== "record" && action !== "correct") || !roles.includes(kind) ||
      !period?.start || !validTerm(period) || fields.size !== (previous ? 6 : 5)) return;
  return { person, reason, previous, kind, period };
}

// Restrict edits to supported self-reports. Never rewrite an authority role,
// an employment contact, a verified designation or a record with extra semantics.
function reported(r: any) {
  const [t] = r?.meta?.tag ?? [];
  return r && (r.active === undefined || r.active === true) &&
    only(r.meta, ["versionId", "lastUpdated", "tag"]) && r.meta.tag?.length === 1 &&
    t?.system === tag.system && t.code === tag.code && only(t, ["system", "code"]) &&
    (r.period === undefined || validTerm(r.period));
}
const header = ["resourceType", "id", "meta", "active", "period", "organization", "code"];
const localOrg = (r: any) => only(r, ["reference", "display"]) &&
  /^Organization\/[A-Za-z0-9.-]{1,64}$/.test(r.reference);

export function reportedBasis(basis: any) {
  return basis?.resourceType === "OrganizationAffiliation" && reported(basis) &&
    only(basis, [...header, "participatingOrganization"]) && localOrg(basis.participatingOrganization) &&
    basis.code?.length === 1 && only(basis.code[0], ["text"]) && basis.code[0].text === "Member organization" &&
    (localOrg(basis.organization) || (only(basis.organization, ["display"]) && !!basis.organization.display?.trim()));
}

export function reportedRole(role: any, person: string, org: string, basis: string): Kind | undefined {
  const code = role?.code?.[0], coding = code?.coding?.[0], ext = role?.extension?.[0];
  if (role?.resourceType !== "PractitionerRole" || !reported(role) ||
      !only(role, [...header, "practitioner", "extension"]) || ref(role.practitioner) !== person ||
      !localOrg(role.organization) || role.organization.reference !== org ||
      role.extension?.length !== 1 || !only(ext, ["url", "valueReference"]) ||
      ext.url !== membershipBasis || ref(ext.valueReference) !== basis ||
      role.code?.length !== 1 || !only(code, ["coding", "text"]) || code.coding?.length !== 1 ||
      !only(coding, ["system", "code"]) || coding.system !== capacitySystem || !roles.includes(coding.code)) return;
  return coding.code;
}

export function reportedTerm(person: string, org: string, basis: string, kind: Kind, period: Term) {
  return {
    resourceType: "PractitionerRole",
    meta: { tag: [tag] },
    practitioner: { reference: person },
    organization: { reference: org },
    code: [{ coding: [{ system: capacitySystem, code: kind }], text: capacityNames[kind] }],
    extension: [{ url: membershipBasis, valueReference: { reference: basis } }],
    period,
  };
}
