import { describe, expect, test } from "bun:test";
import { verifyIndex } from "../archive";
import { generation, preCatalogGeneration, preCommunityGeneration } from "../metadata";
import { searchFixture } from "../search/search-fixture";
import { seed } from "../store";
import { discardBuild, resumeCatalog, upgradeCatalog } from "./index";

for (const [version, source] of [[13, preCatalogGeneration], [14, preCommunityGeneration]] as const)
describe.skipIf(!process.env.ENGINE_TEST_DB)(`interrupted catalog upgrades from generation ${version}`, () => {
  const fixture = searchFixture();

  test("fences the old job, protects the checkpoint and verifies the entire slot", async () => {
    const { db } = fixture;
    await seed(db, ["a", "b", "c", "d"].map(id => ({
      scope: "public", resource: { resourceType: "Patient", id },
    })));
    await db`update index_build set definition=${source}`;
    const state = async () => (await db`select active,previous,building,job from index_state`)[0];
    const before = await state();
    let saved = "", slot = "";
    await expect(upgradeCatalog(db, {
      batchSize: 2, onBatch: async progress => {
        slot = progress.slot;
        await expect(resumeCatalog(db, crypto.randomUUID())).rejects.toThrow("No matching");
        await db`delete from index_head where slot=${slot} and key='Patient/a'`;
        await expect(resumeCatalog(db, progress.job, {
          batchSize: 1, onBatch: async batch => {
            saved = batch.job;
            expect(batch.through).toBe("Patient/c");
            expect(batch.processed).toBe(1);
            expect(saved).not.toBe(progress.job);
            throw Error("operator stop");
          },
        })).rejects.toThrow("operator stop");
        await expect(discardBuild(db, progress.job)).rejects.toThrow("No matching");
      },
    })).rejects.toThrow("Index build interrupted");
    const pending = { ...before, building: slot, job: saved };
    expect(await state()).toEqual(pending);
    await db`update index_build set definition='unknown' where slot=${before.active}`;
    await expect(resumeCatalog(db, saved)).rejects.toThrow("Incompatible");
    expect(await state()).toEqual(pending);
    await db`update index_build set definition=${source} where slot=${before.active}`;
    // A valid source fingerprint is still incompatible as a staged target.
    await db`update index_build set definition=${preCommunityGeneration} where slot=${slot}`;
    await expect(resumeCatalog(db, saved)).rejects.toThrow("Incompatible");
    expect(await state()).toEqual(pending);
    await db`update index_build set definition=${generation} where slot=${slot}`;
    const scanned: string[] = [];
    const result = await resumeCatalog(db, saved, { batchSize: 1, onBatch: batch => { scanned.push(batch.through); } });
    expect(scanned).toEqual(["Patient/d"]);
    expect(result.heads).toBe(4);
    expect(await state()).toEqual({ active: slot, previous: before.active, building: null, job: null });
    await verifyIndex(db);
    expect(await upgradeCatalog(db)).toBeNull();
    await expect(resumeCatalog(db, saved)).rejects.toThrow("No matching");
  });
});
