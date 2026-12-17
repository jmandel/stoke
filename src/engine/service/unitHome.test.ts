import { expect, test } from "bun:test";
import { identityStewards } from "../../community/account";
import { membershipRoster } from "../../community/membership";
import { unitRoster } from "../../community/unitHome";
import { COMMUNITY, groupToSpace } from "../../model";
import { adminRoster, spaceAdministration } from "../access/admin";
import { transaction } from "../commit";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { identityBindings } from "./contact";
import { ScopedService } from "./index";

const base = "http://localhost/fhir";
const actor = "Practitioner/gh-unit", operator = "Practitioner/operator";
const reason = "Approved by the review panel";
const create = (id: string, key = "PLAN", kind = "workgroup", audience = "public", headers = {}) =>
  new Request(base + "/Organization/$create-with-home", {
    method: "POST",
    headers: { "content-type": "application/fhir+json", "idempotency-key": id, ...headers },
    body: JSON.stringify({ resourceType: "Parameters", parameter: [
      { name: "kind", valueCode: kind }, { name: "name", valueString: "Planning " + key },
      { name: "spaceKey", valueString: key }, { name: "audience", valueCode: audience },
      { name: "reason", valueString: reason },
    ] }),
  });

test.skipIf(!process.env.ENGINE_TEST_DB)("only a signed unit steward can create a public unit and its one official home atomically",
  async () => withRuntimeRoles(async (db, _, workflow) => {
    await seed(db, [
      ...[actor, operator, "Practitioner/expired"].map(key => ({ scope: "public", resource: {
        resourceType: "Practitioner", id: key.slice(13), active: true,
      } })),
      { scope: "authority", resource: identityStewards([operator]) },
      ...[unitRoster, membershipRoster, adminRoster].map(key => ({ scope: "authority", resource: {
        resourceType: "Group", id: key.slice(6), active: true, actual: true, type: "practitioner",
        member: [{ entity: { reference: key === unitRoster ? actor : operator } },
          { entity: { reference: "Practitioner/expired" }, period: { end: "2000-01-01" } }],
      } })),
    ]);
    const bindings = identityBindings('{"gh-unit":123,"operator":456,"expired":789}');
    const service = new ScopedService(db, base, "test", undefined, undefined, true, bindings);
    const asSteward = (req: Request) => service.handle(req, actor, "github", 123);
    const reader = new ScopedService(workflow, base, "test");
    const read = async (path: string) => (await reader.handle(new Request(base + "/" + path))).json();
    const metadata = () => new Request(base + "/metadata");
    const advertised = async () => {
      const cs = await (await asSteward(metadata())).json();
      validateResource(cs);
      const org = cs.rest[0].resource.find((r: any) => r.type === "Organization");
      const op = org.operation?.find((o: any) => o.name === "create-with-home");
      return cs.contained.find((o: any) => "#" + o.id === op?.definition);
    };
    expect(await advertised()).toMatchObject({ type: true, instance: false, affectsState: true });
    expect(JSON.stringify(await read("metadata"))).not.toContain("create-with-home");
    const admin = spaceAdministration(db, true, base + "/");
    const listing = await (await admin(new Request("http://localhost/api/admin/spaces"), "operator")).json();
    expect(listing.groups).toEqual([]);
    const disabled = new ScopedService(db, base, "test");
    expect((await disabled.handle(create("x"), actor, "github", 123)).status).toBe(404);
    expect((await service.handle(create("x"), actor)).status).toBe(403);
    expect((await service.handle(create("x"), "Practitioner/expired", "github", 789)).status).toBe(403);
    expect((await service.handle(create("x"), actor, "github", 456)).status).toBe(403);
    expect((await service.handle(create("x"), operator, "github", 456)).status).toBe(403);
    expect((await asSteward(create("x", "PLAN", "workgroup", "public", { authorization: "Bearer test" }))).status).toBe(403);
    expect((await asSteward(create("x", "PLAN", "workgroup", "restricted"))).status).toBe(422);
    expect((await asSteward(create("x", "PLAN", "committee"))).status).toBe(422);
    expect((await asSteward(create("x", "bad"))).status).toBe(422);
    expect((await asSteward(create(""))).status).toBe(400);
    const original = create("x");
    const extra = await original.clone().json();
    extra.parameter.push({ name: "manager", valueReference: { reference: actor } });
    expect((await asSteward(new Request(original, { body: JSON.stringify(extra) }))).status).toBe(422);

    // Force failure after both public inserts. No partial unit, index or receipt.
    const rejecting = new ScopedService(db, base, "test", undefined, {
      timeoutMs: 1000, async validate(body) {
        return { resourceType: "OperationOutcome", issue: [{
          severity: JSON.parse(body).resourceType === "Provenance" ? "error" : "information", code: "processing",
        }] };
      },
    }, true, bindings);
    expect((await rejecting.handle(create("x"), actor, "github", 123)).status).toBe(422);
    expect(await db`select key from resource where scope='public' and kind<>'Practitioner'`).toHaveLength(0);
    expect(await db`select operation from receipt`).toHaveLength(0);

    const [first, retry] = await Promise.all([asSteward(create("x")), asSteward(create("x"))]);
    const created = await first.json();
    expect(created).toMatchObject({ resourceType: "Parameters" });
    validateResource(created);
    expect(await retry.json()).toEqual(created);
    expect((await asSteward(create("x", "CHANGED"))).status).toBe(409);
    const [unit, home] = created.parameter.map((p: any) => p.valueReference.reference);
    expect(unit).toMatch(/^Organization\/[a-f0-9-]+\/_history\/1$/);
    expect(home).toMatch(/^Group\/space-[a-f0-9-]+\/_history\/1$/);
    const org = await read(unit);
    expect(org).toMatchObject({ active: true, name: "Planning PLAN",
      type: [{ coding: [{ system: COMMUNITY.unitKind, code: "workgroup" }] }] });
    const found = await read("Group?home-unit=Organization/" + org.id);
    expect(found.entry).toHaveLength(1);
    const group = await read(home);
    expect(found.entry[0].resource.id).toBe(group.id);
    expect(groupToSpace(group)).toMatchObject({ key: "PLAN", name: org.name, homeUnit: org.id, trackers: [], members: [] });
    const proofs = await db`select key,body from revision where scope='authority' and key like 'Provenance/%'`;
    expect(proofs).toHaveLength(1);
    expect(JSON.parse(proofs[0].body)).toMatchObject({ target: [{ reference: unit }, { reference: home }],
      reason: [{ text: reason }], agent: [{ who: { reference: actor } }] });
    expect((await reader.handle(new Request(base + "/" + proofs[0].key))).status).toBe(404);
    expect(await db`select key from resource where kind in ('PractitionerRole','Basic')`).toHaveLength(0);
    expect(await db`select key from outbox where key like 'Organization/%' or key like 'Group/space-%'`).toHaveLength(2);

    const race = await Promise.all(["a", "b"].map(id => asSteward(create(id, "FAST", "accelerator"))));
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    const result = await race.find(r => r.ok)!.json();
    expect((await read(result.parameter[0].valueReference.reference)).type[0].coding[0].code).toBe("accelerator");
    expect(await db`select key from resource where kind='Organization'`).toHaveLength(2);
    const policy = { managers: ["operator"], people: [], groups: [], chairs: [], members: false, signedIn: false };
    const change = (method: string, data: object) => admin(new Request("http://localhost/api/admin/spaces", {
      method, headers: { "content-type": "application/json", "if-match": 'W/"1"' },
      body: JSON.stringify({ ...data, visibility: "restricted", policy }),
    }), "operator");
    expect((await change("POST", { name: "Hidden", key: "OTHER" })).status).toBe(201);
    expect((await asSteward(create("hidden", "OTHER"))).status).toBe(409);
    expect((await change("PUT", { id: group.id })).status).toBe(200);
    expect((await asSteward(create("x"))).status).toBe(404);
    expect((await read("Group?home-unit=Organization/" + org.id)).entry ?? []).toHaveLength(0);
    await transaction(db, { actor: "fixture", scope: "authority" }, {
      resourceType: "Bundle", type: "transaction", entry: [{ request: { method: "DELETE", url: unitRoster } }],
    });
    expect(await advertised()).toBeUndefined();
    expect((await asSteward(create("x"))).status).toBe(403);
    expect((await asSteward(create("new", "NEXT"))).status).toBe(403);
  }, 4), 20000);
