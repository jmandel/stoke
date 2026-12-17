import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";
import { idsOf, searchFixture } from "./search-fixture";

// One public person. Their public office, private contact-bearing role and
// restricted account record have independent audiences.
describe.skipIf(!process.env.ENGINE_TEST_DB)("R4-103 person and contact search boundaries", () => {
  const reader = searchFixture();
  const open: Access = { actor: "visitor", epoch: "1", scopes: ["public"] };
  const staff = { ...open, actor: "staff", scopes: ["public", "directory"] };
  const limited = { ...staff, only: ["Basic/other-account"] };
  const person = { reference: "Practitioner/rivera" };
  const email = "confidential@example.invalid";
  const role = (id: string, code: string) => ({
    resourceType: "PractitionerRole",
    id,
    practitioner: person,
    code: [{ coding: [{ system: "urn:role", code }] }],
  });

  beforeAll(async () => {
    await seed(reader.db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "rivera", name: [{ family: "Rivera" }] } },
      { scope: "public", resource: role("board", "director") },
      { scope: "directory", resource: {
        ...role("private-office", "delegate"),
        telecom: [{ system: "email", value: email }],
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Unlisted mailbox</div>' },
      } },
      { scope: "directory", resource: {
        resourceType: "Basic", id: "private-account", code: { text: "Account" }, subject: person,
        identifier: [{ system: "urn:login", value: email }],
      } },
      { scope: "public", resource: {
        resourceType: "Task", id: "assignment", owner: person, status: "requested", intent: "order",
      } },
    ]);
  });

  for (const method of ["GET", "POST"] as const) {
    test(method + " names remain searchable without inferring a contact or membership", async () => {
      for (const grant of [open, limited, staff]) {
        const authorized = grant === staff;
        const profile = await reader.req(grant, method, "Practitioner",
          "family=Rivera&_revinclude=PractitionerRole:practitioner&_revinclude=Basic:subject");
        expect(profile.status).toBe(200);
        expect(idsOf(profile.body)).toEqual(["rivera"]);
        expect(profile.body.entry.map((e: any) => e.resource.id).sort()).toEqual(
          authorized ? ["board", "private-account", "private-office", "rivera"] : ["board", "rivera"]
        );
        expect(JSON.stringify(profile.body).includes(email)).toBe(authorized);
        for (const query of [
          "_has:Basic:subject:identifier=" + encodeURIComponent(email),
          "_has:PractitionerRole:practitioner:role=delegate",
          "_has:PractitionerRole:practitioner:_text=unlisted",
        ]) {
          expect(await reader.matchIds(grant, "Practitioner", query, method)).toEqual(authorized ? ["rivera"] : []);
          const count = await reader.req(grant, method, "Practitioner", query + "&_summary=count");
          expect(count.status).toBe(200);
          expect(count.body.total).toBe(authorized ? 1 : 0);
        }
        const tasks = await reader.req(grant, method, "Task",
          "owner:Practitioner._has:Basic:subject:identifier=" + encodeURIComponent(email) + "&_summary=count&_facet=owner");
        expect(tasks.status).toBe(200);
        expect(tasks.body.total).toBe(authorized ? 1 : 0);
        expect(JSON.stringify(tasks.body.meta ?? {}).includes(person.reference)).toBe(authorized);
        const roles = await reader.req(grant, method, "PractitionerRole",
          "practitioner.family=Rivera&_count=1&_sort=_id&_total=accurate");
        expect(roles.status).toBe(200);
        expect(roles.body.total).toBe(authorized ? 2 : 1);
        expect(roles.body.link.some((l: any) => l.relation === "next")).toBe(authorized);
      }
    });

    test(method + " contact fields are outside the public Practitioner search contract", async () => {
      for (const field of ["email", "phone", "telecom", "address"]) {
        const query = field + "=" + encodeURIComponent(email);
        // Lenient handling ignores unsupported parameters. The supplied
        // value must have no effect, including when a contact exists.
        for (const value of [email, "absent@example.invalid"]) {
          const ignored = await reader.req(open, method, "Practitioner",
            field + "=" + encodeURIComponent(value), "handling=lenient");
          expect(ignored.status).toBe(200);
          expect(idsOf(ignored.body)).toEqual(["rivera"]);
          expect(JSON.stringify(ignored.body)).not.toContain(email);
        }
        for (const [type, filter] of [
          ["Practitioner", query],
          ["Task", "owner:Practitioner." + query],
          ["PractitionerRole", "practitioner." + query],
        ]) {
          const response = await reader.req(open, method, type, filter, "handling=strict");
          expect(response.status, type + " " + field).toBe(400);
        }
      }
    });
  }
});
