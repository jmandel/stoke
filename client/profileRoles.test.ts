import { capacitySystem, listingLabel, membershipBasis } from "../src/profileMembership";
import { expect, test } from "bun:test";
import { NS } from "../src/model";
import { ApiError } from "./api";
import { loadDirectoryListings, loadRecordedRoles, loadRepresentation, profileFacts, profileOffices, recordedRoles } from "./profileRoles";
import { personDetails } from "./profileDetails";
import { makeProfile } from "../scripts/leader-profiles";

const system = NS + "/CodeSystem/community-source";
const role = {
  resourceType: "PractitionerRole",
  id: "listed",
  meta: { tag: [{ system, code: "directory-reported" }] },
  practitioner: { reference: "Practitioner/drew" },
  organization: { reference: "Organization/pc", display: "Private display name" },
  code: [{ text: "Co-chair" }],
  period: { end: "2028-02" },
};
const unit = { resourceType: "Organization", id: "pc", name: "Patient Care" };
const day = "2028-02-29";

test("a directory term uses the matching authorized Organization and preserves month precision", () => {
  expect(recordedRoles([role, unit], "drew", day)).toEqual([
    { id: "listed", unitId: "pc", unit: "Patient Care", title: "Co-chair", dates: "Through Feb 2028", endMonth: "2028-02", state: "" },
  ]);
  expect(recordedRoles([role, unit], "drew", "2028-03-01")[0]?.state).toBe("Former");
  const next = { ...role, id: "next", period: { start: "2028-03-01", end: "2029" } };
  expect(recordedRoles([next, unit, role], "drew", day).map(r => [r.id, r.state, r.dates])).toEqual([
    ["listed", "", "Through Feb 2028"],
    ["next", "Upcoming", "Mar 1, 2028 – 2029"],
  ]);
  expect(recordedRoles([{ ...next, period: undefined }, unit], "drew", day)[0].dates).toBe("Dates not provided");
});

const person = { id: "drew", name: "Drew Example" };
const roster = personDetails(makeProfile(person, [{
  display: person.name, path: "/Special/committees/pc/index.cfm",
  unit: unit.name, role: role.code[0].text, term: "Feb 2028",
}]), person.id)!.roles[0];

test("one confirmed office keeps the directory ID, full dates, status and HL7 roster source", () => {
  const record = { ...role, period: { start: "2026-01-23", end: "2028-02" } };
  const directory = recordedRoles([unit, record], person.id, "2028-03-01");
  const board = { ...roster, unit: "Board of Directors", title: "Director", source: "https://www.hl7.org/about/hl7board.cfm" };
  const another = { ...roster, title: "Facilitator" };
  expect(profileOffices(directory, [board, roster, another])).toEqual([
    { ...directory[0], dates: "Jan 23, 2026 – Feb 2028", state: "Former", source: roster.source },
    board, another,
  ]);
  expect(profileOffices([], [roster])).toEqual([roster]);
  expect(profileOffices(directory, [])).toEqual([{ ...directory[0], source: undefined }]);
});

test("ambiguous terms and same labels without matching roster evidence stay separate", () => {
  const directory = recordedRoles([unit, role], person.id, day);
  for (const change of [
    { source: undefined }, { source: "https://www.hl7.org/about/hl7board.cfm" },
    { unit: "Patient Care Team" }, { title: "Interim Co-chair" }, { endMonth: "2029-02" },
  ]) expect(profileOffices(directory, [{ ...roster, ...change }])).toHaveLength(2);
  for (const end of ["2028-02-29", "2028", undefined]) {
    const other = recordedRoles([unit, { ...role, period: { end } }], person.id, day);
    expect(profileOffices(other, [{ ...roster, endMonth: undefined, dates: "Dates not provided" }])).toHaveLength(2);
    expect(profileOffices(other, [roster])).toHaveLength(2);
  }
  const repeated = { ...directory[0], id: "second" };
  expect(profileOffices([...directory, repeated], [roster])).toHaveLength(3);
  expect(profileOffices([...directory, { ...repeated, title: "Other", unitId: "other" }], [roster])).toHaveLength(3);
  expect(profileOffices(directory, [roster, roster])).toHaveLength(3);
  const another = { ...roster, title: "Chair", source: "https://www.hl7.org/Special/committees/alt/leadership.cfm" };
  expect(profileOffices(directory, [roster, another])).toHaveLength(3);
});

test("a missing, restricted or mismatched unit never falls back to a label or an ID", async () => {
  for (const other of [
    undefined, { ...unit, id: "other" }, { ...unit, active: false },
    { ...unit, resourceType: "Group" }, { ...unit, name: "" },
  ]) expect(recordedRoles([role, other], "drew", day)).toEqual([]);
  const signal = new AbortController().signal;
  let calls = 0;
  expect(await loadRecordedRoles("drew", signal, async () => {
    calls++;
    return [role];
  })).toEqual({ offices: [], memberships: [] });
  expect(calls).toBe(1);
  for (const status of [401, 403, 404])
    expect(await loadRecordedRoles("drew", signal, async () => { throw new ApiError(status, {}); })).toEqual({ offices: [], memberships: [] });
  await expect(loadRecordedRoles("drew", signal, async () => { throw new ApiError(503, {}); })).rejects.toBeInstanceOf(ApiError);
});

test("other people, malformed terms, authority roles and membership claims cannot supply an office", () => {
  for (const change of [
    { practitioner: { reference: "Practitioner/other" } },
    { organization: { reference: "https://other.example/Organization/pc" } },
    { organization: { display: unit.name } },
    { code: [{ text: "Chair", coding: [{ code: "cochair" }] }] },
    { meta: { tag: [{ system, code: "self-reported" }] } },
    { meta: undefined }, { active: "false" }, { modifierExtension: [{}] },
    { period: { start: "2028-03-01", end: "2028-02" } },
    { period: { end: "2027-02-29" } }, { period: { end: "2028-13" } },
  ]) expect(recordedRoles([{ ...role, ...change }, unit], "drew", day)).toEqual([]);
});

test("scoped search asks for reported offices and visible organization names without contact fields", async () => {
  const signal = new AbortController().signal;
  const roles = await loadRecordedRoles("drew", signal, async (path, requestSignal) => {
    expect(requestSignal).toBe(signal);
    const url = new URL(path, "https://example.org/fhir/");
    expect(url.pathname).toBe("/fhir/PractitionerRole");
    expect(url.searchParams.get("practitioner")).toBe("Practitioner/drew");
    expect(url.searchParams.get("_tag")).toBe(system + "|directory-reported," + capacitySystem + "|self-reported");
    expect(url.searchParams.get("_include")).toBe("PractitionerRole:organization");
    expect(url.searchParams.get("_elements")).toContain("Organization.name");
    expect(url.searchParams.get("_elements")).not.toMatch(/telecom|contact|address/);
    return [role, unit];
  });
  expect(roles.offices[0]?.unit).toBe(unit.name);
  expect(await loadRecordedRoles("drew&active=true", signal, async () => {
    throw Error("Invalid profile ID reached the network");
  })).toEqual({ offices: [], memberships: [] });
});

const tag = { tag: [{ system: capacitySystem, code: "self-reported" }] };
const org = { resourceType: "Organization", id: "org", name: "Example Labs" };
const basis = {
  resourceType: "OrganizationAffiliation", id: "basis", meta: tag,
  organization: { display: "HL7 International" },
  participatingOrganization: { reference: "Organization/org" },
  code: [{ text: "Member organization" }],
  period: { start: "2025-02-01", end: "2025-12-31" },
};
const member = {
  resourceType: "PractitionerRole", id: "member", meta: tag,
  practitioner: { reference: "Practitioner/drew" },
  organization: { reference: "Organization/org", display: "Ignored name" },
  code: [{ coding: [{ system: capacitySystem, code: "representative" }] }],
  period: { start: "2025-01-01", end: "2025-06-30" },
  extension: [{ url: membershipBasis, valueReference: { reference: "OrganizationAffiliation/basis" } }],
};
const individual = {
  ...member, id: "direct", extension: undefined, period: undefined,
  organization: { display: "Affiliate" },
  code: [{ coding: [{ system: capacitySystem, code: "individual" }] }],
};

test("scoped roles resolve distinct membership terms in one additional authorized lookup", async () => {
  const signal = new AbortController().signal;
  let requests = 0;
  const { memberships, offices } = await loadRecordedRoles("drew", signal, async (path, active) => {
    expect(active).toBe(signal);
    if (!requests++) return [member, org, role, unit, individual,
      { ...member, id: "vote", code: [{ coding: [{ system: capacitySystem, code: "voting-representative" }] }] }];
    const url = new URL(path, "http://localhost/");
    expect(url.pathname).toBe("/OrganizationAffiliation");
    expect(url.searchParams.get("_id")).toBe("basis");
    expect(url.searchParams.get("_tag")).toBe(capacitySystem + "|self-reported");
    expect(url.searchParams.get("_elements")).not.toMatch(/telecom|contact|address/);
    return [basis];
  });
  expect(requests).toBe(2);
  expect(offices).toHaveLength(1);
  expect(memberships.map(r => r.title).sort()).toEqual(["Individual member", "Member", "Voting representative"]);
  expect(memberships.find(r => r.title === "Member")).toMatchObject({
    start: "2025-02-01", end: "2025-06-30", via: org.name, issuer: "HL7 International",
  });
});

test("membership needs a readable holder, organization and matching basis", async () => {
  const signal = new AbortController().signal;
  for (const [roles, bases] of [
    [[member], [basis]], [[org], [basis]], [[org, member], []],
    [[org, member], [{ ...basis, active: "false" }]],
    [[org, member], [{ ...basis, meta: undefined }]],
    [[org, member], [{ ...basis, participatingOrganization: { reference: "Organization/other" } }]],
    [[org, member], [{ ...basis, period: { start: "2026-01-01" } }]],
    [[{ ...org, modifierExtension: [{}] }, member], [basis]],
  ]) {
    const result = await loadRecordedRoles("drew", signal,
      async path => path.startsWith("PractitionerRole?") ? [...roles, role, unit] : bases);
    expect(result.offices).toHaveLength(1);
    expect(result.memberships).toEqual([]);
  }
  for (const changes of [
    { practitioner: { reference: "Practitioner/another" } },
    { meta: role.meta }, { extension: undefined }, { extension: [...member.extension, ...member.extension] },
    { extension: [{ url: membershipBasis, valueReference: { reference: "https://outside.example/basis" } }] },
  ]) {
    const { memberships } = await loadRecordedRoles("drew", signal, async path => {
      expect(path.startsWith("PractitionerRole?")).toBe(true);
      return [{ ...member, ...changes }, org, individual];
    });
    expect(memberships.map(r => r.title)).toEqual(["Individual member"]);
  }
});

test("an inaccessible membership basis leaves independent offices and individual claims intact", async () => {
  for (const status of [403, 404]) {
    const result = await loadRecordedRoles("drew", new AbortController().signal, async path => {
      if (path.startsWith("PractitionerRole?")) return [individual, member, role, org, unit];
      throw new ApiError(status, {});
    });
    expect(result.offices.map(r => r.title)).toEqual(["Co-chair"]);
    expect(result.memberships.map(r => r.title)).toEqual(["Individual member"]);
  }
});

test("a scoped listing belongs to this person and supplies only the directory's label", async () => {
  const signal = new AbortController().signal;
  const row = { item: member.practitioner, extension: [{ url: listingLabel, valueString: "Example Labs" }] };
  const list = {
    resourceType: "List", status: "current", mode: "snapshot", title: "Membership directory",
    meta: role.meta, source: { display: "HL7 International" }, entry: [row],
  };
  const facts = await loadDirectoryListings("drew", signal, async (path, active) => {
    expect(active).toBe(signal);
    const url = new URL(path, "http://localhost/");
    expect(url.pathname).toBe("/List");
    expect(url.searchParams.get("item")).toBe("Practitioner/drew");
    expect(url.searchParams.get("_tag")).toBe(system + "|directory-reported");
    return [list, ...[
      { entry: [{ ...row, deleted: true }] }, { entry: [row, row] }, { entry: [{ item: { reference: "Practitioner/other" } }] },
      { source: { reference: "Organization/private", display: "Unresolved" } },
      { meta: tag }, { implicitRules: "unknown" }, { modifierExtension: [{}] },
      { title: "Roster" }, { status: "retired" },
    ].map(changes => ({ ...list, ...changes }))];
  });
  expect(facts).toEqual([{ issuer: "HL7 International", label: "Example Labs" }]);
  expect(await loadDirectoryListings("drew", signal, async () => { throw new ApiError(403, {}); })).toEqual([]);
});

test("an inactive term cannot be promoted by a matching roster entry, and independent current roles survive", () => {
  const inactive = { ...role, active: false };
  const offices = recordedRoles([unit, inactive], "drew", day);
  const details = personDetails(makeProfile(person, [{
    display: person.name, path: "/Special/committees/pc/index.cfm",
    unit: unit.name, role: role.code[0].text, term: "Feb 2028",
  }]), person.id, day);
  expect(profileFacts({ offices, memberships: [] }, details).first).toBeUndefined();
  const now = { ...role, id: "present", code: [{ text: "Facilitator" }] };
  const other = { ...role, id: "other", code: [{ text: "Editor" }] };
  const former = { ...role, id: "former", active: false, period: { end: "2027" } };
  const next = { ...role, id: "next", period: { start: "2028-03" } };
  const facts = profileFacts({
    offices: recordedRoles([unit, next, former, inactive, now, other], "drew", day), memberships: [],
  }, details);
  expect(facts.offices.map(o => o.state)).toEqual(["", "", "Upcoming", "Former", "Inactive"]);
  expect(facts.first?.title).toBe("Facilitator");
  expect(facts.offices.find(o => o.id === "listed")?.source).toBe(roster.source);
});

test("separate active organizations and inactive bases remain distinct across scoped membership reads", async () => {
  const organization = (id: string, name: string) => [
    { ...org, id, name },
    { ...member, id: "role-" + id, period: undefined, organization: { reference: "Organization/" + id },
      extension: [{ url: membershipBasis, valueReference: { reference: "OrganizationAffiliation/" + id } }] },
    { ...basis, id, period: undefined, participatingOrganization: { reference: "Organization/" + id } },
  ] as const;
  const a = organization("a", "Org A"), b = organization("b", "Org B"),
    c = organization("c", "Org C"), d = organization("d", "Org D"), hidden = organization("e", "Hidden");
  const records = [a[0], b[0], c[0], d[0], hidden[0], a[1], b[1], c[1], { ...d[1], active: false }, hidden[1]];
  const result = await loadRecordedRoles("drew", new AbortController().signal, async path =>
    path.startsWith("PractitionerRole?") ? records : [a[2], b[2], { ...c[2], active: false }, d[2]]);
  expect(result.memberships.map(m => [m.via, m.state])).toEqual([
    ["Org A", "reported"], ["Org B", "reported"], ["Org C", "inactive"], ["Org D", "inactive"],
  ]);
  expect(JSON.stringify(result)).not.toContain("Hidden");
});

test("a scoped claim cannot be reactivated by a preview or combined with a stale capacity", () => {
  const current = personDetails(makeProfile({
    ...person,
    memberships: [{ issuer: "HL7 International", organization: org.name,
      roles: [{ kind: "representative" }, { kind: "key-contact" }] }],
  }, [], undefined, [], [{ issuer: "HL7 International", label: org.name }]), person.id, day)!;
  const [membership] = current.memberships;
  const { memberships } = profileFacts({ offices: [], memberships: [{ ...membership, state: "inactive" }] }, current);
  expect(memberships.map(m => [m.title, m.state])).toEqual([
    ["Member", "inactive"],
  ]);
});

test("issuer lookups use visible local Organizations exclusively and do not trust hidden display labels", async () => {
  const issuer = { resourceType: "Organization", id: "issuing-body", name: "Issuing body" };
  const wire = { reference: "Organization/" + issuer.id, display: "Untrusted name" };
  const read = async (organization: any, records: any[] | Error) =>
    loadRecordedRoles("drew", new AbortController().signal, async path => {
      if (path.startsWith("PractitionerRole?")) return [individual, org, member];
      if (path.startsWith("OrganizationAffiliation?")) return [{ ...basis, organization }];
      const url = new URL(path, "http://localhost/");
      expect(url.pathname).toBe("/Organization");
      expect(url.searchParams.get("_id")).toBe(issuer.id);
      expect(url.searchParams.get("_elements")).not.toMatch(/telecom|contact|address/);
      if (records instanceof Error) throw records;
      return records;
    });
  const result = await read(wire, [issuer]);
  expect(result.memberships.find(m => m.via)?.issuer).toBe(issuer.name);
  for (const rows of [
    [], [{ ...issuer, id: "other" }], [issuer, { ...issuer, name: "Conflict" }],
    [{ ...issuer, active: false }], [{ ...issuer, modifierExtension: [{}] }],
    new ApiError(403, {}), new ApiError(404, {}),
  ]) {
    const hidden = await read(wire, rows);
    expect(hidden.memberships.map(m => m.title)).toEqual(["Individual member"]);
  }
  for (const ref of [
    { reference: "https://outside.example/Organization/x", display: "Spoof" },
    { identifier: { value: "private" }, display: "Spoof" },
    { type: "Practitioner", display: "Spoof" },
  ]) {
    expect((await read(ref, Error("Must not follow this URI"))).memberships.map(m => m.title))
      .toEqual(["Individual member"]);
  }
  await expect(read(wire, new ApiError(401, {}))).resolves.toEqual({ offices: [], memberships: [] });
});

test("a recorded end closes the same open preview term without retiring a later appointment", () => {
  const details = personDetails(makeProfile({
    ...person,
    memberships: [{ issuer: "HL7 International", organization: org.name,
      roles: [
        { kind: "key-contact", period: { start: "2026-01-01" } },
        { kind: "key-contact", period: { start: "2028-01-01" } },
        { kind: "voting-representative", period: { start: "2026-01-01" } },
      ] }],
  }, [], undefined, [], [{ issuer: "HL7 International", label: org.name }]), person.id, day)!;
  const original = details.memberships.find(m => m.title === "Key contact" && m.start === "2026-01-01")!;
  const { memberships } = profileFacts({ offices: [], memberships: [
    ...details.memberships.filter(m => m !== original), { ...original, end: "2027-12-31", state: "past" },
  ] }, details);
  expect(memberships.map(m => [m.title, m.start, m.state])).toEqual([
    ["Key contact", "2028-01-01", "reported"],
    ["Voting representative", "2026-01-01", "reported"],
    ["Key contact", "2026-01-01", "past"],
  ]);
});

test("preview claims stay out of a native profile before and after an undated term ends", () => {
  const issuer = "Issuer";
  const snapshot = makeProfile({
    ...person, memberships: [{ issuer, organization: org.name, roles: [{ kind: "voting-representative" }] }],
  }, [], undefined, [], [{ issuer, label: org.name }]);
  const staticOnly = personDetails(snapshot, person.id, day)!;
  const native = personDetails(snapshot, person.id, day, true)!;
  const [prior] = staticOnly.memberships;
  expect(prior.title).toBe("Voting representative");
  expect(native.listings).toEqual([{ issuer, label: org.name }]);
  expect(profileFacts(undefined, native).memberships).toEqual([]);
  expect(profileFacts({ offices: [], memberships: [] }, staticOnly).memberships).toEqual([]);
  const ended = { ...prior, title: "Key contact", state: "past" as const, end: "2026-01-01" };
  expect(profileFacts({ offices: [], memberships: [ended] }, native).memberships).toEqual([ended]);
});

test("People reads reported terms for many holders without per-person fetches or contact data", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    ...member, id: "role-" + i, practitioner: { reference: "Practitioner/p-" + i },
  }));
  const queries: URL[] = [];
  const roles = await loadRepresentation(new AbortController().signal, async path => {
    const url = new URL(path, "http://localhost/");
    queries.push(url);
    expect(url.searchParams.get("_elements")).not.toMatch(/telecom|contact|address/);
    if (url.pathname === "/PractitionerRole") return [
      ...rows, org, role, individual,
      { ...rows[0], id: "vote", code: [{ coding: [{ system: capacitySystem, code: "voting-representative" }] }] },
      { ...member, id: "missing", extension: [{ url: membershipBasis,
        valueReference: { reference: "OrganizationAffiliation/unavailable" } }] },
    ];
    if (url.pathname === "/OrganizationAffiliation") return [basis];
    throw Error("Unexpected request");
  });
  expect(queries.map(q => q.pathname)).toEqual(["/PractitionerRole", "/OrganizationAffiliation"]);
  expect(queries[0].searchParams.get("_tag")).toBe(capacitySystem + "|self-reported");
  expect(queries[0].searchParams.has("practitioner")).toBe(false);
  expect(roles.size).toBe(101);
  expect(roles.get("p-0")?.map(m => m.title)).toEqual(["Member", "Voting representative"]);
  expect(roles.get("p-1")?.map(m => m.title)).toEqual(["Member"]);
  expect(roles.has("drew")).toBe(false);
});
