import { SQL } from "bun";
import { test, expect } from "bun:test";
import { Engine, initialize, seed } from "./store";
import { transaction } from "./commit";

const url = process.env.ENGINE_TEST_DB;
const run = test.skipIf(!url);
const access = { actor: "reader", scopes: ["public"], epoch: "1" };
async function scenario(check: (db: SQL, reader: Engine) => Promise<void>) {
  const dsn = new URL(url!);
  dsn.pathname = "/history_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  await admin.unsafe("create database " + dsn.pathname.slice(1));
  await admin.close();
  const db = new SQL(dsn.href);
  try {
    await initialize(db);
    await check(db, new Engine(db, "http://localhost/fhir"));
  } finally {
    await db.close();
  }
}
const person = (id: string) => ({ resourceType: "Practitioner", id });
run(
  "an in-flight insert with an older timestamp cannot enter a history continuation",
  () =>
    scenario(async (db, reader) => {
      await seed(
        db,
        ["a", "c"].map((id) => ({ scope: "public", resource: person(id) }))
      );
      const first = await db.begin(async (tx) => {
        await tx`insert into resource(key,kind,scope,current_version) values ('Practitioner/b','Practitioner','public',1)`;
        await tx`insert into revision(key,version,body,recorded)
      select 'Practitioner/b',1,'{"resourceType":"Practitioner","id":"b","meta":{"versionId":"1"}}',recorded
      from revision where key='Practitioner/a'`;
        return reader.history(access, "_history?_count=1");
      });
      expect(first.total).toBe(2);
      const next = first.link.find((l) => l.relation === "next")!.url;
      const second = await reader.history(access, next);
      expect(second.total).toBe(2);
      expect(second.entry[0].resource.id).toBe("a");
      expect(second.link).toHaveLength(1);
      expect((await reader.history(access, "_history")).total).toBe(3);
      const update = await transaction(
        db,
        { actor: "writer", scope: "public" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: {
                method: "PUT",
                url: "Practitioner/c",
                ifMatch: 'W/"1"',
              },
              resource: person("c"),
            },
          ],
        }
      );
      const stamp = update.entry[0].resource.meta.lastUpdated;
      const changed = await reader.history(
        access,
        "_history?_since=" + encodeURIComponent(stamp)
      );
      expect(
        changed.entry.find(
          (e: any) => e.response.location === "Practitioner/c/_history/2"
        )?.response.lastModified
      ).toBe(stamp);
    })
);
run(
  "ownership is enforced even when loading revisions and terms directly",
  () =>
    scenario(async (db) => {
      await seed(db, [{ scope: "restricted", resource: person("closed") }]);
      await expect(
        db`insert into revision(key,version,scope) values ('Practitioner/closed',2,'public')`
      ).rejects.toThrow();
      await expect(db`insert into indexed_term(key,slot,ordinal,code,value,scope)
    select 'Practitioner/closed',active,101,'name','public','public' from index_state`).rejects.toThrow();
    })
);
const versions = process.env.ENGINE_HISTORY_SCALE === "1" ? 100003 : 2003;
run(
  `history traverses ${versions} versions without a retained match array`,
  () =>
    scenario(async (db, reader) => {
      await db.begin(async (tx) => {
        await tx`insert into resource(key,kind,scope,current_version) values ('Practitioner/edits','Practitioner','public',${versions})`;
        await tx`insert into revision(key,version,scope,body)
      select 'Practitioner/edits',n,'public','{"resourceType":"Practitioner","id":"edits","meta":{"versionId":"'||n||'"}}'
      from generate_series(1,${versions}::int) n`;
      });
      let path: string | undefined = "Practitioner/edits/_history?_count=1000";
      let expected = versions;
      while (path) {
        const page = await reader.history(access, path);
        expect(page.total).toBe(versions);
        for (const entry of page.entry)
          if (entry.resource.meta.versionId !== String(expected--))
            throw Error("History gap");
        path = page.link.find((l) => l.relation === "next")?.url;
      }
      expect(expected).toBe(0);
    }),
  30000
);
