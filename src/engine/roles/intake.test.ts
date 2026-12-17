import { expect, test } from "bun:test";
import { CS_KIND, EXT, trackerToBasic } from "../../model";
import { transaction } from "../commit";
import { seed } from "../store";
import { withRuntimeRoles } from "./fixture";

const tracker = trackerToBasic({
  id: "board", key: "EX", name: "Example", counter: 7, workflow: "flow", fieldSet: "fields",
});
const basic = (id: string, code: string) => ({
  resourceType: "Basic", id, code: { coding: [{ system: CS_KIND, code }] },
});
const counter = (resource: any) => resource.extension.find((x: any) => x.url === EXT.trackerCounter);
const denied = (work: Promise<unknown>) => expect(work).rejects.toMatchObject({ errno: "42501" });

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "intake grants no Basic creation, workflow edits, authority, deletion or revival",
  async () => {
    await withRuntimeRoles(async (owner, read, write) => {
      await seed(owner, [
        { scope: "public", resource: basic("flow", "workflow") },
        { scope: "public", resource: basic("fields", "field-set") },
        { scope: "public", resource: tracker },
        { scope: "authority", resource: { ...tracker, id: "protected" } },
        { scope: "public", resource: { ...tracker, id: "ambiguous", code: { coding: [
          ...tracker.code.coding, ...basic("flow","workflow").code.coding,
        ] } } },
        { scope: "public", resource: { ...tracker, id: "deleted" } },
      ]);
      await transaction(owner, { scope: "public", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Basic/deleted" } }],
      });
      for (const id of ["flow", "fields", "protected", "ambiguous", "deleted"]) {
        await denied(write`update resource set current_version=current_version+1 where key=${"Basic/" + id}`);
      }
      for (const query of [
        "insert into resource(key,kind,scope,current_version) values ('Basic/new','Basic','public',1)",
        "insert into resource(key,kind,scope,current_version) values ('Task/new','Task','authority',1)",
        "insert into resource(key,kind,scope,current_version) values ('Task/new','Task','public',2)",
        "delete from resource where key='Basic/board'",
        "update resource set current_version=2,deleted=true where key='Basic/board'",
        "update resource set current_version=3 where key='Basic/board'",
        "update resource set scope='public',current_version=2 where key='Basic/protected'",
        "insert into revision(key,scope,version,body) values ('Basic/board','public',2,'{}')",
      ]) await denied(write.unsafe(query));
      await denied(read`update resource set current_version=2 where key='Basic/board'`);

      // Simulate a detached revision that already satisfies the deferred FK.
      await owner`insert into revision(key,scope,version,body) values ('Basic/board','public',2,'{}')`;
      await denied(write`update resource set current_version=2 where key='Basic/board'`);
      expect((await owner`select current_version from resource where key='Basic/board'`)[0].current_version).toBe(1);
    });
  }, 15000
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "the workflow login can append only the exact next tracker image",
  async () => {
    await withRuntimeRoles(async (owner, _read, write) => {
      // The explicit upgrade is repeatable on the same dedicated installation.
      const sql = await Bun.file(import.meta.dir + "/workflow-intake.sql").text();
      await owner.begin(async tx => { await tx.unsafe(sql).simple(); });
      await seed(owner, [
        { scope: "public", resource: basic("flow", "workflow") },
        { scope: "public", resource: basic("fields", "field-set") },
        { scope: "restricted", resource: tracker },
      ]);
      const recorded = "2026-12-15T10:00:00.000Z";
      const prior = (await owner`select body from revision where key='Basic/board' and version=1`)[0].body;
      const next = JSON.parse(prior);
      next.meta = { ...next.meta, versionId: "2", lastUpdated: recorded };
      counter(next).valueInteger++;
      const appendImage = (body: string) => write.begin(async tx => {
        await tx`update resource set current_version=2 where key='Basic/board'`;
        await tx`insert into revision(key,scope,version,body,recorded)
          values ('Basic/board','restricted',2,${body},${recorded})`;
      });
      const other = (url: string) => next.extension.map((x: any) =>
        x.url === url ? { ...x, valueReference: { reference: "Basic/replacement" } } : x);
      for (const change of [
        { id: "wrong" },
        { resourceType: "Task" },
        { meta: { ...next.meta, profile: ["urn:alternate"] } },
        { meta: { ...next.meta, versionId: "3" } },
        { meta: { ...next.meta, lastUpdated: "2026-12-15T09:00:00.000Z" } },
        { code: basic("flow", "workflow").code },
        { identifier: [{ value: "ALT" }] },
        { extension: other(EXT.trackerWorkflow) },
        { extension: other(EXT.trackerFieldSet) },
        { extension: [...next.extension, counter(next)] },
        { extension: next.extension.filter((x: any) => x.url !== EXT.trackerCounter) },
        { extension: [...next.extension].reverse() },
      ]) await denied(appendImage(JSON.stringify({ ...next, ...change })));
      for (const value of ["6", "7", "9", "8.0", "8e0", '"8"', '8,"valueInteger":8']) {
        await denied(appendImage(JSON.stringify(next).replace('"valueInteger":8', '"valueInteger":' + value)));
      }
      expect((await owner`select count(*)::int as n from revision where key='Basic/board'`)[0].n).toBe(1);
      // A normal commit also exercises the projection and outbox policies.
      const result = await transaction(write, { scope: "restricted", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction", entry: [{
          resource: next, request: { method: "PUT", url: "Basic/board", ifMatch: 'W/"1"' },
        }],
      });
      expect(result.entry[0].response.location).toBe("Basic/board/_history/2");
      const versions = await owner`select body from revision where key='Basic/board' order by version`;
      expect(versions[0].body).toBe(prior);
      expect(counter(JSON.parse(versions[1].body)).valueInteger).toBe(8);
    });
  }, 15000
);
