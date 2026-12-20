import { expect, test } from "bun:test";
import { appointmentAsOf, authoritySystem, designate } from "./authority";

const now = Date.parse("2026-12-01T00:00:00Z");
function role(id: string, code: string, member?: string, organization = "one") {
  return {
    resourceType: "PractitionerRole",
    id: "sim-ballot-" + id,
    meta: { versionId: "3", tag: [{ system: authoritySystem, code: "demo" }] },
    active: true,
    organization: { reference: "Organization/" + organization },
    practitioner: member ? { reference: "Practitioner/" + member } : undefined,
    code: [{ coding: [{ system: authoritySystem, code }] }],
  };
}
function fixture() {
  const contact = role("contact", "key-contact", "chair");
  const seat = role("seat", "voter");
  const rows = [
    contact,
    seat,
    role("occupied", "voter", "a"),
    role("a", "candidate", "a"),
    role("b", "candidate", "b"),
    role("c", "candidate", "c", "two"),
  ];
  async function read(path: string) {
    if (path === "PractitionerRole/" + seat.id) return seat;
    const entries = path.startsWith("PractitionerRole?") ? rows : [];
    return { resourceType: "Bundle", total: entries.length, entry: entries.map((resource) => ({ resource })) };
  }
  const assign = (member: string, user = "chair", version = "3") =>
    designate(
      user,
      {
        parameter: Object.entries({ member, seat: seat.id, version }).map(([name, valueString]) => ({
          name,
          valueString,
        })),
      },
      read,
      now,
    );
  return { contact, assign };
}
test("a key contact can fill a vacant seat with an eligible member using the observed version", async () => {
  const { assign } = fixture();
  expect((await assign("b")).write).toMatchObject({
    ifMatch: 'W/"3"',
    id: "sim-ballot-seat",
    resource: { practitioner: { reference: "Practitioner/b" } },
  });
});
test("designation rejects foreign, duplicate and stale nominations and inactive or expired authority", async () => {
  const { contact, assign } = fixture();
  for (const result of await Promise.all([
    assign("c"),
    assign("a"),
    assign("b", "chair", "2"),
    assign("b", "a"),
  ]))
    expect(result.error).toBeTruthy();
  contact.active = false;
  expect((await assign("b")).error).toBeTruthy();
  Object.assign(contact, { active: true, period: { end: new Date(now).toISOString() } });
  expect((await assign("b")).error).toBeTruthy();
});

test("C3 M4: a seat at the cutoff is looked for on every page of its history", async () => {
  const at = Date.parse("2026-11-01T00:00:00Z");
  const row = { ...role("seat", "voter", "new"), meta: { versionId: "9", lastUpdated: "2026-11-09T00:00:00Z" } };
  const entry = (member: string, day: string) => ({ resource: role("seat", "voter", member), response: { lastModified: day + "T00:00:00Z" } });
  const first = "PractitionerRole/sim-ballot-seat/_history?_count=1000";
  const next = (url: string) => [{ relation: "self", url: "x" }, { relation: "next", url }];
  const reads: string[] = [];
  const history = (pages: Record<string, any>) => (reads.length = 0, async (path: string) => { reads.push(path); return pages[path]; });
  const member = (r: any) => r.practitioner.reference;

  const pages = {
    [first]: { entry: [entry("new", "2026-11-09"), entry("late", "2026-11-05")], link: next("http://elsewhere.example/fhir/PractitionerRole?_cursor=a") },
    "PractitionerRole?_cursor=a": { entry: [entry("later", "2026-11-02")], link: next("http://elsewhere.example/fhir?_getpages=b") },
    "?_getpages=b": { entry: [entry("then", "2026-10-20"), entry("first", "2026-01-01")], link: next("PractitionerRole?_cursor=never") },
  };
  expect(member(await appointmentAsOf(row, at, history(pages)))).toBe("Practitioner/then");
  expect(reads).toEqual(Object.keys(pages));

  // An imported seat with nothing that old: its first revision, but only once every page was read.
  const imported = { ...pages, "?_getpages=b": { entry: [entry("imported", "2026-11-01"), entry("earliest", "2026-11-01")].map((e) => ({ ...e, response: { lastModified: "2026-11-01T01:00:00Z" } })) } };
  expect(member(await appointmentAsOf(row, at, history(imported)))).toBe("Practitioner/earliest");

  for (const broken of [
    { ...pages, "PractitionerRole?_cursor=a": undefined },
    { ...pages, "PractitionerRole?_cursor=a": { entry: [] } },
    { ...pages, "PractitionerRole?_cursor=a": { entry: [entry("later", "2026-11-02")], link: next(first) } },
    { ...pages, [first]: { ...pages[first], link: next("http://elsewhere.example/fhir/Patient?_cursor=a") } },
  ]) await expect(appointmentAsOf(row, at, history(broken))).rejects.toThrow("Try again");

  expect(await appointmentAsOf({ ...row, meta: { lastUpdated: "2026-10-01T00:00:00Z" } }, at, history({}))).toBeTruthy();
  expect(reads).toEqual([]);
});
