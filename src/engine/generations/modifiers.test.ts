import { SQL } from "bun";
import { test, expect } from "bun:test";
import { Engine, initialize, seed } from "../store";
import { generation, preRefIdentifierGeneration } from "../metadata";
import { verifyIndex } from "../archive";
import { rebuildGeneration } from "./index";
import { upgradeModifiers } from "./modifiers";

const dsn = process.env.ENGINE_TEST_DB;
test.skipIf(!dsn)(
  "modifier upgrade appends to the active slot atomically and preserves grants",
  async () => {
    const name = "modifier_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(dsn!);
    await admin.unsafe("create database " + name);
    const url = new URL(dsn!);
    url.pathname = "/" + name;
    const db = new SQL(url.href);
    try {
      await initialize(db);
      const task = {
        resourceType: "Task",
        status: "requested",
        intent: "order",
        identifier: [
          {
            value: "abc",
            type: {
              coding: [{ system: "urn:type", code: "job", display: "Job" }],
            },
          },
        ],
        code: { text: "Pending" },
        owner: { identifier: { system: "urn:staff", value: "42" } },
        requester: { identifier: { system: "urn:requesters" } },
        businessStatus: { coding: [{ system: "urn:status" }] },
      };
      await seed(
        db,
        ["public", "ops"].map((scope) => ({
          scope,
          resource: { ...task, id: scope },
        })),
      );
      await rebuildGeneration(db);
      const engine = new Engine(db, "http://localhost/fhir");
      const reader = { actor: "reader", scopes: ["public"], epoch: "1" };
      const search = (query: string) => engine.search(reader, "Task?" + query);
      const original =
        await db`select key,code,ordinal,system,value from term order by key,ordinal`;
      const [before] = await db`select stamp,active,previous from index_state`;
      await db`delete from indexed_term where code like '@ref-id:%' or code like '@text:%'
      or code like '@id-type:%' or (code='@system' and value like '@ref-id:%')`;
      await db`update index_build set definition=${preRefIdentifierGeneration}`;
      const base =
        await db`select key,code,ordinal,system,value from term order by key,ordinal`;
      await expect(search("code:text=pen")).rejects.toMatchObject({
        status: 503,
      });
      await db`alter table indexed_term add constraint interrupted check (code<>'@text:code')`;
      await expect(db.begin(upgradeModifiers)).rejects.toMatchObject({
        errno: "23514",
      });
      expect(await db`select stamp,active,previous from index_state`).toEqual([
        before,
      ]);
      expect(
        await db`select key,code,ordinal,system,value from term order by key,ordinal`,
      ).toEqual(base);
      await db`alter table indexed_term drop constraint interrupted`;
      const result = await db.begin(upgradeModifiers);
      expect(result).toEqual({
        scanned: 2,
        added: original.length - base.length,
      });
      expect(result.added).toBeGreaterThan(0);
      await verifyIndex(db);
      expect(
        await db`select key,code,ordinal,system,value from term order by key,ordinal`,
      ).toEqual(original);
      const [after] = await db`select stamp,active,previous from index_state`;
      expect(after.stamp).not.toBe(before.stamp);
      expect(after.active).toBe(before.active);
      expect(
        (
          await db`select definition from index_build where slot=${before.previous}`
        )[0].definition,
      ).toBe(preRefIdentifierGeneration);
      expect(
        (
          await db`select definition from index_build where slot=${before.active}`
        )[0].definition,
      ).toBe(generation);
      for (const query of [
        "code:text=pen",
        "identifier:of-type=urn:type|job|abc",
        "owner:identifier=urn:staff|42",
        "requester:identifier=urn:requesters|",
      ]) {
        const bundle = await search(query);
        expect(bundle.entry?.map((item: any) => item.resource.id)).toEqual([
          "public",
        ]);
      }
      expect(await db.begin(upgradeModifiers)).toEqual({
        scanned: 0,
        added: 0,
      });
      expect(await db`select stamp,active,previous from index_state`).toEqual([
        after,
      ]);
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name + " with (force)");
      await admin.close();
    }
  },
);
