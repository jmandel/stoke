import { expect, test } from "bun:test";
import { verifyIndex } from "./archive";
import { persistProjections, projectRevision } from "./commit";
import { requireGeneration } from "./generations";
import { withRuntimeRoles } from "./roles/fixture";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "placement preserves only exact search rows while changing, creating and deleting heads",
  () => withRuntimeRoles(async db => {
    const group = (id: string, version: number, flags: boolean[], scope = "public") => ({
      kind: "Group",
      ...projectRevision({
        resourceType: "Group", id, type: "practitioner", actual: false,
        characteristic: flags.map(valueBoolean => ({
          code: { coding: [{ system: "urn:test", code: "eligible" }] }, valueBoolean, exclude: false,
        })),
      }, version, scope),
    });
    const original = group("repeat", 1, [true, true, false]);
    const deleted = group("gone", 1, [false]);
    const changes = [
      group("repeat", 2, [true, false]), group("ops", 2, [false, true], "ops"),
      group("new", 1, [true]),
      { kind: "Group", revision: { ...deleted.revision, version: 2, body: null }, rows: [] },
    ];
    await db.begin(async tx => {
      await requireGeneration(tx, true);
      await persistProjections(tx, [original, deleted, group("ops", 1, [true, false], "ops")]);
    });
    const terms = async (): Promise<(typeof original.rows[number] & { stamp: string })[]> => db`select key,ordinal,scope,code,value,system,occurrence,xmin::text as stamp
      from indexed_term order by key,ordinal`;
    const before = await terms();
    const apply = (abort: boolean) => db.begin(async tx => {
      await requireGeneration(tx, true);
      await persistProjections(tx, changes, { compareTerms: true });
      if (abort) throw Error("cancel placement");
    });
    await expect(apply(true)).rejects.toThrow("cancel placement");
    expect(await terms()).toEqual(before);
    await apply(false);
    const after = await terms();
    expect(after.some(r => r.key === "Group/gone")).toBe(false);
    expect(after.some(r => r.key === "Group/new")).toBe(true);
    expect(after.some(r => r.scope === "ops" && r.occurrence !== null)).toBe(true);
    const retained = after.filter(r => before.some(b => b.key === r.key &&
      b.ordinal === r.ordinal && b.stamp === r.stamp));
    expect(retained.some(r => r.occurrence != null)).toBe(true);
    expect(retained.some(r => r.occurrence == null)).toBe(true);
    await verifyIndex(db);
  })
);
