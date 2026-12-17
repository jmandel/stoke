import { test, expect } from "bun:test";
import { communityRoles, type RoleInput } from "./communityRoles";
import { owned } from "../ballot/authority";
import { sourceKey } from "./reconciliation";
import { makeProfile } from "../../scripts/leader-profiles";
import { profileMemberships } from "../profileMembership";

const personKey = sourceKey("hl7.org/directory/int", "private-id");
const officerKey = sourceKey("hl7.org/leadership", "private-id");
function sample(): RoleInput {
  const base = { affiliate_code: "int", affiliate_name: "Issuer", organization_label: "Example Org" };
  const identity = { target: "p", targetName: "A B", names: ["A B"], handles: [] };
  return {
    observed: "2026-12-15T12:40:00.000Z",
    practitioners: [
      { id: "p", name: [{ text: "A B" }] },
      { id: "q", name: [{ text: "C D" }] },
    ],
    bindings: [
      { key: personKey, ...identity },
      { key: officerKey, ...identity },
    ],
    listings: [
      { ...base, kind: "Person", source_id: "private-id", given_name: "A", family_name: "B" },
      { ...base, kind: "Organization", source_id: "org", given_name: null, family_name: null },
    ],
    offices: [
      { unit_path: "/u", contact_id: "private-id", display: "A B", role: "Co-Chair", term_end: "May 2027" },
    ],
    units: [{ id: "unit", kind: "committee", name: "Committee", path: "/u", routes: [] }],
  };
}
function memberships(): NonNullable<RoleInput["declarations"]> {
  const issuer = { issuer: "Issuer", affiliate: "int" };
  return [
    { ...issuer, id: "individual-A", individual: true, personKey, period: { end: "2024-01-01" } },
    {
      ...issuer,
      id: "membership",
      organization: "Example Org",
      organizationId: "org",
      period: { start: "2026-01-01", end: "2027-12-31" },
      roles: [
        { id: "representative-A", kind: "representative", personKey, period: { start: "2025-03-01" } },
        { id: "voting-A", kind: "voting-representative", personKey, period: { start: "2027-03-01" } },
        { id: "key-A", kind: "key-contact", personKey, period: { end: "2026-12-01" } },
      ],
    },
  ];
}
test("a listing supplies no membership, office or privileges, even with matching external IDs", () => {
  const input = sample();
  input.bindings.pop();
  const { rows, held } = communityRoles(input);
  expect(held.map((h) => h.reason)).toEqual(["unbound-officer"]);
  expect(rows.map((r) => r.resource.resourceType).sort()).toEqual(["List", "List", "Organization"]);
  expect(rows.find((r) => r.resource.resourceType === "List")?.resource.date).toBe(input.observed);
});
test("terms preserve month precision and dates stay unknown when absent", () => {
  const input = sample();
  const role = () =>
    communityRoles(input).rows.find((r) => r.resource.resourceType === "PractitionerRole")?.resource;
  expect(role().organization.reference).toBe("Organization/unit");
  expect(role().period).toEqual({ end: "2027-05" });
  input.offices[0].term_end = null;
  expect(role().period).toBeUndefined();
  input.offices[0].term_end = "unknown";
  expect(communityRoles(input).held[0].reason).toBe("invalid-office");
  input.units = [];
  expect(communityRoles(input).held[0].reason).toBe("unbound-unit");
});
test("replay tolerates reordered observations and identical duplicates, isolates disputed labels", () => {
  const input = sample();
  const initial = communityRoles(input);
  input.listings.push({ ...input.listings[0] });
  input.listings.reverse();
  expect(communityRoles(input)).toEqual(initial);
  input.listings[0].organization_label = "other";
  expect(communityRoles(input).held).toEqual([{ key: personKey, reason: "ambiguous-or-invalid-label" }]);
});
test("rebinding a source updates the Practitioner reference without creating new role IDs", () => {
  const input = sample();
  input.declarations = memberships();
  const initial = communityRoles(input);
  for (const b of input.bindings) Object.assign(b, { target: "q", targetName: "C D" });
  const updated = communityRoles(input);
  expect(updated.rows.map((r) => r.resource.id)).toEqual(initial.rows.map((r) => r.resource.id));
  expect(JSON.stringify(updated.rows)).not.toContain("Practitioner/p");
  expect(JSON.stringify(updated.rows)).toContain("Practitioner/q");
  input.offices[0].display = "different";
  expect(() => communityRoles(input)).toThrow("changed");
  input.offices[0].display = "A B";
  input.bindings[0].targetName = "changed";
  expect(() => communityRoles(input)).toThrow("Practitioner");
});
test("profile renders independent declared capacities without contact fields or authority", () => {
  const input = sample();
  input.declarations = memberships();
  Object.assign(input.listings[0], { email: "sensitive@example.invalid", phone: "9055551234" });
  const rows = communityRoles(input).rows.map((r) => r.resource);
  expect(JSON.stringify(rows)).not.toMatch(
    /@|9055551234|private-id|community-office|appointment-verified|ballot-appointment|"active"/,
  );
  expect(owned(rows, "p")).toEqual([]);
  expect(rows.filter((r) => r.resourceType === "OrganizationAffiliation")).toHaveLength(1);
  const profiles = profileMemberships(
    rows.map((resource) => ({ fullUrl: resource.resourceType + "/" + resource.id, resource })),
    "Practitioner/p",
    "2026-12-15",
  );
  expect(profiles).toHaveLength(4);
  expect(profiles).toContainEqual({
    title: "Member",
    issuer: "Issuer",
    via: "Example Org",
    start: "2026-01-01",
    end: "2027-12-31",
    state: "reported",
  });
  expect(profiles.find((p) => p.title === "Key contact")?.state).toBe("past");
  expect(profiles.find((p) => p.title === "Voting representative")?.state).toBe("upcoming");
  expect(profiles.find((p) => p.title === "Individual member")?.state).toBe("past");
});
test("private cards reflect the same reviewed holders, periods and removed capacities as native FHIR", () => {
  const input = sample();
  const other = sourceKey("hl7.org/directory/int", "another-id");
  input.listings.push(
    { ...input.listings[0], source_id: "another-id", given_name: "C", family_name: "D" },
    { ...input.listings[1], source_id: "other-org", organization_label: "Second Org" },
  );
  input.bindings.push({ key: other, target: "q", targetName: "C D", names: ["C D"], handles: [] });
  const [individual, org] = memberships();
  if (!("roles" in org)) throw Error("Expected organization fixture");
  org.roles.push({ id: "representative-B", kind: "key-contact", personKey: other });
  input.declarations = [
    individual,
    org,
    {
      ...org, id: "second", organization: "Second Org", organizationId: "other-org",
      roles: [{ id: "second-vote", kind: "voting-representative", personKey }],
    },
  ];
  const day = "2026-12-15";
  function compare(id: string) {
    const { rows, memberships } = communityRoles(input);
    const native = profileMemberships(
      rows.map(({ resource }) => ({ fullUrl: resource.resourceType + "/" + resource.id, resource })),
      "Practitioner/" + id,
      day,
    );
    const claims = memberships.get(id);
    expect(JSON.stringify(claims)).not.toMatch(/private-id|another-id|personKey|organizationId|representative-B/);
    const bundle = makeProfile(
      { id, name: "Person", memberships: claims }, [], undefined, [], [{ issuer: "Issuer" }],
    );
    const profile = profileMemberships(bundle.entry, (bundle.entry[0] as any).fullUrl, day);
    expect(profile).toHaveLength(native.length);
    for (const claim of native) expect(profile).toContainEqual(claim);
    return profile;
  }
  expect(compare("p")).toHaveLength(5);
  const peer = compare("q");
  expect(peer).toHaveLength(1);
  expect(peer[0]).toMatchObject({ via: "Example Org", title: "Key contact", state: "reported" });
  // Correct one capacity, withdraw another and end only the second basis.
  org.roles[0].kind = "voting-representative";
  org.roles.splice(1, 1);
  input.declarations[2].period = { end: "2026-11-01" };
  const updated = compare("p");
  expect(updated).toHaveLength(4);
  expect(updated.find((m) => m.via === "Second Org")?.state).toBe("past");
  expect(updated.filter((m) => m.state === "reported").map((m) => m.title)).toEqual(["Voting representative"]);
  expect(compare("q")).toEqual(peer);
  input.declarations = [];
  expect(communityRoles(input).memberships.size).toBe(0);
  expect(communityRoles(input).rows.filter((r) => r.resource.resourceType === "PractitionerRole")).toHaveLength(1);
});
test("bad dates, unsupported capacity, duplicate ID, missing identity and stale declarations fail closed", () => {
  for (const invalid of [
    { period: { end: "2026-02-29" } },
    { period: { start: "2028-01-01" } },
    { kind: "voter" },
    { id: "individual-A" },
    { personKey: "none" },
  ]) {
    const input = sample();
    input.declarations = memberships();
    const c = input.declarations[1];
    if ("roles" in c) Object.assign(c.roles[0], invalid);
    expect(() => communityRoles(input)).toThrow();
  }
  const input = sample();
  input.declarations = memberships();
  input.listings[1].organization_label = "renamed";
  expect(() => communityRoles(input)).toThrow("organization");
  input.declarations = undefined;
  input.listings[1].organization_label = "mail@example.invalid";
  expect(communityRoles(input).held[0].reason).toBe("ambiguous-or-invalid-label");
});

test("declarations and nested fields use a closed JSON schema", () => {
  const [person, member] = memberships();
  if (!("roles" in member)) throw Error("Expected organization fixture");
  const role = member.roles[0];
  for (const declarations of [
    null,
    "",
    {},
    [null],
    [{ ...person, status: "withdrawn" }],
    [{ ...person, period: undefined, peroid: { end: "2026-01-01" } }],
    [{ ...person, period: { end: "2026-01-01", strat: "2025-01-01" } }],
    [{ ...member, personKey }],
    [{ ...member, status: "withdrawn" }],
    [{ ...member, roles: "" }],
    [{ ...member, roles: [null] }],
    [{ ...member, roles: [{ ...role, status: "withdrawn" }] }],
    [{ ...member, roles: [{ ...role, peroid: role.period }] }],
    [{ ...member, roles: [{ ...role, period: { start: "2025-01-01", ends: "2026-01-01" } }] }],
  ]) {
    const input = sample();
    input.declarations = JSON.parse(JSON.stringify(declarations));
    expect(() => communityRoles(input)).toThrow();
  }
});
test("reviewed source names match the complete normalized set", () => {
  const input = sample();
  input.bindings[0].names = ["Ａ   B", " a b "];
  expect(communityRoles(input).held).toEqual([]);
  input.bindings[0].names.push("Alternate Name");
  expect(() => communityRoles(input)).toThrow("changed");
  input.listings.push({ ...input.listings[0], given_name: "Alternate", family_name: "Name" });
  expect(communityRoles(input).held).toEqual([]);
  input.listings[0].given_name = "New";
  expect(() => communityRoles(input)).toThrow("changed");
});
test("blank reviewed name cannot match a missing Practitioner name", () => {
  const input = sample();
  delete input.practitioners[0].name;
  for (const name of ["", "   "]) {
    input.bindings.forEach((binding) => (binding.targetName = name));
    expect(() => communityRoles(input)).toThrow("Practitioner");
  }
});
test("a repeated unit path cannot redirect offices", () => {
  const input = sample();
  input.units.push({ ...input.units[0], id: "other" });
  expect(() => communityRoles(input)).toThrow("Duplicate directory unit path");
});
