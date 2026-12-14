import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Engine, initialize, seed } from "../store";
import { transaction } from "../commit";
import { verifyIndex } from "../archive";
import {
  installGenerations,
  rebuildGeneration,
  rollbackGeneration,
  pruneGenerations,
  requireGeneration,
  discardBuild,
} from "./index";

const url = process.env.ENGINE_TEST_DB;
const actor = { actor: "test", epoch: "1", scopes: ["public"] };
const writer = { actor: "test", scope: "public" };
const person = (id: string, family = id) => ({ resourceType: "Practitioner", id, name: [{ family }] });
const put = (id: string, family: string) => ({
  request: { url: "Practitioner/" + id, method: "PUT" },
  resource: person(id, family),
});
const bundle = (...entry: any[]) => ({ resourceType: "Bundle", type: "transaction", entry });

describe.skipIf(!url)("Extraction generation lifecycle", () => {
  let db: SQL, engine: Engine;
  async function state() {
    return (await db`select * from index_state`)[0];
  }
  async function fresh() {
    const name = "generations_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url!);
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    const target = new URL(url!);
    target.pathname = "/" + name;
    return new SQL(target.href);
  }
  beforeEach(async () => {
    db = await fresh();
    await initialize(db);
    engine = new Engine(db, "http://localhost/fhir");
    await seed(
      db,
      ["b", "c", "d"].map((id) => ({ scope: id === "d" ? "admin" : "public", resource: person(id) }))
    );
  });
  afterEach(async () => {
    await db.close();
  });

  test("word lookup itself sees only active, authorized keys after a rebuild and edit", async () => {
    const note = (id: string, body: string) => ({
      ...person(id),
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + body + "</div>" },
    });
    await seed(db, ["public", "ops", "ops", "authority"].map((scope, i) => ({
      scope, resource: note("n" + i, "review"),
    })));
    const keys = (only?:string[]) => db.begin(async tx => {
      await tx`set local role engine_reader`;
      const grant = { ...actor, scopes: ["public", "ops", "authority"], only };
      await tx`select set_config('engine.access',${JSON.stringify(grant)},true)`;
      const rows = await tx`select k from narrative_keys('_text','review',false) as hits(k) order by k`;
      return rows.map((r:any) => r.k);
    });
    expect(await keys([])).toEqual(["Practitioner/n0"]);
    expect(await keys(["Practitioner/n2"])).toEqual(["Practitioner/n0","Practitioner/n2"]);
    expect(await keys()).toEqual(["Practitioner/n0","Practitioner/n1","Practitioner/n2"]);
    await rebuildGeneration(db);
    expect(await keys([])).toEqual(["Practitioner/n0"]);
    await transaction(db, writer, bundle({ ...put("n0","n0"),resource:note("n0","edited") }));
    expect(await keys([])).toEqual([]);
    expect((await engine.search(actor, "Practitioner?_text=edited")).total).toBe(1);
    await rollbackGeneration(db);
    expect(await keys([])).toEqual([]);
    expect((await engine.search(actor, "Practitioner?_text=edited")).total).toBe(1);
  });

  test("installing over existing terms leaves them untrusted until rebuilt", async () => {
    const legacy = await fresh();
    try {
      await legacy.unsafe(await Bun.file(import.meta.dir + "/../schema.sql").text()).simple();
      const body = JSON.stringify({ ...person("b"), meta: { versionId: "1" } });
      await legacy.begin(async (tx) => {
        await tx`insert into resource(key,kind,scope,current_version) values ('Practitioner/b','Practitioner','public',1)`;
        await tx`insert into revision(key,version,body) values ('Practitioner/b',1,${body})`;
        await tx`insert into term(key,ordinal,code,value) values ('Practitioner/b',0,'family','obsolete')`;
      });
      await installGenerations(legacy);
      await expect(verifyIndex(legacy)).rejects.toThrow("generation mismatch");
      expect(await rebuildGeneration(legacy)).toEqual(await verifyIndex(legacy));
      expect((await legacy`select value from term where code='family'`)[0].value).toBe("b");
    } finally {
      await legacy.close();
    }
  });

  test("unrecognized metadata refuses searches and writes until rebuilt by the matching runtime", async () => {
    await db`update index_build set definition='obsolete'`;
    await expect(engine.search(actor, "Practitioner")).rejects.toThrow("generation mismatch");
    await expect(seed(db, [{ scope: "public", resource: person("a") }])).rejects.toThrow(
      "generation mismatch"
    );
    await expect(transaction(db, writer, bundle(put("b", "B")))).rejects.toThrow("generation mismatch");
    await expect(verifyIndex(db)).rejects.toThrow("generation mismatch");
    const result = await rebuildGeneration(db);
    expect(result.heads).toBe(3);
    expect(await verifyIndex(db)).toEqual(result);
    await expect(rollbackGeneration(db)).rejects.toThrow("incompatible");
    expect((await engine.search(actor, "Practitioner")).total).toBe(2);
  });
  test("concurrent creates before the scan frontier, edits and tombstones survive publication and rollback", async () => {
    const old = await state();
    const first = await engine.search(actor, "Practitioner?_count=1");
    const next = first.link.find((l) => l.relation === "next")!.url;
    await db.begin(async (tx) => {
      await tx`set transaction isolation level repeatable read read only`;
      expect(await requireGeneration(tx)).toBe(old.stamp);
      await tx`set local role engine_reader`;
      await tx`select set_config('engine.access',${JSON.stringify(actor)},true)`;
      let changed = false;
      const result = await rebuildGeneration(db, {
        batchSize: 1,
        onBatch: async ({ through }) => {
          if (changed || through !== "Practitioner/c") return;
          changed = true;
          expect((await state()).active).toBe(old.active);
          await transaction(
            db,
            writer,
            bundle(put("a", "Added"), put("b", "Edited"), {
              request: { url: "Practitioner/c", method: "DELETE" },
            })
          );
        },
      });
      expect(changed).toBe(true);
      expect(result.heads).toBe(4);
      expect(await verifyIndex(db)).toEqual(result);
      expect((await state()).previous).toBe(old.active);
      expect((await engine.search(actor, "Practitioner?family=Edited")).total).toBe(1);
      await expect(engine.search(actor, next)).rejects.toThrow("expired");
      expect(
        (await tx`select value from term where code='family' order by key`).map((r: any) => r.value)
      ).toEqual(["b", "c"]);
      await transaction(db, writer, bundle(put("b", "After")));
      expect(await rollbackGeneration(db)).toEqual(await verifyIndex(db));
      expect((await state()).active).toBe(old.active);
      await expect(engine.search(actor, next)).rejects.toThrow("expired");
      expect((await engine.search(actor, "Practitioner?family=After")).total).toBe(1);
      await rebuildGeneration(db);
      await rebuildGeneration(db);
      expect(await pruneGenerations(db)).toBe(2);
      expect(
        (await tx`select value from indexed_term where code='family' order by key`).map((r: any) => r.value)
      ).toEqual(["b", "c"]);
    });
    await db.begin(async (tx) => {
      await tx`set local role engine_reader`;
      await tx`select set_config('engine.access',${JSON.stringify(actor)},true)`;
      expect(
        (await tx`select value from indexed_term where code='family' order by key`).map((r: any) => r.value)
      ).toEqual(["Added", "After"]);
    });
  });
  test("failed, conflicting and interrupted builds cannot publish partial terms", async () => {
    const old = await state();
    await expect(
      rebuildGeneration(db, {
        batchSize: 1,
        onBatch: async () => {
          await expect(rebuildGeneration(db)).rejects.toThrow("already running");
          throw Error("Injected failure");
        },
      })
    ).rejects.toThrow("Injected failure");
    expect(await state()).toEqual(old);
    await expect(
      rebuildGeneration(db, { onBatch: async ({ job }) => discardBuild(db, job) })
    ).rejects.toThrow("interrupted");
    expect(await state()).toEqual(old);
    await expect(
      rebuildGeneration(db, {
        onBatch: async ({ slot }) => {
          await db`update indexed_term set value='broken' where slot=${slot} and code='family'`;
        },
      })
    ).rejects.toThrow("differs");
    expect(await state()).toEqual(old);
    await rebuildGeneration(db);
    const current = await state();
    await db`update indexed_term set value='broken' where slot=${old.active} and code='family'`;
    await expect(rollbackGeneration(db)).rejects.toThrow("differs");
    expect(await state()).toEqual(current);
    await verifyIndex(db);
  });
});
