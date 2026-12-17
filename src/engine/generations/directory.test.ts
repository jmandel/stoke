import { SQL } from "bun";
import { test, expect } from "bun:test";
import { initialize, seed, Engine } from "../store";
import { generation } from "../metadata";
import { requireGeneration } from "./index";
import { upgradeDirectory } from "./directory";

const dsn = process.env.ENGINE_TEST_DB;
const original =
  "664cd71a7219b55871b8d4b0b9dc267da4d658072756f5d22861869fb2b0e1b9";
test.skipIf(!dsn)(
  "directory upgrade is atomic and preserves unrelated terms and grants",
  async () => {
    const name = "directory_upgrade_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(dsn!);
    await admin.unsafe("create database " + name);
    const url = new URL(dsn!);
    url.pathname = "/" + name;
    const db = new SQL(url.href);
    try {
      await initialize(db);
      const team = {
        resourceType: "Organization",
        id: "team",
        name: "Directory Team",
        alias: ["DT"],
      };
      const role = {
        resourceType: "PractitionerRole",
        id: "chair",
        active: true,
        organization: { reference: "Organization/team" },
        period: { start: "2001", end: "2026-02" },
      };
      await seed(db, [
        { resource: team, scope: "public" },
        { resource: role, scope: "ops" },
        {
          scope: "public",
          resource: {
            resourceType: "Practitioner",
            id: "p",
            name: [{ family: "Smith" }],
          },
        },
      ]);
      const engine = new Engine(db, "http://localhost/fhir");
      const adminReader = { actor: "a", scopes: ["public", "ops"], epoch: "1" };
      const path = "PractitionerRole?organization.name=Dir&date=ge2025";
      const listing = () =>
        db`select key,scope,ordinal,code,value,system,date_low,date_high from term order by key,ordinal`;
      const before = await listing();
      const [unrelated] =
        await db`select xmin::text as x from index_head where key='Practitioner/p'`;
      await db`delete from indexed_term where key in ('Organization/team','PractitionerRole/chair') and not starts_with(code,'_')`;
      const [old] = await db`select stamp from index_state`;
      await db`update index_build set definition='unknown'`;
      await expect(db.begin(upgradeDirectory)).rejects.toThrow("full rebuild");
      await db`update index_build set definition=${original}`;
      await expect(engine.search(adminReader, path)).rejects.toMatchObject({
        status: 503,
      });
      await expect(
        db.begin(async (tx) => {
          await upgradeDirectory(tx);
          throw Error("cancel");
        }),
      ).rejects.toThrow("cancel");
      const [state] =
        await db`select definition,stamp from index_state join index_build on slot=active`;
      expect(state.stamp).toBe(old.stamp);
      expect(state.definition).toBe(original);
      expect(await listing()).toHaveLength(before.length - 5);
      // A READ COMMITTED writer arriving while publication holds the guard
      // must check the definition published by the transaction it waited on.
      let queued!: Promise<string>;
      const progress = await db.begin(async (tx) => {
        const result = await upgradeDirectory(tx);
        const [publisher] = await tx`select pg_backend_pid() as pid`;
        let ready!: (pid: number) => void;
        const writer = new Promise<number>((resolve) => {
          ready = resolve;
        });
        queued = db.begin(async (waiting) => {
          ready((await waiting`select pg_backend_pid() as pid`)[0].pid);
          return requireGeneration(waiting, true);
        });
        const pid = await writer;
        for (let i = 0; i < 200; i++) {
          const [check] =
            await tx`select ${publisher.pid}::int=any(pg_blocking_pids(${pid}::int)) as blocked`;
          if (check.blocked) return result;
          await Bun.sleep(5);
        }
        throw Error("Writer did not queue on publication");
      });
      const writerStamp = await queued;
      expect(progress.heads).toBe(2);
      expect(await listing()).toEqual(before);
      const [done] =
        await db`select stamp,definition from index_state join index_build on slot=active`;
      expect(done.stamp).not.toBe(old.stamp);
      expect(done.definition).toBe(generation);
      expect(writerStamp).toBe(done.stamp);
      expect(
        (
          await db`select xmin::text as x from index_head where key='Practitioner/p'`
        )[0],
      ).toEqual(unrelated);
      expect((await engine.search(adminReader, path)).total).toBe(1);
      expect(
        (await engine.search({ ...adminReader, scopes: ["public"] }, path))
          .total,
      ).toBe(0);
      expect((await db.begin(upgradeDirectory)).upgraded).toBe(false);
      expect((await db`select stamp from index_state`)[0].stamp).toBe(
        done.stamp,
      );
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name);
      await admin.close();
    }
  },
  20000,
);
