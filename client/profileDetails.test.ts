import { expect, test } from "bun:test";
import { makeProfile } from "../scripts/leader-profiles";
import { practitionerToUser } from "../src/model";
import { ApiError } from "./api";
import { loadProfileDetails, personDetails, profileLink } from "./profileDetails";

test("only the matched Practitioner supplies personal links and appointments", () => {
  const person = { id: "example", name: "Alex Example", links: ["https://github.com/example"] };
  const bundle = makeProfile(person, [
    {
      path: "/Special/committees/fiwg/index.cfm",
      unit: "FHIR Infrastructure",
      role: "Interim Co-Chair",
      term: "Dec 2027",
      display: person.name,
    },
  ]);
  bundle.entry.push({
    resource: {
      resourceType: "PractitionerRole",
      practitioner: { reference: "Practitioner/someone-else" },
      organization: { display: "Other committee" },
      code: [{ text: "Chair" }],
    },
  });
  const info = personDetails(bundle, person.id)!;
  expect(info.urls).toEqual(person.links);
  expect(info.roles).toEqual([
    {
      unit: "FHIR Infrastructure",
      title: "Interim Co-Chair",
      state: "", dates: "Through Dec 2027",
      endMonth: "2027-12",
      source: "https://www.hl7.org/Special/committees/fiwg/leadership.cfm",
    },
  ]);
  expect(personDetails(bundle, "wrong-id")).toBeUndefined();
});

test("the shell only lists supplied public profile URLs", () => {
  const links = ["https://github.com/alex-example", "https://www.linkedin.com/in/alex-example/"];
  const wrong = [
    "javascript:alert(1)",
    "https://github.com.evil.invalid/a",
    "https://github.com/x/y",
    "https://linkedin.com/in/foo?token=123",
    "https://github.com/x#details",
    "https://example.invalid/",
  ];
  for (const value of wrong) expect(profileLink(value)).toBeUndefined();
  const user = practitionerToUser({
    id: "a",
    name: [{ text: "Example" }],
    telecom: [
      ...links.concat(wrong).map((value) => ({ system: "url", value })),
      { system: "url", value: "https://github.com/previous", use: "old" },
      { system: "url", value: "https://github.com/former", period: { end: "2020" } },
    ],
  });
  expect(user.profileLinks).toEqual(links);
});

test("a roster affiliation stays separate from an appointment and grants no membership", () => {
  const office = {
    unit: "Conformance",
    display: "Alex Example",
    path: "/Special/committees/ictc/index.cfm",
    term: "Dec 2028",
    role: "Co-Chair",
  };
  const person = { id: "a", name: office.display };
  const roster = { sourceId: "internal-123", unit: office.unit, affiliation: "Example Labs" };
  const bundle = makeProfile(person, [office], undefined, [roster]);
  const view = personDetails(bundle, person.id)!;
  expect(view.roles.map((r) => r.title)).toEqual(["Co-Chair"]);
  expect(view.affiliations.map((r) => r.unit)).toEqual(["Example Labs"]);
  expect(JSON.stringify(bundle)).not.toContain(roster.sourceId);
  expect(() => makeProfile(person, [office], undefined, [{ ...roster, unit: "Other" }])).toThrow("roster");
});

import { profileMemberships } from "../src/profileMembership";

const officer = {
  display: "Alex Example",
  role: "Co-Chair",
  unit: "Example WG",
  path: "/Special/committees/test/",
  term: "Dec 2030",
};
const alex = { id: "alex", name: officer.display };

test("a directory listing with a company name does not assert a membership type", () => {
  const b = makeProfile(
    alex,
    [officer],
    undefined,
    [],
    [{ issuer: "HL7 International", label: "Example Co" }],
  );
  const details = personDetails(b, alex.id)!;
  expect(details.listings).toEqual([{ issuer: "HL7 International", label: "Example Co" }]);
  expect(details.memberships).toHaveLength(0);
  expect(details.roles.map((r) => r.title)).toEqual(["Co-Chair"]);
});

test("separate roles keep independent dates across employers and direct membership", () => {
  const b = makeProfile(
    {
      ...alex,
      memberships: [
        {
          issuer: "HL7 International",
          organization: "Old Org",
          period: { end: "2026-04-30" },
          roles: [
            { kind: "representative", period: { start: "2025-02-01" } },
            { kind: "key-contact", period: { end: "2025-12-31" } },
          ],
        },
        {
          issuer: "HL7 International",
          organization: "New Org",
          period: { start: "2026-04-01" },
          roles: [
            { kind: "representative" },
            { kind: "voting-representative", period: { start: "2026-06-01" } },
          ],
        },
        { issuer: "Affiliate", individual: true },
      ],
    },
    [officer],
    undefined,
    [],
    [{ issuer: "Affiliate" }],
  );
  const key = (b.entry[0] as any).fullUrl;
  const april = profileMemberships(b.entry, key, "2026-04-30");
  expect(april).toHaveLength(5);
  expect(april.filter((r) => r.state === "reported")).toHaveLength(3);
  expect(april.find((r) => r.title === "Voting representative")?.state).toBe("upcoming");
  expect(april.find((r) => r.title === "Key contact")?.state).toBe("past");
  expect(profileMemberships(b.entry, key, "2026-05-01").filter((r) => r.state === "past")).toHaveLength(2);
  expect(profileMemberships(b.entry, "urn:uuid:unknown", "2026-05-01")).toEqual([]);
  const details = personDetails(b, alex.id)!;
  expect(details.roles.map((r) => r.title)).toEqual(["Co-Chair"]);
  expect(details.listings).toEqual([]);
});

test("organizational representation requires its own referenced membership basis", () => {
  const b = makeProfile(
    {
      ...alex,
      memberships: [
        { issuer: "HL7 International", organization: "Example Co", roles: [{ kind: "representative" }] },
      ],
    },
    [officer],
  );
  expect(personDetails(b, alex.id)?.memberships[0]).toMatchObject({
    via: "Example Co",
    title: "Member",
    issuer: "HL7 International",
  });
  const basis: any = b.entry.find((e: any) => e.resource.resourceType === "OrganizationAffiliation");
  basis.resource.participatingOrganization.reference = "urn:uuid:unrelated";
  expect(personDetails(b, alex.id)?.memberships).toEqual([]);
  b.entry.splice(b.entry.indexOf(basis), 1);
  expect(personDetails(b, alex.id)?.memberships).toEqual([]);
  expect(() =>
    makeProfile(
      {
        ...alex,
        memberships: [
          {
            issuer: "HL7 International",
            organization: "Example Co",
            period: { end: "2026-01-01" },
            roles: [{ kind: "representative", period: { start: "2026-04-01" } }],
          },
        ],
      },
      [officer],
    ),
  ).toThrow("overlapping");
});

import { Database } from "bun:sqlite";
import { withDirectoryBindings } from "../scripts/leader-profiles";
test("a reviewed directory-only link adds a listing to a profile without claiming an appointment", () => {
  const db = new Database(":memory:");
  db.run("create table directory_entries(kind,source_id,affiliate_code,given_name,family_name)");
  db.run("insert into directory_entries values('Person','contact','global','Alex','Example')");
  const binding = {
    key: JSON.stringify(["hl7.org/directory/global", "contact"]),
    target: "workspace",
    targetName: "AlexExample",
    names: ["Alex Example"],
  };
  const profile = withDirectoryBindings(db, {}, [binding]).contact;
  expect(profile.accountName).toBe("AlexExample");
  const details = personDetails(
    makeProfile(profile, [], undefined, [], [{ issuer: "Issuer", label: "Example Inc" }]),
    profile.id,
  )!;
  expect(details.name).toBe("Alex Example");
  expect(details.listings).toEqual([{ issuer: "Issuer", label: "Example Inc" }]);
  expect(details.memberships).toHaveLength(0);
  expect(details.roles).toHaveLength(0);
  expect(() =>
    withDirectoryBindings(db, { contact: { id: "different", name: profile.name } }, [binding]),
  ).toThrow("Conflicting");
  expect(() => withDirectoryBindings(db, {}, [{ ...binding, names: ["Another Person"] }])).toThrow("changed");
  db.run("insert into directory_entries values('Person','contact','other','Alex','Example')");
  expect(() => withDirectoryBindings(db, {}, [binding])).toThrow("Ambiguous");
  db.close();
});

test("board and leadership evidence can stop a conflicting join without creating a profile", () => {
  const db = new Database(":memory:");
  try {
    db.run("create table directory_entries(kind,source_id,affiliate_code,given_name,family_name)");
    db.run("insert into directory_entries values('Person','contact','global','Alex','Example')");
    const record = (system: string, target: string) => ({
      key: JSON.stringify([system, "contact"]), target, targetName: "Alex Example", names: ["Alex Example"],
    });
    const person = record("hl7.org/directory/global", "workspace");
    for (const system of ["hl7.org/board", "hl7.org/leadership"]) {
      const conflict = record(system, "another");
      expect(withDirectoryBindings(db, {}, [conflict])).toEqual({});
      expect(() => withDirectoryBindings(db, {}, [conflict, person])).toThrow("Conflicting");
      expect(() => withDirectoryBindings(db, {}, [person, conflict])).toThrow("Conflicting");
      const leaders = { contact: { id: "workspace", name: "Alex Example" } };
      expect(() => withDirectoryBindings(db, leaders, [conflict])).toThrow("Conflicting");
      expect(withDirectoryBindings(db, leaders, [record(system, "workspace")])).toEqual(leaders);
    }
    expect(withDirectoryBindings(db, {}, [record("other", "another"), person]).contact.id).toBe("workspace");
  } finally {
    db.close();
  }
});

test("a leadership preview remains useful without access to recorded roles", async () => {
  const announcement = "https://blog.hl7.org/committee-appointment";
  const bundle = makeProfile({ ...alex, links: [announcement] }, [officer]);
  const signal = new AbortController().signal;
  const details = await loadProfileDetails(alex.id, signal, async (path, received) => {
    expect(path).toBe("Practitioner/$profile?id=alex");
    expect(received).toBe(signal);
    return bundle;
  });
  expect(details?.appointment).toBe(announcement);
  expect(details?.roles).toEqual([{
    title: officer.role, unit: officer.unit, state: "", dates: "Through Dec 2030", endMonth: "2030-12",
    source: "https://www.hl7.org/Special/committees/test/leadership.cfm",
  }]);
});

test("a new identity or a denied preview cannot reuse a prior person's facts", async () => {
  const signal = new AbortController().signal;
  const bundle = makeProfile(alex, [officer]);
  expect((await loadProfileDetails(alex.id, signal, async () => bundle))?.roles).toHaveLength(1);
  expect(await loadProfileDetails("other", signal, async () => bundle)).toBeNull();
  for (const status of [401, 403, 404])
    expect(await loadProfileDetails(alex.id, signal, async () => { throw new ApiError(status, {}); })).toBeNull();
  await expect(loadProfileDetails(alex.id, signal, async () => { throw new ApiError(503, {}); }))
    .rejects.toBeInstanceOf(ApiError);
});

test("a display-only roster cannot supply a fallback for an unavailable organization reference", () => {
  const bundle = makeProfile(alex, [officer]);
  const appointment: any = bundle.entry[1];
  appointment.resource.organization.reference = "Organization/restricted";
  expect(personDetails(bundle, alex.id)?.roles).toEqual([]);
});

test("preview keeps overlapping, former and inactive offices and affiliations with their original dates", () => {
  const bundle = makeProfile(alex, [officer]);
  const example = (bundle.entry[1] as any).resource;
  for (const [title, unit, active, period] of [
    ["Chair", "Past WG", false, { end: "2026-02" }],
    ["Editor", "Future WG", true, { start: "2027" }],
    ["Member", "Other WG", true, { start: "2026-01" }],
    ["Affiliation", "Old Employer", false, undefined],
    ["Affiliation", "Employer", true, { start: "2026-03-01" }],
    ["Affiliation", "Partner", true, { start: "2026-03", end: "2026-06" }],
    ["Chair", "Invalid date", true, { end: "2026-02-29" }],
  ]) bundle.entry.push({ resource: { ...example, active, period, organization: { display: unit }, code: [{ text: title }] } });
  const info = personDetails(bundle, alex.id, "2026-03-01")!;
  expect(info.roles.map(r => [r.title, r.state])).toEqual([
    ["Co-Chair", ""], ["Chair", "Former"], ["Editor", "Upcoming"], ["Member", ""],
  ]);
  expect(info.affiliations.map(a => [a.state, a.dates])).toEqual([
    ["Inactive", "Dates not provided"], ["", "From Mar 1, 2026"], ["", "Mar 2026 – Jun 2026"],
  ]);
});

test("preview membership is bounded by the basis even when the holder is active", () => {
  const b = makeProfile({ ...alex, memberships: [{ issuer: "HL7 International", organization: "Lab",
    roles: [{ kind: "representative", period: { start: "2026-02-28" } }] }] }, [officer]);
  const basis: any = b.entry.find((e: any) => e.resource.resourceType === "OrganizationAffiliation");
  basis.resource.period = { end: "2026-02" };
  const state = (day: string) => personDetails(b, alex.id, day)?.memberships[0]?.state;
  expect(state("2026-02-28")).toBe("reported");
  expect(state("2026-03-01")).toBe("past");
  basis.resource.active = false;
  expect(state("2026-02-28")).toBe("inactive");
  basis.resource.period = { end: "2026-02-27" };
  expect(state("2026-02-28")).toBeUndefined();
  basis.resource.period = undefined;
  basis.resource.modifierExtension = [{}];
  expect(state("2026-02-28")).toBeUndefined();
});

test("a contact belongs only to the single matching Practitioner on the current profile", () => {
  const b = makeProfile(alex, [officer]);
  const p = (b.entry[0] as any).resource;
  const phone = { system: "phone", value: "555-0100" };
  p.telecom = [phone, { system: "email", value: " " }, { system: "fax", value: "555-0199" }];
  b.entry.push({ fullUrl: "urn:uuid:other", resource: { ...p, id: "other", telecom: [{ system: "email", value: "private@example.invalid" }] } });
  expect(personDetails(b, alex.id)?.contacts).toEqual([phone]);
  expect(personDetails(b, "another")).toBeUndefined();
  b.entry.push({ fullUrl: "urn:uuid:conflict", resource: p });
  expect(personDetails(b, alex.id)).toBeUndefined();
});
