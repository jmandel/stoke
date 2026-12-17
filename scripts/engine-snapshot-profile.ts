// Optional private fixture for the isolated placement rehearsal. Never add
// roster data to the public import or change the subject's login eligibility.
import { strict as assert } from "node:assert";
import type { SQL } from "bun";
import { join } from "node:path";
import { authorityScope, policyResource } from "../src/engine/access";
import { projectRevision, insertTerms } from "../src/engine/commit";
import { requireGeneration } from "../src/engine/generations";
import { viewer } from "../src/engine/service";
import { Engine } from "../src/engine/store";
import { membershipBasis, profileListing } from "../src/profileMembership";
import { pageUrl } from "../src/wiki/urls";
import { records } from "./community-resources";

export async function profileFixture(folder: string) {
  const { actor, person, name, minutesPath, office, chair, affiliation, unit, homeKey } =
    await Bun.file(join(folder, "manifest.json")).json();
  const input = [...records(join(folder, "resources.ndjson"))];

  assert(actor !== person && [actor, person].every(id => /^[A-Za-z0-9.-]{1,64}$/.test(id)));
  const practitioner = (id: string) => input.find(r => r.resourceType === "Practitioner" && r.id === id);
  const minutes = input.find(r => r.resourceType === "Composition");
  const role = input.find(r => r.resourceType === "PractitionerRole" && r.organization?.reference === unit);
  assert(practitioner(actor)?.active && practitioner(person) && minutes && role);
  assert(pageUrl(minutes) === minutesPath && minutes.author?.[0]?.reference === "Practitioner/" + person);
  assert(role.practitioner?.reference === "Practitioner/" + person &&
    role.organization?.reference === unit && role.code?.[0]?.text === chair);
  const listing = input.find(r => r.resourceType === "List");
  const holder = input.find(r => r.resourceType === "PractitionerRole" && r !== role);
  const organization = input.find(r => r.resourceType === "Organization");
  const basis = input.find(r => r.resourceType === "OrganizationAffiliation");
  const included = new Set([practitioner(actor), practitioner(person), minutes, role]);
  if (listing) {
    const fact = profileListing(listing, "Practitioner/" + person);
    assert(fact && fact.label === affiliation);
    included.add(listing);
  }
  if (holder) {
    assert(organization && basis && organization.name === affiliation);
    const link = holder.extension?.find((e: any) => e.url === membershipBasis);
    assert(holder.practitioner?.reference === "Practitioner/" + person &&
      holder.organization?.reference === "Organization/" + organization.id &&
      link?.valueReference?.reference === "OrganizationAffiliation/" + basis.id &&
      basis.participatingOrganization?.reference === holder.organization.reference);
    included.add(holder).add(organization).add(basis);
  }
  assert.equal(included.size, input.length, "Unexpected resources in the private fixture");
  const scope = "fixture-offices";
  const reader = "Practitioner/" + actor;
  const root = { resourceType: "Basic", id: "fixture-offices", code: { text: "Office listings" } };
  const policy = policyResource({
    id: "fixture-office-access", root: "Basic/" + root.id, scope, managers: [reader],
    readers: [{ kind: "person", reference: reader }],
  });
  return {
    expected: { listingOnly: !!listing && !holder, actor, person, name, minutesPath, office, chair, affiliation, unit, homeKey },
    async install(db: SQL, home: string) {
      assert(minutes.subject?.reference === home, "Minutes belong to another home");
      const rows = [...input, root, policy].map(r => projectRevision(r, Number(r.meta?.versionId ?? 1),
        r === policy ? authorityScope : r === minutes || r === practitioner(actor) || r === practitioner(person) ? "public" : scope));
      await db.begin(async tx => {
        await requireGeneration(tx, true);
        await tx`insert into resource ${tx(rows.map(({revision: r}) =>
          ({key: r.key, kind: r.key.split("/")[0], current_version: r.version, scope: r.scope})))}`;
        await tx`insert into revision ${tx(rows.map(r => r.revision))}`;
        await insertTerms(tx, rows.flatMap(r => r.rows));
      });
      const base = "http://localhost/fhir";
      const engine = new Engine(db, base);
      for (const who of [undefined, reader]) {
        const access = await db.begin(tx => viewer(tx, who));
        for (const { revision } of rows) {
          if (revision.scope !== scope) continue;
          const res = await engine.handle(new Request(base + "/" + revision.key), access);
          assert.equal(res.status, who ? 200 : 404, "Unexpected private profile visibility");
        }
      }
    },
  };
}
