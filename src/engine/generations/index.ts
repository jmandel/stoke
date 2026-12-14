import type { SQL, TransactionSQL } from "bun";
import { generation } from "../metadata";
import { projectPage } from "./project";
import { SearchError } from "../query";

export async function installGenerations(db: SQL) {
  const sql = await Bun.file(import.meta.dir + "/install.sql").text();
  const search = await Bun.file(import.meta.dir + "/../search/indexed.sql").text();
  await db.begin(async (tx) => {
    await tx.unsafe(sql).simple();
    await tx.unsafe(search).simple();
    await tx`update index_build set definition=${generation} where not exists (select from resource)`;
  });
}

// Readers use their repeatable snapshot. Writers hold the shared guard until
// commit so publication cannot overtake an in-flight mutation.
export async function requireGeneration(tx: TransactionSQL, write = false): Promise<string> {
  const [state] = write
    ? await tx`select stamp,definition,set_config('engine.slot',active::text,true)
       from index_state join index_build on slot=active for share of index_state`
    : await tx`select stamp,definition from index_state join index_build on slot=active`;
  if (state?.definition !== generation) throw new SearchError("Search index generation mismatch", 503);
  return state.stamp;
}

type Options = {
  batchSize?: number;
  onBatch?: (progress: {
    job: string;
    slot: string;
    through: string;
    processed: number;
  }) => Promise<void> | void;
};

export async function discardBuild(db: SQL, job: string) {
  await db.begin(async (tx) => {
    const [row] = await tx`select previous,building from index_state where job=${job} for update`;
    if (!row) throw Error("No matching index build");
    const slot = row.building;
    await tx`update index_state set building=null,job=null`;
    if (row.previous !== slot) await tx`delete from index_build where slot=${slot}`;
  });
}

async function start(db: SQL, rollback: boolean, job: string): Promise<string> {
  return db.begin(async (tx) => {
    const [state] = await tx`select previous,building from index_state for update`;
    if (state.building) throw Error("An index build is already running");
    let slot = state.previous;
    if (rollback) {
      const [prior] = await tx`select definition from index_build where slot=${slot}`;
      if (prior?.definition !== generation)
        throw Error("Previous index absent or incompatible with this extractor");
    } else {
      [{ slot }] = await tx`insert into index_build(definition) values (${generation}) returning slot`;
    }
    await tx`update index_state set building=${slot},job=${job}`;
    return slot;
  });
}

async function guard(tx: TransactionSQL, job: string, final: boolean) {
  await tx`set local row_security=off`;
  const [state] = final
    ? await tx`select job from index_state for update`
    : await tx`select job from index_state for share`;
  if (state?.job !== job) throw Error("Index build interrupted");
}

async function page(
  tx: TransactionSQL,
  slot: string,
  after: string,
  limit: number,
  phase: "stage" | "reconcile" | "tail"
) {
  // Compare every head including deleted resources. A revision number is
  // monotonic per key and cannot miss transactions committed out of order.
  const rows = await tx`select r.key,r.scope,r.current_version as version,r.deleted,v.body,h.version as projected
     from resource r join revision v on v.key=r.key and v.version=r.current_version
     left join index_head h on h.slot=${slot} and h.key=r.key
     where r.key>${after} and (not ${phase === "tail"} or h.version is distinct from r.current_version)
     order by r.key limit ${limit}`;
  if (rows.length) await projectPage(tx, slot, rows, phase === "stage" ? "stage" : "fill");
  return { last: rows.at(-1)?.key as string | undefined, count: rows.length };
}

async function switchIndex(db: SQL, rollback: boolean, { batchSize = 64, onBatch }: Options) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1024)
    throw Error("Invalid index batch size");
  const job = crypto.randomUUID();
  const slot = await start(db, rollback, job);
  try {
    // Verify in a separate pass over committed batches. This also catches
    // most concurrent changes without pausing writers.
    for (const phase of ["stage", "reconcile"] as const) {
      let after = "",
        processed = 0;
      for (;;) {
        const batch = await db.begin(async (tx) => {
          await guard(tx, job, false);
          return page(tx, slot, after, batchSize, phase);
        });
        if (!batch.last) break;
        after = batch.last;
        processed += batch.count;
        if (phase === "stage") await onBatch?.({ job, slot, through: after, processed });
      }
    }
    return await db.begin(async (tx) => {
      await guard(tx, job, true);
      let after = "";
      for (;;) {
        const batch = await page(tx, slot, after, batchSize, "tail");
        if (!batch.last) break;
        after = batch.last;
      }
      const [counts] = await tx`select
        (select count(*) from resource) as resources,
        (select count(*) from index_head where slot=${slot}) as heads,
        (select count(*) from indexed_term where slot=${slot}) as terms`;
      if (counts.resources !== counts.heads) throw Error("Missing index heads");
      await tx`update index_state set previous=active,active=building,building=null,job=null,stamp=gen_random_uuid()`;
      return { generation, heads: Number(counts.heads), terms: Number(counts.terms) };
    });
  } catch (error) {
    // An interrupted process leaves a named pending slot. Never clear
    // another job's slot if an operator already discarded this one.
    await discardBuild(db, job).catch(() => {});
    throw error;
  }
}

// Explicit sweep keeps bulk deletion off the publication path. PostgreSQL
// retains deleted row versions for old readers until their snapshots drain.
export async function pruneGenerations(db: SQL) {
  return db.begin(async (tx) => {
    await tx`select singleton from index_state for share`;
    return (
      await tx`delete from index_build where not exists (
      select from index_state where slot=active or slot=previous or slot=building
    ) returning slot`
    ).length;
  });
}

export function rebuildGeneration(db: SQL, options: Options = {}) {
  return switchIndex(db, false, options);
}
export function rollbackGeneration(db: SQL, options: Options = {}) {
  return switchIndex(db, true, options);
}
