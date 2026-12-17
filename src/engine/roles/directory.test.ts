import { expect, test } from "bun:test";
import { directoryScope } from "../../community/account";
import { stage } from "../access/stage";
import { registerConsumer } from "../events";
import { requireGeneration } from "../generations";
import { Engine } from "../store";
import { installDirectoryScope } from "./directory";
import { withRuntimeRoles } from "./fixture";

for (const upgrade of [false, true]) {
  test.skipIf(!process.env.ENGINE_TEST_DB)("directory isolation on " + (upgrade ? "upgraded" : "fresh") + " PG16", async () => {
    await withRuntimeRoles(async (owner, read, write) => {
      const consumer = { actor: "reader", kinds: ["Practitioner"] };
      await registerConsumer(owner, { ...consumer, id: "live" });
      if (upgrade) {
        // Ensure installation replaces the existing policy on an initialized DB.
        await owner`alter policy visible on resource using (false)`;
      }
      await owner.begin("isolation level serializable", async tx => {
        await requireGeneration(tx, true);
        if (upgrade) await installDirectoryScope(tx);
        for (const scope of ["public", directoryScope]) {
          await stage(tx, {
            resourceType: "Practitioner", id: scope, active: false,
            name: [{ text: "Committee participant" }],
            text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Committee participant</div>' },
          }, scope);
          await tx`insert into receipt values (${scope + ":entry"},'digest','{}')`;
        }
      });
      await registerConsumer(owner, { ...consumer, id: "replay" }, true);
      const visible = "Practitioner/public";
      expect(await owner`select key from outbox`).toHaveLength(2);
      expect(await owner`select consumer,key from event_delivery order by consumer`)
        .toEqual([{ consumer: "live", key: visible }, { consumer: "replay", key: visible }]);
      expect(await write`select operation from receipt`).toEqual([{ operation: "public:entry" }]);
      expect(await write`select key from resource where scope=${directoryScope}`).toHaveLength(0);
      const access = { actor: "reader", epoch: "one", scopes: ["public", directoryScope] };
      await read.begin(async tx => {
        await tx`set local role engine_reader`;
        await tx`select set_config('engine.access',${JSON.stringify(access)},true)`;
        for (const rows of [
          await tx`select key from resource`,
          await tx`select key from revision`,
          await tx`select distinct key from term`,
          await tx`select narrative_keys('_text','committee',false,'Practitioner') as key`,
        ]) expect(rows).toEqual([{ key: visible }]);
      });
      const engine = new Engine(read, "http://localhost/fhir");
      expect((await engine.search(access, "Practitioner")).total).toBe(1);
      await expect(engine.read(access, "Practitioner/" + directoryScope)).rejects.toMatchObject({ status: 404 });
      // All indexed access paths must carry the same scope boundary.
      const stale = await owner`select tablename from pg_policies where schemaname='public'
        and policyname in ('visible','no_contacts','workflow_receipts')
        and position(${directoryScope} in qual)=0`;
      expect(stale).toHaveLength(0);
      const functions = await owner`select proname from pg_proc where pronamespace='public'::regnamespace
        and proname in ('queue_event','install_visibility','title_hits','narrative_keys','issue_context_keys','text_hits','content_keys')
        and (prosecdef or proname='install_visibility')
        and position(${directoryScope} in pg_get_functiondef(oid))>0`;
      expect(functions).toHaveLength(7);
      expect((await owner`select definition from pg_views where schemaname='public' and viewname='task_counts'`)[0].definition)
        .toContain(directoryScope);
    });
  });
}
