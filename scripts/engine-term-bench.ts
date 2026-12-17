// Compare projection maintenance alone. Both paths receive identical staged terms.
// This intentionally excludes extraction, revision writes, transport and commit.
import {replaceTerms} from "../src/engine/commit";
import { SQL } from "bun";
import assert from "node:assert/strict";
import { initialize, seed } from "../src/engine/store";
import { requireGeneration } from "../src/engine/generations";
const url = new URL(process.env.ENGINE_TEST_DB!);
assert.equal(url.hostname, "127.0.0.1");
const db = new SQL(url.href);
try {
  await initialize(db);
  await seed(
    db,
    [
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t",
          status: "requested",
          intent: "order",
        },
      },
    ],
    100,
  );
  await db.begin(async (tx) => {
    await requireGeneration(tx, true);
    await tx`create temporary table next_terms as select key,ordinal,code,value,system,scope,occurrence from term where false`;
    await tx`insert into next_terms(key,ordinal,code,value,scope)
    select 'Task/t',i,'label','label-'||i,'public' from generate_series(1,20)i`;
    await tx`insert into next_terms(key,ordinal,code,value,scope)
    select 'Task/t',0,'_text',string_agg(substr(md5(i::text),1,7),' ' order by i),'public' from generate_series(1,6000)i`;
    for (const body of [false, true]) {
      for (let pass = 0; pass < 4; pass++) {
        for (const diff of pass % 2 ? [true, false] : [false, true]) {
          let ms = 0,
            wal = 0;
          for (let i = 0; i < 24; i++) {
            await tx`update next_terms set value=(case when ordinal=0 then left(value,47999) else 'label-' end)||${String(i % 2)} where ordinal=${body ? 0 : 1}`;
            const staged=await tx`select * from next_terms order by ordinal`;
            const [before] =
              await tx`select pg_current_wal_insert_lsn()::text as lsn`;
            const start = performance.now();
            await replaceTerms(tx,"Task/t",staged,diff);
            ms += performance.now() - start;
            const [after] =
              await tx`select pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${before.lsn}::pg_lsn)::int as bytes`;
            wal += after.bytes;
            const [check] =
              await tx`with live as (select key,ordinal,code,value,system,scope,occurrence from term where key='Task/t') select count(*)::int as mismatch from ((table live except table next_terms) union all (table next_terms except table live)) d`;
            assert.equal(check.mismatch, 0);
          }
          console.log(
            JSON.stringify({ body, pass, diff, ms: ms / 24, wal: wal / 24 }),
          );
        }
      }
    }
  });
} finally {
  await db.close();
}
