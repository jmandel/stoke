import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { CS_KIND } from "../model";
import { authorityScope, policyResource } from "../engine/access/policy";
import { transaction } from "../engine/commit";
import { rebuildGeneration } from "../engine/generations";
import { withRuntimeRoles } from "../engine/roles/fixture";
import { seed } from "../engine/store";
import { subsettedTag } from "../engine/wire";
import { verifiedChair } from "./authority";
import { authorizeIntake, intakePolicy } from "./intake";

const tracker = "Basic/tracker", other = "Basic/other";
const pat = "Practitioner/pat", sam = "Practitioner/sam";
const named = intakePolicy(tracker, [pat]);
const open = intakePolicy(tracker, "signed-in");
const practitioner = (id: string, active = true) => ({ resourceType: "Practitioner", id, active });
const denied = (promise: Promise<unknown>) =>
  expect(promise).rejects.toMatchObject({ status: 403, message: "Intake unavailable" });

async function setup(owner: SQL, workflow: SQL) {
  await seed(owner, [
    ...[
      ...["tracker", "other"].map(id => ({
        resourceType: "Basic", id, code: { coding: [{ system: CS_KIND, code: "tracker" }] },
      })),
      practitioner("pat"), practitioner("sam"), practitioner("inactive", false),
      { resourceType: "Organization", id: "team", active: true },
      { resourceType: "Group", id: "space", type: "practitioner", actual: true,
        member: [{ entity: { reference: sam } }] },
      { resourceType: "Task", id: "assigned", status: "requested", intent: "order", owner: { reference: sam } },
      intakePolicy(tracker, "signed-in", "public-lookalike"),
    ].map(resource => ({ resource, scope: "public" })),
    { scope: "private", resource: practitioner("hidden") },
    ...[
      policyResource({ id: "read", root: tracker, scope: "test", managers: [sam], readers: [{ kind: "signed-in" }] }),
      verifiedChair({ id: "chair", practitioner: sam, unit: "Organization/team", start: "2020-01-01", end: "2099-01-01" }),
      intakePolicy(other, [sam], "other-intake"),
    ].map(resource => ({ resource, scope: authorityScope })),
  ]);
  const put = (resource: any, scope = authorityScope) =>
    transaction(owner, { actor: "fixture", scope }, {
      resourceType: "Bundle", type: "transaction", entry: [
        { request: { method: "PUT", url: resource.resourceType + "/" + resource.id }, resource },
      ],
    });
  const check = (actor = pat, write = true, board = tracker) =>
    workflow.begin(write ? "isolation level serializable" : "isolation level repeatable read read only",
      tx => authorizeIntake(tx, actor, board, write));
  return { owner, workflow, put, check };
}

function scenario(name: string, run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  test.skipIf(!process.env.ENGINE_TEST_DB)(name,
    () => withRuntimeRoles(async (owner, _reader, workflow) => run(await setup(owner, workflow))), 30000);
}

scenario("Filing needs a separate protected grant, independent of reading, office, membership or ownership",
  async ({ owner, put, check }) => {
    await denied(check(sam));
    await denied(check(pat, false));
    await check(sam, true, other);
    await put(named);
    await check();
    await check(pat, false);
    await denied(check(sam));
    await denied(check(pat, true, other));
    await put(intakePolicy(tracker, [sam, pat]));
    await rebuildGeneration(owner);
    await check(sam);
    await check();
    await transaction(owner, { actor: "fixture", scope: authorityScope }, {
      resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method: "DELETE", url: "Basic/" + named.id } }],
    });
    await denied(check());
  });

scenario("Signed-in filing requires an unambiguous active public Practitioner", async ({ put, check }) => {
  await put(open);
  await check(sam, false);
  await check(pat);
  for (const actor of ["", "anonymous", "Practitioner/missing", "Practitioner/hidden", "Practitioner/inactive",
    "Practitioner/pat/_history/1", "Organization/team", "Group/space"]) await denied(check(actor));
  for (const board of ["", "Group/space", tracker + "/_history/1"]) await denied(check(pat, true, board));
  for (const change of [
    { active: false }, { active: undefined }, { _active: { extension: named.extension } },
    { modifierExtension: named.extension }, { implicitRules: "urn:unknown" },
  ]) {
    await put({ ...practitioner("pat"), ...change }, "public");
    await denied(check());
  }
});

scenario("Malformed, mixed, disabled and competing grants fail closed for previews and writes",
  async ({ put, check }) => {
    const [enabled, person] = named.extension;
    const signed = open.extension[1];
    for (const extension of [
      [enabled], [person], [enabled, person, person], [enabled, enabled, person],
      [enabled, signed, signed], [enabled, signed, person], [enabled, { ...signed, valueBoolean: false }],
      [{ ...enabled, valueBoolean: false }, person], [enabled, signed, { ...enabled, url: "urn:unknown" }],
      [enabled, person, { ...person, valueReference: { reference: "Group/space" } }],
      [enabled, { ...person, valueReference: { reference: pat, type: "Patient" } }],
    ]) {
      await put({ ...named, extension });
      await denied(check());
      await denied(check(pat, false));
    }
    await put(named);
    await check();
    for (const conflict of [
      open, named, { ...open, code: { text: "Missing code" } },
      intakePolicy(tracker + "/_history/1", "signed-in"),
    ]) {
      await put({ ...conflict, id: "duplicate" });
      await denied(check());
      await denied(check(pat, false));
    }
  });

scenario("Authority postings cannot substitute for complete matching current bodies", async ({ owner, put, check }) => {
  await put(named);
  const [row] = await owner`select body from revision where key='Basic/intake' and version=1`;
  const rule = JSON.parse(row.body);
  for (const change of [
    { meta: { ...rule.meta, tag: [subsettedTag] } }, { meta: { ...rule.meta, versionId: "9" } },
    { id: "wrong" }, { subject: { reference: other } }, { extension: [null] },
    { modifierExtension: named.extension }, { implicitRules: "urn:unknown" },
  ]) {
    await owner`update revision set body=${JSON.stringify({ ...rule, ...change })} where key='Basic/intake' and version=1`;
    await denied(check());
  }
});

scenario("Intake requires a stable snapshot and serializable writes pin authority and actor through commit",
  async ({ owner, workflow, put, check }) => {
    await put(named);
    await denied(workflow.begin(tx => authorizeIntake(tx, pat, tracker, false)));
    await denied(workflow.begin("isolation level repeatable read", tx => authorizeIntake(tx, pat, tracker, true)));
    await workflow.begin("isolation level serializable", async tx => {
      await authorizeIntake(tx, pat, tracker, true);
      await expect(owner`select * from decision_guard for update nowait`).rejects.toMatchObject({ errno: "55P03" });
      await expect(owner`select key from resource where key=${pat} for update nowait`).rejects.toMatchObject({ errno: "55P03" });
    });
    for (const [resource, scope] of [
      [practitioner("pat", false), "public"],
      [intakePolicy(tracker, [sam]), authorityScope],
      [{ ...open, id: "competitor" }, authorityScope],
    ] as const) {
      await expect(workflow.begin("isolation level serializable", async tx => {
        await authorizeIntake(tx, pat, tracker, false);
        await put(resource, scope);
        await authorizeIntake(tx, pat, tracker, true);
      })).rejects.toMatchObject({ errno: "40001" });
      await denied(check());
      await put(practitioner("pat"), "public");
      await put(named);
    }
  });
