import { expect, test } from "bun:test";
import { authoritySystem, designate } from "./authority";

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
