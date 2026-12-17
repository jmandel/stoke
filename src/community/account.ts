import { NS } from "../model";

export const contactPath = /^(?:(Practitioner\/[A-Za-z0-9.-]{1,64})\/\$work-contacts|(PractitionerRole\/[A-Za-z0-9.-]{1,64})\/\$correct-contact)$/;
export const reviewPath = /^Task\/(?:\$(identity-review-form|identity-reviews|request-identity-review)|([A-Za-z0-9.-]{1,64})\/\$(identity-review|identity-impact|attribution-plan|confirm-attribution|confirm-profile-link|confirm-source-repair|request-evidence|supply-evidence|close-review))$/;
export const contactScope = "identity-contacts";
export const reviewScope = "identity-cases";
export const directoryScope = "identity-directory";
export const isIdentityScope = (scope: string) => scope === directoryScope || scope === contactScope || scope === reviewScope;
export const stewardRoster = "Group/stoke-identity-stewards";
export const employmentCode = { system: NS + "/CodeSystem/community-capacity", code: "employment" };

export function validDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith("0000")) return false;
  const d = new Date(value + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function isWorkEmail(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 254) return false;
  const [local, domain, ...extra] = value.split("@");
  return !extra.length && !!local && local.length <= 64 && !local.startsWith(".") &&
    !local.endsWith(".") && !local.includes("..") &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local) &&
    !!domain && domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

// Initial private role installation requires independent person, employer
// and term evidence. Keep the supplied identity across address corrections.
export type Employment = {
  id: string; person: string; organization: string; start: string; end?: string; active?: boolean; email?: string;
};

export function employmentRole(input: Employment) {
  const { id, person, organization, start, end, email, active = true } = input;
  if (Object.keys(input).some(k => !["id","person","organization","start","end","email","active"].includes(k)) ||
      ![id, person, organization].every(v => typeof v === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(v)) ||
      !validDay(start) || (end !== undefined && (!validDay(end) || start > end)) ||
      typeof active !== "boolean" || (email !== undefined && !isWorkEmail(email)))
    throw Error("Expected a dated employment role with a valid work email if supplied");
  return {
    resourceType: "PractitionerRole", id, active,
    practitioner: { reference: "Practitioner/" + person },
    organization: { reference: "Organization/" + organization },
    period: { start, ...(end && { end }) },
    code: [{ coding: [employmentCode], text: "Employment" }],
    ...(email !== undefined && { telecom: [{ system: "email", use: "work", value: email }] }),
  };
}

export function identityStewards(practitioners: string[]) {
  if (!practitioners.every(key => /^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(key)))
    throw Error("Expected Practitioner references");
  return {
    resourceType: "Group", id: stewardRoster.slice(6),
    active: true, actual: true, type: "practitioner",
    member: practitioners.map(reference => ({ entity: { reference } })),
  };
}
