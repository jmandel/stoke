import { installContent } from "./content";
import { temporalDDL, termDatesFunctionDDL } from "../search/temporal";
import type { SQL, TransactionSQL } from "bun";
import { generation, preCatalogGeneration, preCollectionGeneration, preCommunityGeneration } from "../metadata";
import { projectPage } from "./project";
import { foldAndAnalyze } from "./perf";
import { SearchError } from "../query";

export async function installGenerations(db: SQL) {
  const sql = await Bun.file(import.meta.dir + "/install.sql").text();
  const fold = await Bun.file(import.meta.dir + "/../search/fold-string.sql").text();
  const moves = await Bun.file(import.meta.dir + "/../access/space-move.sql").text();
  const members = await Bun.file(import.meta.dir + "/../access/members.sql").text();
  const textTerms = await Bun.file(import.meta.dir + "/../search/text-terms.sql").text();
  const textListing = await Bun.file(import.meta.dir + "/../search/text-list.sql").text();
  const textMonths = await Bun.file(import.meta.dir + "/../search/text-months.sql").text();
  const textHits = await Bun.file(import.meta.dir + "/../search/text-hits.sql").text();
  const headers = await Bun.file(import.meta.dir + "/../search/composition-header.sql").text();
  const compositionTerms = await Bun.file(import.meta.dir + "/../search/composition-terms.sql").text();
  const compositions = await Bun.file(import.meta.dir + "/../search/composition-list.sql").text();
  const listing = await Bun.file(import.meta.dir + "/../search/task-list.sql").text();
  const taskTerms = await Bun.file(import.meta.dir + "/../search/task-terms-view.sql").text();
  const discovery = await Bun.file(import.meta.dir + "/../search/task-discovery.sql").text();
  const batches = await Bun.file(import.meta.dir + "/../search/task-batches.sql").text();
  const counts = await Bun.file(import.meta.dir + "/../search/task-counts.sql").text();
  const countStats = await Bun.file(import.meta.dir + "/../search/task-count-stats.sql").text();
  const appointments = await Bun.file(import.meta.dir + "/../search/appointment-list.sql").text();
  const calendar = await Bun.file(import.meta.dir + "/../search/calendar.sql").text();
  const reference = await Bun.file(import.meta.dir + "/../search/reference.sql").text();
  const outline = await Bun.file(import.meta.dir + "/../search/outline.sql").text();
  const forms = await Bun.file(import.meta.dir + "/../search/forms.sql").text();
  const search = await Bun.file(import.meta.dir + "/../search/indexed.sql").text();
  await db.begin(async (tx) => {
    await tx.unsafe(sql).simple();
    await tx.unsafe(fold).simple();
    await tx.unsafe(temporalDDL).simple();
    await tx.unsafe(listing + "\n" + taskTerms).simple();
    await tx`insert into task_listing (
      slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
      summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
      identifier_min,identifier_max,workgroups,specifications,spaces,updated_at
    ) select slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
      summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
      identifier_min,identifier_max,workgroups,specifications,spaces,updated_at from task_terms`;
    await tx.unsafe(discovery).simple();
    await tx.unsafe(batches).simple();
    await tx.unsafe(counts).simple();
    await tx.unsafe(countStats).simple();
    await tx.unsafe(compositionTerms + "\n" + compositions).simple();
    await tx.unsafe(headers).simple();
    await tx.unsafe(search).simple();
    await installContent(tx);
    await tx.unsafe(reference).simple();
    await tx.unsafe(calendar).simple();
    await tx.unsafe(appointments).simple();
    await tx.unsafe(outline).simple();
    await tx.unsafe(forms).simple();
    await tx.unsafe(textTerms).simple();
    await tx.unsafe(textListing).simple();
    await tx.unsafe(textMonths).simple();
    await tx.unsafe(textHits).simple();
    await tx.unsafe(members).simple();
    await tx.unsafe(moves).simple();
    await tx`update index_build set definition=${generation} where not exists (select from resource)`;
  });
}

// Readers use their repeatable snapshot. Writers hold the shared guard until
// commit so publication cannot overtake an in-flight mutation.
export function requireGeneration(tx: TransactionSQL, write?: boolean): Promise<string>;
export function requireGeneration(db: SQL): Promise<string>;
export async function requireGeneration(tx: SQL, write = false): Promise<string> {
  // A READ COMMITTED writer can wait behind a same-slot migration.
  // Read the joined definition in a fresh statement after taking the
  // guard. The simple protocol sends both statements in one round trip.
  const [state] = write
    ? (await tx.unsafe(`select active from index_state for share;
        select stamp,definition,set_config('engine.slot',active::text,true)
        from index_state join index_build on slot=active`).simple())[1]
    : await tx`select stamp,definition from index_state join index_build on slot=active`;
  if (state?.definition !== generation) throw new SearchError("Search index generation mismatch", 503);
  return state.stamp;
}

type Progress = {
  job: string;
  slot: string;
  through: string;
  processed: number;
};
type Options = {
  batchSize?: number;
  onBatch?: (progress: Progress) => Promise<void> | void;
  onReconcile?: (progress: Progress) => Promise<void> | void;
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

// Refresh term_dates() before staging a generation that can emit Period
// intervals ("start/end", "start/", "/end") so date_low/date_high triggers
// accept interval values without rewriting existing primitive date rows.
export async function refreshTermDates(tx: TransactionSQL) {
  const [term] = await tx`select to_regclass('public.indexed_term') is not null as present`;
  if (!term.present) return;
  await tx.unsafe(termDatesFunctionDDL).simple();
}

// A new extractor can change which terms feed the Task projection. Refresh
// the view before the first new head is staged. Replacing it after the build
// would leave the new slot's listing and grouped counts stale.
export async function refreshTaskTermsView(tx: TransactionSQL) {
  const [listing] = await tx`select to_regclass('public.task_listing') is not null as present`;
  if (!listing.present) return;
  const view = await Bun.file(import.meta.dir + "/../search/task-terms-view.sql").text();
  await tx.unsafe(view).simple();
}

const catalogSources: readonly string[] = [preCatalogGeneration, preCommunityGeneration, preCollectionGeneration];

async function start(db: SQL, rollback: boolean, job: string, sources?: readonly string[]): Promise<string> {
  return db.begin(async (tx) => {
    const [state] = await tx`select active,previous,building from index_state for update`;
    if (state.building) throw Error("An index build is already running");
    let slot = state.previous;
    if (rollback) {
      const [prior] = await tx`select definition from index_build where slot=${slot}`;
      if (prior?.definition !== generation)
        throw Error("Previous index absent or incompatible with this extractor");
    } else {
      const [current] = await tx`select definition from index_build where slot=${state.active}`;
      if (sources && !sources.includes(current.definition))
        throw Error("Unexpected source index generation. Check the active build before rebuilding.");
      if (current.definition !== generation) {
        await refreshTermDates(tx);
        await refreshTaskTermsView(tx);
        await installContent(tx);
      }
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
  // The verified pass counts each head once. Writers only update the active
  // slot. After taking the exclusive guard, replace the contribution of each
  // late change, including tombstones and inserts behind the scan frontier.
  let terms = 0;
  if (rows.length) {
    if (phase === "tail") {
      const [old] = await tx`select count(*) as n from indexed_term
        where slot=${slot} and key in ${tx(rows.map((r: { key: string }) => r.key))}`;
      terms -= Number(old.n);
    }
    terms += await projectPage(tx, slot, rows, phase === "stage" ? "stage" : "fill");
  }
  return { last: rows.at(-1)?.key as string | undefined, count: rows.length, terms };
}

// Take over only a named, compatible catalog upgrade. Rotating the job under
// the guard lock fences the old worker, including its cleanup path.
async function claimCatalog(db: SQL, interrupted: string, job: string, sources?: readonly string[]) {
  return db.begin(async (tx) => {
    const [state] = await tx`select active,previous,building,job from index_state for update`;
    if (!interrupted || state.job !== interrupted || !state.building ||
        state.building === state.active || state.building === state.previous)
      throw Error("No matching interrupted catalog upgrade");
    const [current] = await tx`select definition from index_build where slot=${state.active}`;
    const [pending] = await tx`select definition from index_build where slot=${state.building}`;
    if (!sources?.includes(current?.definition) || pending?.definition !== generation)
      throw Error("Incompatible catalog upgrade");
    await tx`update index_state set job=${job}`;
    const [last] = await tx`select key from index_head where slot=${state.building} order by key desc limit 1`;
    return { slot: state.building as string, through: (last?.key ?? "") as string };
  });
}

async function switchIndex(db: SQL, rollback: boolean, { batchSize = 64, onBatch, onReconcile }: Options, sources?: readonly string[], interrupted?: string) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1024)
    throw Error("Invalid index batch size");
  const job = crypto.randomUUID();
  const { slot, through } = interrupted === undefined
    ? { slot: await start(db, rollback, job, sources), through: "" }
    : await claimCatalog(db, interrupted, job, sources);
  try {
    // Verify in a separate pass over committed batches. This also catches
    // most concurrent changes without pausing writers.
    let verifiedTerms = 0;
    for (const phase of ["stage", "reconcile"] as const) {
      // A high key is just a staging hint. Reconcile from the beginning
      // to fill holes, check committed terms and catch intervening writes.
      let after = phase === "stage" ? through : "",
        processed = 0;
      for (;;) {
        const batch = await db.begin(async (tx) => {
          await guard(tx, job, false);
          return page(tx, slot, after, batchSize, phase);
        });
        if (!batch.last) break;
        after = batch.last;
        processed += batch.count;
        if (phase === "reconcile") verifiedTerms += batch.terms;
        const notify = phase === "stage" ? onBatch : onReconcile;
        await notify?.({ job, slot, through: after, processed });
      }
    }
    return await db.begin(async (tx) => {
      await guard(tx, job, true);
      let terms = verifiedTerms;
      let after = "";
      for (;;) {
        const batch = await page(tx, slot, after, batchSize, "tail");
        if (!batch.last) break;
        after = batch.last;
        terms += batch.terms;
      }
      const [counts] = await tx`select
        (select count(*) from resource) as resources,
        (select count(*) from index_head where slot=${slot}) as heads`;
      if (counts.resources !== counts.heads) throw Error("Missing index heads");
      await tx`update index_state set previous=active,active=building,building=null,job=null,stamp=gen_random_uuid()`;
      await foldAndAnalyze(tx);
      return { generation, heads: Number(counts.heads), terms };
    });
  } catch (error) {
    // An interrupted process leaves a named pending slot. Never clear
    // another job's slot if an operator already discarded this one.
    // Retain a resumed checkpoint on failure for inspection or another try.
    if (interrupted === undefined) await discardBuild(db, job).catch(() => {});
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

// Full staged rebuild and catch-up. Generation 15 can also be upgraded
// using the offline collection-specific path in collections.ts.
export async function upgradeCatalog(db: SQL, options: Options = {}) {
  const [state] = await db`select definition,building from index_state join index_build on slot=active`;
  if (!state.building && state.definition === generation) return null;
  // Check the source again under the same lock that reserves the new slot.
  return switchIndex(db, false, options, catalogSources);
}

export function rebuildGeneration(db: SQL, options: Options = {}) {
  return switchIndex(db, false, options);
}
export function rollbackGeneration(db: SQL, options: Options = {}) {
  return switchIndex(db, true, options);
}

// Explicit operator action. Progress counts only the newly scanned suffix.
export function resumeCatalog(db: SQL, interruptedJob: string, options: Options = {}) {
  if (!interruptedJob) throw Error("Expected an interrupted catalog job");
  return switchIndex(db, false, options, catalogSources, interruptedJob);
}
