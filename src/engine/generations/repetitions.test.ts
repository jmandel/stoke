import { SQL } from "bun";
import { expect, test } from "bun:test";
import { verifyIndex } from "../archive";
import { transaction } from "../commit";
import { generation, preRepeatGeneration } from "../metadata";
import { Engine, initialize, seed } from "../store";
import { upgradeRepetitions } from "./repetitions";

const dsn = process.env.ENGINE_TEST_DB;
test.skipIf(!dsn)(
  "same-repetition matches survive a generation upgrade, edits and authorization",
  async () => {
    const name = "repetitions_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(dsn!);
    await admin.unsafe("create database " + name);
    const url = new URL(dsn!);
    url.pathname = "/" + name;
    const db = new SQL(url.href);
    try {
      await initialize(db);
      const concept = (code: string) => ({ coding: [{ system: "urn:class", code }] });
      const item = (code: string, value: boolean) => ({
        code: concept(code),
        valueBoolean: value,
        exclude: false,
      });
      const group = (id: string, characteristic: any[]) => ({
        resourceType: "Group",
        type: "practitioner",
        id,
        actual: false,
        ...(characteristic.length ? { characteristic } : {}),
      });
      const features = [
        item("eligible", false),
        { code: concept("size"), valueQuantity: { value: 10 }, exclude: false },
        item("other", true),
        { code: concept("role"), valueCodeableConcept: concept("red,$|"), exclude: false },
        {
          code: concept("prefix"),
          valueCodeableConcept: { coding: [{ system: "urn:test" }] },
          exclude: false,
        },
      ];
      const doc = (id: string, swapped: boolean) => ({
        resourceType: "DocumentReference",
        id,
        status: "current",
        content: [{ attachment: { url: "urn:file" } }],
        relatesTo: [
          { code: "replaces", target: { reference: "DocumentReference/" + (swapped ? "one" : "two") } },
          { code: "appends", target: { reference: "DocumentReference/" + (swapped ? "two" : "one") } },
        ],
      });
      await seed(db, [
        { resource: group("split", features), scope: "public" },
        { resource: group("both", [...features, item("eligible", true)]), scope: "public" },
        { resource: group("secret", [item("eligible", true)]), scope: "private" },
        { resource: group("untouched", []), scope: "public" },
        { resource: doc("combined", true), scope: "public" },
        { resource: doc("separate", false), scope: "public" },
        { resource: doc("hidden", true), scope: "private" },
      ]);
      const engine = new Engine(db, "http://localhost/fhir");
      const visible = { actor: "reader", epoch: "1", scopes: ["public"] };
      const privileged = { ...visible, scopes: ["public", "private"] };
      async function matches(type: string, params: Record<string, string>, grant = visible) {
        const response = await engine.search(
          grant,
          type + "?" + new URLSearchParams({ ...params, _sort: "_id", _total: "accurate" })
        );
        const ids = (response.entry ?? []).map((e: any) => e.resource.id);
        expect(response.total).toBe(ids.length);
        return ids;
      }
      const composite = (value: string) => matches("Group", { "characteristic-value": value });
      const filter = (value: string) => matches("Group", { _filter: value });
      const correlated = "characteristic[code eq eligible].value eq true";
      // Simulate an old slot without the new component postings. A failed
      // projection must restore the old digest, publication stamp and rows.
      await db`delete from indexed_term where code in ('@repeat','characteristic','value','relatesto','relation')`;
      await db`update index_build set definition=${preRepeatGeneration}`;
      const [before] = await db`select active,stamp from index_state`;
      await expect(filter(correlated)).rejects.toMatchObject({ status: 503 });
      await db`alter table indexed_term add constraint interrupted check (code <> 'relatesto')`;
      await expect(db.begin(upgradeRepetitions)).rejects.toMatchObject({ errno: "23514" });
      expect(await db`select active,stamp from index_state`).toEqual([before]);
      expect(await db`select from term where code='@repeat'`).toHaveLength(0);
      await db`alter table indexed_term drop constraint interrupted`;
      await expect(db.begin("isolation level repeatable read", upgradeRepetitions)).rejects.toThrow(
        "READ COMMITTED"
      );
      // Simulate a generation 11 writer adding the first characteristic to
      // a Group after preflight has marked its previous revision unchanged.
      let migration!: Promise<{ heads: number; terms: number }>;
      await db.begin(async (writer) => {
        await writer`lock table write_gate in row exclusive mode`;
        migration = db.begin(upgradeRepetitions);
        for (let i = 0; ; i++) {
          const waiting = await writer`select from pg_locks where relation='write_gate'::regclass
          and mode='ShareLock' and not granted`;
          if (waiting.length) break;
          if (i === 200) throw Error("Migration never reached the write gate");
          await Bun.sleep(5);
        }
        const edited = {
          ...group("untouched", [item("late", true)]),
          meta: { versionId: "2", lastUpdated: new Date().toISOString() },
        };
        await writer`update resource set current_version=2 where key='Group/untouched'`;
        await writer`insert into revision(key,scope,version,body) values ('Group/untouched','public',2,${JSON.stringify(
          edited
        )})`;
      });
      const progress = await migration;
      expect(progress.heads).toBe(7);
      expect(await composite("late$true")).toEqual(["untouched"]);
      const [after] =
        await db`select active, stamp, definition from index_state join index_build on active=slot`;
      expect(after.active).toBe(before.active);
      expect(after.stamp).not.toBe(before.stamp);
      expect(after.definition).toBe(generation);
      expect(await db.begin(upgradeRepetitions)).toEqual({ heads: 0, terms: 0 });
      await verifyIndex(db);
      expect(await matches("Group", { characteristic: "eligible", value: "true" })).toEqual([
        "both",
        "split",
      ]);
      expect(await composite("urn:class|eligible$true")).toEqual(["both"]);
      expect(await composite("eligible$true,eligible$false")).toEqual(["both", "split"]);
      expect(await composite("role$urn:class|red\\,\\$\\|")).toEqual(["both", "split"]);
      expect(await composite("prefix$urn:test|")).toEqual(["both", "split"]);
      expect(await composite("eligible$urn:test|")).toEqual([]);
      expect(await filter(correlated)).toEqual(["both"]);
      expect(await matches("Group", { _filter: correlated }, privileged)).toEqual(["both", "secret"]);
      expect(await filter("characteristic[code eq size].value pr false")).toEqual([
        "both",
        "split",
        "untouched",
      ]);
      expect(await filter("characteristic[code eq size and value pr false].code eq size")).toEqual([
        "both",
        "split",
      ]);
      expect(
        await filter("characteristic[not (code eq other) and code eq eligible].value exact true")
      ).toEqual(["both"]);
      expect(await filter("characteristic[code eq prefix].value pr true")).toEqual(["both", "split"]);
      expect(await filter("characteristic[code eq eligible].value eq urn:test|")).toEqual([]);
      for (const bad of ["a", "a$", "$b", "a$b$c", "a$b,c", "a$bad\\z"])
        await expect(composite(bad)).rejects.toMatchObject({ status: 400 });
      for (const bad of [
        "characteristic[unknown eq x].value eq true",
        "characteristic[code eq x].type eq practitioner",
        "characteristic[code eq x].value gt 1",
        "characteristic:Group[code eq x].value eq true",
      ])
        await expect(filter(bad)).rejects.toMatchObject({ status: 400 });
      const related = { _filter: "relatesTo[code eq replaces].target re DocumentReference/one" };
      expect(
        await matches("DocumentReference", { relation: "replaces", relatesto: "DocumentReference/one" })
      ).toEqual(["combined", "separate"]);
      expect(await matches("DocumentReference", related)).toEqual(["combined"]);
      expect(await matches("DocumentReference", related, privileged)).toEqual(["combined", "hidden"]);
      const write = (method: string, version: number) =>
        transaction(
          db,
          { scope: "public", actor: "editor" },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              {
                request: { method, url: "Group/split", ifMatch: 'W/"' + version + '"' },
                ...(method === "PUT" ? { resource: group("split", [item("eligible", true)]) } : {}),
              },
            ],
          }
        );
      await write("PUT", 1);
      expect(await filter(correlated)).toEqual(["both", "split"]);
      expect(await composite("eligible$false")).toEqual(["both"]);
      await write("DELETE", 2);
      expect(await composite("eligible$true")).toEqual(["both"]);
      await verifyIndex(db);
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name);
      await admin.close();
    }
  }
);
