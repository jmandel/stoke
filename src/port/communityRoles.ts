// Private, offline projection. Nothing here is a credential or appointment grant.
import { createHash } from "node:crypto";
import { validateResource } from "../engine/wire";
import { NS } from "../model";
import {
  capacityNames,
  capacitySystem,
  listingLabel,
  membershipBasis,
  type Capacity,
  type ReportedMembership,
} from "../profileMembership";
import { sourceKey } from "./reconciliation";
import { attributionResolver } from "./reviewedPeople";
import type { Review } from "./communityOrganizations";

export type Listing = {
  kind: "Person" | "Organization";
  affiliate_code: string;
  affiliate_name: string;
  source_id: string;
  given_name: string | null;
  family_name: string | null;
  organization_label: string | null;
};
export type Office = {
  unit_path: string;
  contact_id: string;
  display: string;
  role: string;
  term_end: string | null;
};
type Dated = { id: string; period?: { start?: string; end?: string } };
type Holder = { personKey: string };
type Declaration = Dated & { affiliate: string; issuer: string } & (
    | ({ individual: true } & Holder)
    | {
        organizationId: string;
        organization: string;
        roles: (Dated & Holder & { kind: Exclude<Capacity, "individual"> })[];
      }
  );
export type RoleInput = {
  observed: string;
  listings: Listing[];
  offices: Office[];
  units: Review["units"];
  bindings: Parameters<typeof attributionResolver>[0];
  practitioners: Parameters<typeof attributionResolver>[1];
  declarations?: Declaration[];
};

const digest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);
const normalizedName = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const usable = (s: string | null) => !!s?.trim() && !/[@\r\n]|(?:\d[(). +\-]*){8}/.test(s);
const byKey = (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
function endMonth(term: string) {
  const m = /^(\w{3}) ([1-9]\d{3})$/.exec(term);
  if (!m || !month.includes(m[1])) return;
  return m[2] + "-" + String(month.indexOf(m[1]) + 1).padStart(2, "0");
}
function onlyFields(value: unknown, allowed: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw Error("Invalid membership declaration fields");
}
function dates(period: Dated["period"]) {
  if (period === undefined) return {};
  onlyFields(period, ["start", "end"]);
  const { start, end } = period;
  for (const day of [start, end]) {
    if (
      day !== undefined &&
      (typeof day !== "string" ||
        !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day) ||
        !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day)
    )
      throw Error("Expected a calendar date");
  }
  if (!(start || end) || (start && end && start > end)) throw Error("Invalid membership period");
  return { period: { ...(start ? { start } : {}), ...(end ? { end } : {}) } };
}
export function communityRoles(input: RoleInput) {
  if (new Date(input.observed).toISOString() !== input.observed)
    throw Error("Expected UTC snapshot timestamp");
  const resolve = attributionResolver(input.bindings, input.practitioners);
  if (new Set(input.practitioners.map((p) => p.id)).size !== input.practitioners.length)
    throw Error("Duplicate Practitioner");
  const units = new Map<string, string>();
  for (const unit of input.units) {
    if (unit.path === undefined) continue;
    if (units.has(unit.path)) throw Error("Duplicate directory unit path");
    units.set(unit.path, unit.id);
  }
  const generated = new Set(input.units.map((u) => "Organization/" + u.id));
  const rows: { key: string; resource: any }[] = [];
  const held: { key: string; reason: string }[] = [];
  const hold = (key: string, reason: string) => {
    held.push({ key, reason });
  };
  function emit(key: string, resourceType: string, body: object, reported = false) {
    const id = "dir-" + digest(key);
    const reference = resourceType + "/" + id;
    if (generated.has(reference)) throw Error("Duplicate generated reference");
    generated.add(reference);
    const tag = reported
      ? { system: capacitySystem, code: "self-reported" }
      : { system: NS + "/CodeSystem/community-source", code: "directory-reported" };
    const resource = { resourceType, id, meta: { tag: [tag] }, ...body };
    validateResource(resource);
    rows.push({ key, resource });
    return { reference };
  }

  // Validate all observations of a source before using any of them.
  const names = new Map<string, Set<string>>();
  function observe(key: string, name: string) {
    if (!names.has(key)) names.set(key, new Set());
    names.get(key)!.add(normalizedName(name));
  }
  const issuers = new Map<string, string>();
  const entries = new Map<string, Listing>();
  const disputed = new Set<string>();
  for (const e of input.listings) {
    if (
      !["Organization", "Person"].includes(e.kind) ||
      !e.affiliate_code?.trim() ||
      !usable(e.affiliate_name) ||
      (issuers.has(e.affiliate_code) && issuers.get(e.affiliate_code) !== e.affiliate_name)
    )
      throw Error("Invalid directory source");
    issuers.set(e.affiliate_code, e.affiliate_name);
    const system = e.kind === "Person" ? "hl7.org/directory/" : "hl7.org/directory-organization/";
    const key = sourceKey(system + e.affiliate_code, e.source_id);
    if (e.kind === "Person") observe(key, [e.given_name, e.family_name].filter(Boolean).join(" "));
    if (entries.has(key) && entries.get(key)!.organization_label !== e.organization_label)
      disputed.add(key);
    entries.set(key, e);
  }
  for (const o of input.offices) observe(sourceKey("hl7.org/leadership", o.contact_id), o.display);
  const people = new Map<string, { reference: string }>();
  for (const { key, names: reviewed, targetName } of input.bindings) {
    const observations = names.get(key);
    if (!observations) continue;
    if (typeof targetName !== "string" || !normalizedName(targetName))
      throw Error("Missing reviewed Practitioner name");
    const expected = new Set(reviewed.map(normalizedName));
    if (
      observations.has("") ||
      expected.size !== observations.size ||
      [...expected].some((name) => !observations.has(name))
    )
      throw Error("Source names changed since review");
    const [system, id] = JSON.parse(key);
    const target = resolve(system, id).id;
    if (typeof target !== "string" || !/^[a-zA-Z0-9.-]{1,64}$/.test(target))
      throw Error("Invalid Practitioner ID");
    people.set(key, { reference: "Practitioner/" + target });
  }

  const orgs = new Map<string, { reference: string; name: string }>();
  for (const [key, e] of entries) {
    const label = e.organization_label;
    if (disputed.has(key) || (label !== null && !usable(label))) {
      hold(key, "ambiguous-or-invalid-label");
      continue;
    }
    let item = people.get(key);
    if (e.kind === "Organization") {
      if (!label) {
        hold(key, "missing-organization");
        continue;
      }
      item = emit(JSON.stringify(["organization", key]), "Organization", { name: label });
      orgs.set(key, { ...item, name: label });
    }
    if (!item) {
      hold(key, "unbound-person");
      continue;
    }
    emit(key, "List", {
      status: "current",
      mode: "snapshot",
      date: input.observed,
      title: "Membership directory",
      source: { display: e.affiliate_name },
      entry: [
        {
          item,
          ...(label && e.kind === "Person"
            ? { extension: [{ url: listingLabel, valueString: label }] }
            : {}),
        },
      ],
    });
  }
  for (const o of input.offices) {
    const key = JSON.stringify(["office", o.unit_path, o.contact_id, o.role]);
    const unit = units.get(o.unit_path);
    const practitioner = people.get(sourceKey("hl7.org/leadership", o.contact_id));
    const end = o.term_end === null ? undefined : endMonth(o.term_end);
    if (!unit) hold(key, "unbound-unit");
    else if (!practitioner) hold(key, "unbound-officer");
    else if (!usable(o.role) || (o.term_end !== null && !end)) hold(key, "invalid-office");
    else
      emit(key, "PractitionerRole", {
        practitioner,
        organization: { reference: "Organization/" + unit },
        code: [{ text: o.role }],
        ...(end ? { period: { end } } : {}),
      });
  }

  // The source of a membership assertion is separate from a directory row.
  const declarations = new Set<string>();
  function claimKey(id: string) {
    if (typeof id !== "string" || !id.trim() || declarations.has(id))
      throw Error("Invalid or duplicate declaration ID");
    declarations.add(id);
    return JSON.stringify(["declaration", id]);
  }
  // Reuse the verified holder and basis in the private profile snapshot. Never
  // forward source IDs or another representative's facts into the person's card.
  const memberships = new Map<string, ReportedMembership[]>();
  function record(id: string, claim: ReportedMembership) {
    if (!memberships.has(id)) memberships.set(id, []);
    memberships.get(id)!.push(claim);
  }
  function capacity(
    c: Dated & Holder,
    kind: Capacity,
    organization: object,
    basis?: { reference: string },
  ) {
    const practitioner = people.get(c.personKey);
    if (
      !practitioner ||
      typeof kind !== "string" ||
      !Object.hasOwn(capacityNames, kind) ||
      (kind === "individual") !== !basis
    )
      throw Error("Missing reviewed holder or invalid capacity");
    emit(
      claimKey(c.id),
      "PractitionerRole",
      {
        practitioner,
        organization,
        ...dates(c.period),
        code: [{ coding: [{ system: capacitySystem, code: kind }], text: capacityNames[kind] }],
        ...(basis ? { extension: [{ url: membershipBasis, valueReference: basis }] } : {}),
      },
      true,
    );
    return practitioner.reference.slice("Practitioner/".length);
  }
  const { declarations: claims = [] } = input;
  if (!Array.isArray(claims)) throw Error("Expected a membership declaration array");
  for (const c of claims) {
    const fields = ["id", "affiliate", "issuer", "period"];
    onlyFields(
      c,
      c && typeof c === "object" && "individual" in c && c.individual === true
        ? [...fields, "individual", "personKey"]
        : [...fields, "organization", "organizationId", "roles"],
    );
    if (!issuers.has(c.affiliate) || issuers.get(c.affiliate) !== c.issuer)
      throw Error("Missing or changed issuer");
    const issuer = { display: c.issuer };
    if ("individual" in c) {
      const id = capacity(c, "individual", issuer);
      record(id, { issuer: c.issuer, individual: true, period: c.period });
      continue;
    }
    const org = orgs.get(sourceKey("hl7.org/directory-organization/" + c.affiliate, c.organizationId));
    if (!org || org.name !== c.organization || !Array.isArray(c.roles))
      throw Error("Missing or changed organization");
    const member = { reference: org.reference };
    const basis = emit(
      claimKey(c.id),
      "OrganizationAffiliation",
      {
        organization: issuer,
        participatingOrganization: member,
        code: [{ text: "Member organization" }],
        ...dates(c.period),
      },
      true,
    );
    const holders = new Map<string, Extract<ReportedMembership, { roles: unknown }>>();
    for (const r of c.roles) {
      onlyFields(r, ["id", "kind", "personKey", "period"]);
      if (
        (c.period?.end && r.period?.start && r.period.start > c.period.end) ||
        (c.period?.start && r.period?.end && r.period.end < c.period.start)
      )
        throw Error("Non-overlapping capacity");
      const id = capacity(r, r.kind, member, basis);
      let claim = holders.get(id);
      if (!claim) {
        claim = { issuer: c.issuer, organization: c.organization, period: c.period, roles: [] };
        holders.set(id, claim);
        record(id, claim);
      }
      claim.roles.push({ kind: r.kind, period: r.period });
    }
  }
  return { rows: rows.sort(byKey), held: held.sort(byKey), memberships };
}
