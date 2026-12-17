import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { membershipBasis } from "../src/profileMembership";
import { profileFixture } from "./engine-snapshot-profile";

test("the private rehearsal only accepts the expected people and a connected membership", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-fixture-"));
  try {
    const manifest = {
      actor: "reader", person: "author", minutesPath: "/p/minutes/m",
      unit: "Organization/group", affiliation: "Lab", chair: "Co-chair",
    };
    const practitioner = { reference: "Practitioner/author" };
    const organization = { reference: "Organization/lab" };
    const affiliation = { resourceType: "OrganizationAffiliation", id: "aff", participatingOrganization: organization };
    const person = { resourceType: "Practitioner", id: "author", active: false };
    const rows = [
      person, { resourceType: "Practitioner", id: "reader", active: true },
      { resourceType: "Composition", id: "m", title: "Minutes", author: [practitioner] },
      { resourceType: "PractitionerRole", practitioner, organization: { reference: manifest.unit }, code: [{ text: manifest.chair }] },
      { resourceType: "Organization", id: "lab", name: manifest.affiliation },
      { resourceType: "PractitionerRole", practitioner, organization,
        extension: [{ url: membershipBasis, valueReference: { reference: "OrganizationAffiliation/aff" } }] },
    ];
    await Bun.write(join(dir, "manifest.json"), JSON.stringify(manifest));
    async function load(last: unknown) {
      await Bun.write(join(dir, "resources.ndjson"), [...rows, last].map(r => JSON.stringify(r)).join("\n"));
      return profileFixture(dir);
    }
    expect((await load(affiliation)).expected.person).toBe("author");
    await expect(load({ ...person, id: "extra" })).rejects.toThrow();
    await expect(load({ ...affiliation, id: "unrelated" })).rejects.toThrow();
    await expect(load({ ...affiliation, participatingOrganization: { reference: manifest.unit } })).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
