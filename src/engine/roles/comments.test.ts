import { expect, test } from "bun:test";
import { withRuntimeRoles } from "./fixture";
import { seed } from "../store";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "issue comment policies require one live parent in the same audience and preserve sender and parent",
  async () => {
    await withRuntimeRoles(async (owner, reader, write) => {
      const task = (id: string) => ({
        resourceType: "Task",
        id,
        status: "requested",
        intent: "order",
      });
      const comment = {
        resourceType: "Communication",
        id: "note",
        status: "completed",
        sender: { reference: "Practitioner/actor" },
        partOf: [{ reference: "Task/one" }],
        payload: [{ contentString: "Initial" }],
      };
      await seed(
        owner,
        [task("one"), task("two"), comment].map((resource) => ({
          resource,
          scope: "restricted",
        }))
      );
      const denied = (work: Promise<unknown>) =>
        expect(work).rejects.toMatchObject({ errno: "42501" });
      await denied(
        reader`update resource set current_version=2 where key='Communication/note'`
      );
      await denied(
        write`update resource set current_version=2,deleted=true where key='Communication/note'`
      );
      for (const scope of ["public", "authority"]) {
        await denied(
          write.begin(async (tx) => {
            await tx`insert into resource(key,kind,scope,current_version) values ('Communication/other','Communication',${scope},1)`;
            await tx`insert into revision(key,version,scope,body) values ('Communication/other',1,${scope},${JSON.stringify(
              { ...comment, id: "other" }
            )})`;
          })
        );
      }
      for (const invalid of [
        { sender: { reference: "Practitioner/other" } },
        { partOf: [{ reference: "Task/two" }] },
        { partOf: [{ reference: "Task/one" }, { reference: "Task/two" }] },
        { partOf: [] },
      ]) {
        await denied(
          write.begin(async (tx) => {
            await tx`update resource set current_version=2 where key='Communication/note'`;
            await tx`insert into revision(key,version,scope,body) values ('Communication/note',2,'restricted',${JSON.stringify(
              { ...comment, ...invalid }
            )})`;
          })
        );
      }
      expect(
        (
          await owner`select current_version from resource where key='Communication/note'`
        )[0].current_version
      ).toBe(1);
    });
  }
);
