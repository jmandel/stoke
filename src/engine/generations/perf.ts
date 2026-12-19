import type { SQL, TransactionSQL } from "bun";
import {
  batchedBackfill,
  createIndexConcurrently,
  createTelemetry,
  DEFAULT_BATCH_SIZE,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_YIELD_MS,
  dropIndexConcurrently,
  withLockTimeoutRetry,
  type LockRetryOptions,
  type LockRetryTelemetry,
} from "./online";

const ANALYZE_TABLES = [
  "resource",
  "revision",
  "index_head",
  "indexed_term",
  "task_listing",
  "appointment_listing",
  "composition_listing",
  "composition_header",
  "text_listing",
  "task_count_delta",
  "current_reference",
  "resource_owner_task",
  "attachment_blob",
] as const;

const DEAD_INDEXES = [
  "resource_owner_task_owner",
  "task_facet_values",
  "task_facet_overflow",
] as const;

const MANAGED_INDEXES = [
  "outline_by_space",
  "structured_pages_term",
  "collection_response_term",
  "resource_scope_nonpublic",
  "task_all_modified",
  "task_all_updated",
] as const;

async function sliceSql(relPath: string, startMarker: string, endMarker?: string) {
  const sql = await Bun.file(import.meta.dir + "/" + relPath).text();
  const start = sql.indexOf(startMarker);
  const end = endMarker ? sql.indexOf(endMarker, start) : sql.length;
  if (start < 0 || end <= start) throw Error(`Missing SQL section ${startMarker} in ${relPath}`);
  return sql.slice(start, end);
}

/**
 * Compact `task_count_delta` (if installed) and `ANALYZE` all installed core and
 * derived engine tables so planner statistics stay accurate after bulk loads,
 * restores, generation switches, or migrations.
 */
export async function foldAndAnalyze(db: SQL | TransactionSQL) {
  const [hasFold] = await db`select to_regprocedure('public.fold_task_counts()') is not null as present`;
  if (hasFold?.present) await db`select public.fold_task_counts()`;
  const present = await db`select relname from pg_class
    where relnamespace='public'::regnamespace
      and relkind='r'
      and relname=any(${[...ANALYZE_TABLES]}::text[])`;
  if (present.length) {
    const list = present.map((r: { relname: string }) => `public.${r.relname}`).join(", ");
    await db.unsafe(`analyze ${list}`).simple();
  }
}

/**
 * Online-safe `fold_task_counts()` + per-table `ANALYZE`: compacts `task_count_delta`
 * inside a short `lock_timeout`-guarded transaction and runs `ANALYZE` outside any
 * transaction block so concurrent writers are never stalled.
 */
export async function foldAndAnalyzeOnline(db: SQL, opts: LockRetryOptions = {}) {
  const [hasFold] = await db`select to_regprocedure('public.fold_task_counts()') is not null as present`;
  if (hasFold?.present) {
    await withLockTimeoutRetry(
      db,
      async (tx) => {
        await tx`set local row_security=off`;
        await tx`select pg_advisory_xact_lock(1937010544, 1)`;
        await tx`select public.fold_task_counts()`;
      },
      opts,
    );
  }
  const present = await db`select relname from pg_class
    where relnamespace='public'::regnamespace
      and relkind='r'
      and relname=any(${[...ANALYZE_TABLES]}::text[])
    order by relname`;
  for (const row of present as { relname: string }[]) {
    await db.unsafe(`analyze public.${row.relname}`);
  }
}

export type PerfUpgradeReport = {
  changed: boolean;
  needsOutlineCovering: boolean;
  needsStructuredPagesTerm: boolean;
  needsCollectionResponseTerm: boolean;
  needsResourceScopeNonpublic: boolean;
  needsTaskAllModified: boolean;
  needsTaskUpdatedColumn: boolean;
  needsTaskUpdatedBackfill: boolean;
  needsTaskAllUpdated: boolean;
  deadIndexesPresent: string[];
  invalidIndexesPresent: string[];
  taskCountDeltaRows: number;
  staleAnalyzeTables: string[];
  backfilledUpdatedAt: number;
  backfillBatches: number;
  lockRetries: number;
  invalidIndexesCleaned: number;
  online: boolean;
};

export interface OnlinePerfUpgradeOptions extends LockRetryOptions {
  /** Number of `task_listing` rows to backfill per transaction (default: 5000). */
  batchSize?: number;
  /** Inter-batch sleep in milliseconds to yield locks & IO (default: 10). */
  yieldMs?: number;
  /** Optional progress callback for batched backfill. */
  onBackfillBatch?: (progress: { batch: number; batchUpdated: number; totalUpdated: number }) => void | Promise<void>;
}

async function inspectPerfState(tx: SQL | TransactionSQL) {
  const indexRows = await tx`
    select
      c.relname as name,
      i.indisvalid as valid,
      i.indisready as ready,
      pg_get_indexdef(c.oid) as def
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_index i on i.indexrelid = c.oid
    where n.nspname = 'public'
      and c.relkind = 'i'
      and c.relname = any(${[...MANAGED_INDEXES, ...DEAD_INDEXES]}::text[])
    order by c.relname
  `;
  const byName = new Map<string, { valid: boolean; ready: boolean; def: string }>();
  for (const r of indexRows as { name: string; valid: boolean; ready: boolean; def: string }[]) {
    byName.set(r.name, { valid: Boolean(r.valid), ready: Boolean(r.ready), def: String(r.def) });
  }
  const isValidIndex = (name: string) => {
    const idx = byName.get(name);
    return Boolean(idx && idx.valid && idx.ready);
  };

  const invalidIndexesPresent = [...MANAGED_INDEXES].filter((name) => {
    const idx = byName.get(name);
    return Boolean(idx && (!idx.valid || !idx.ready));
  });

  const hasIndexedTerm = (await tx`select to_regclass('public.indexed_term') is not null as present`)[0].present;
  const outline = byName.get("outline_by_space");
  const needsOutlineCovering =
    Boolean(hasIndexedTerm) &&
    (!outline || !outline.valid || !outline.ready || !outline.def.includes("INCLUDE (scope, value)"));
  const needsStructuredPagesTerm = Boolean(hasIndexedTerm) && !isValidIndex("structured_pages_term");
  const needsCollectionResponseTerm = Boolean(hasIndexedTerm) && !isValidIndex("collection_response_term");

  const needsResourceScopeNonpublic = !isValidIndex("resource_scope_nonpublic");

  const [hasTaskListing] = await tx`select to_regclass('public.task_listing') is not null as present`;
  const needsTaskAllModified = Boolean(hasTaskListing.present) && !isValidIndex("task_all_modified");

  const [hasUpdatedCol] = await tx`select exists(
    select from pg_attribute where attrelid=to_regclass('public.task_listing')
      and attname='updated_at' and not attisdropped
  ) as present`;
  const needsTaskUpdatedColumn = Boolean(hasTaskListing.present) && !hasUpdatedCol.present;

  let needsTaskUpdatedBackfill = needsTaskUpdatedColumn;
  if (hasTaskListing.present && hasUpdatedCol.present) {
    const [missingUpdated] = await tx`
      select exists (
        select 1
        from public.task_listing l
        join public.revision v on v.key = l.key and v.version = l.version
        where l.updated_at is null
      ) as present
    `;
    needsTaskUpdatedBackfill = Boolean(missingUpdated?.present);
  }

  const needsTaskAllUpdated = Boolean(hasTaskListing.present) && !isValidIndex("task_all_updated");

  const deadIndexesPresent = [...DEAD_INDEXES].filter((name) => byName.has(name)).sort();

  const [hasDelta] = await tx`select to_regclass('public.task_count_delta') is not null as present`;
  const taskCountDeltaRows = hasDelta.present
    ? Number((await tx`select count(*)::bigint as n from public.task_count_delta`)[0].n)
    : 0;

  const staleRows = await tx`select relname from pg_stat_user_tables
    where schemaname='public' and relname=any(${[...ANALYZE_TABLES]}::text[])
      and last_analyze is null and last_autoanalyze is null
    order by relname`;
  const staleAnalyzeTables = staleRows.map((r: { relname: string }) => r.relname);

  return {
    hasTaskListing: Boolean(hasTaskListing.present),
    needsOutlineCovering,
    needsStructuredPagesTerm,
    needsCollectionResponseTerm,
    needsResourceScopeNonpublic,
    needsTaskAllModified,
    needsTaskUpdatedColumn,
    needsTaskUpdatedBackfill,
    needsTaskAllUpdated,
    deadIndexesPresent,
    invalidIndexesPresent,
    taskCountDeltaRows,
    staleAnalyzeTables,
  };
}

/**
 * Read-only check for Gen-20 performance schema/index/backfill status.
 */
export async function checkPerfUpgrade(db: SQL): Promise<PerfUpgradeReport> {
  return db.begin("isolation level repeatable read read only", async (tx) => {
    await tx`set local row_security=off`;
    const st = await inspectPerfState(tx);
    return {
      changed: false,
      needsOutlineCovering: st.needsOutlineCovering,
      needsStructuredPagesTerm: st.needsStructuredPagesTerm,
      needsCollectionResponseTerm: st.needsCollectionResponseTerm,
      needsResourceScopeNonpublic: st.needsResourceScopeNonpublic,
      needsTaskAllModified: st.needsTaskAllModified,
      needsTaskUpdatedColumn: st.needsTaskUpdatedColumn,
      needsTaskUpdatedBackfill: st.needsTaskUpdatedBackfill,
      needsTaskAllUpdated: st.needsTaskAllUpdated,
      deadIndexesPresent: st.deadIndexesPresent,
      invalidIndexesPresent: st.invalidIndexesPresent,
      taskCountDeltaRows: st.taskCountDeltaRows,
      staleAnalyzeTables: st.staleAnalyzeTables,
      backfilledUpdatedAt: 0,
      backfillBatches: 0,
      lockRetries: 0,
      invalidIndexesCleaned: 0,
      online: true,
    };
  });
}

async function backfillTaskUpdatedAtBatched(
  db: SQL,
  opts: OnlinePerfUpgradeOptions & { telemetry: LockRetryTelemetry },
): Promise<{ totalUpdated: number; batches: number }> {
  const batchSize = Math.max(1, Math.floor(opts.batchSize ?? DEFAULT_BATCH_SIZE));
  const yieldMs = Math.max(0, Math.floor(opts.yieldMs ?? DEFAULT_YIELD_MS));
  let totalUpdated = 0;
  let totalBatches = 0;

  // Run a keyset-paginated sweep over `task_listing WHERE updated_at IS NULL` using
  // `FOR UPDATE SKIP LOCKED` so concurrent live Task writers never deadlock or stall.
  // If any row was momentarily locked by a live writer, do a quick follow-up sweep.
  for (let sweep = 0; sweep < 4; sweep++) {
    let skippedInSweep = 0;
    const res = await batchedBackfill<{ slot: string | null; key: string }>(db, {
      ...opts,
      batchSize,
      yieldMs,
      initialCursor: { slot: null, key: "" },
      onBatch: opts.onBackfillBatch
        ? (p) =>
            opts.onBackfillBatch!({
              batch: totalBatches + p.batch,
              batchUpdated: p.batchUpdated,
              totalUpdated: totalUpdated + p.totalUpdated,
            })
        : undefined,
      runBatch: async (tx, cursor, limit) => {
        const [step] = await tx`
          with candidate_keys as (
            select l.slot, l.key
            from public.task_listing l
            where l.updated_at is null
              and (
                ${cursor.slot}::uuid is null
                or (l.slot, l.key) > (${cursor.slot}::uuid, ${cursor.key}::text collate "C")
              )
            order by l.slot, l.key
            limit ${limit}
          ),
          locked as (
            select l.slot, l.key, l.version
            from public.task_listing l
            join candidate_keys c on c.slot = l.slot and c.key = l.key
            where l.updated_at is null
            order by l.slot, l.key
            for update of l skip locked
          ),
          upd as (
            update public.task_listing l
            set updated_at = v.recorded
            from locked k
            join public.revision v
              on v.key = k.key and v.version = k.version
            where l.slot = k.slot and l.key = k.key and l.updated_at is null
            returning l.key
          )
          select
            (select count(*)::int from candidate_keys) as scanned,
            (select count(*)::int from locked) as locked_count,
            (select count(*)::int from upd) as updated_count,
            (select slot::text from candidate_keys order by slot desc, key desc limit 1) as last_slot,
            (select key from candidate_keys order by slot desc, key desc limit 1) as last_key
        `;
        const scanned = Number(step?.scanned ?? 0);
        const lockedCount = Number(step?.locked_count ?? 0);
        const updated = Number(step?.updated_count ?? 0);
        if (lockedCount < scanned) skippedInSweep += scanned - lockedCount;
        const done = scanned < limit || !step?.last_slot;
        return {
          updated,
          nextCursor: {
            slot: step?.last_slot ? String(step.last_slot) : cursor.slot,
            key: step?.last_key ? String(step.last_key) : cursor.key,
          },
          done,
        };
      },
    });
    totalUpdated += res.totalUpdated;
    totalBatches += res.batches;
    if (skippedInSweep === 0) break;
    if (yieldMs > 0) await Bun.sleep(Math.max(yieldMs, 25));
  }

  return { totalUpdated, batches: totalBatches };
}

/**
 * Zero-downtime online Gen-20 performance schema/index migration for live PostgreSQL 16
 * databases (Woodear & stoke.exe.xyz):
 *  - Acquires NO long-lived `write_gate` or `ACCESS EXCLUSIVE` locks
 *  - Guards all metadata DDL (`ALTER TABLE`, `CREATE OR REPLACE VIEW/FUNCTION`, `ALTER INDEX RENAME`)
 *    with `SET LOCAL lock_timeout` + bounded retry (`withLockTimeoutRetry`)
 *  - Executes `task_listing.updated_at` backfill in small keyset-paginated batches (`5,000` rows
 *    per short transaction with `FOR UPDATE SKIP LOCKED` + short yields)
 *  - Builds/replaces all indexes via `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (including
 *    zero-downtime build-swap-drop for `outline_by_space` and automatic invalid-index cleanup)
 *  - Drops dead indexes via `DROP INDEX CONCURRENTLY IF EXISTS`
 *  - Compacts `task_count_delta`, runs `ANALYZE`, and rotates `index_state.stamp` so live
 *    readers pick up `task_listing.updated_at` immediately without a server restart.
 */
export async function upgradePerfOnline(
  db: SQL,
  opts: OnlinePerfUpgradeOptions = {},
): Promise<PerfUpgradeReport> {
  const telemetry = opts.telemetry ?? createTelemetry();
  const retryOpts: LockRetryOptions = {
    lockTimeoutMs: opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    maxAttempts: opts.maxAttempts,
    baseDelayMs: opts.baseDelayMs,
    maxDelayMs: opts.maxDelayMs,
    telemetry,
    onRetry: opts.onRetry,
  };

  const initial = await db.begin("isolation level repeatable read read only", async (tx) => {
    await tx`set local row_security=off`;
    return inspectPerfState(tx);
  });

  let changed = false;
  let backfilledUpdatedAt = 0;
  let backfillBatches = 0;

  // Phase 1: Instant metadata-only column addition + view/trigger refresh under lock_timeout retry.
  // Adding a nullable column without a default is metadata-only in PG16 (zero table rewrite)
  // and ensures all concurrent live Task writes immediately populate `updated_at`.
  if (initial.hasTaskListing && initial.needsTaskUpdatedColumn) {
    const taskTermsView = await Bun.file(import.meta.dir + "/../search/task-terms-view.sql").text();
    const refreshFn = await sliceSql(
      "../search/task-batches.sql",
      "create or replace function public.refresh_task_listing()",
      "create constraint trigger task_listing_flush",
    );
    await withLockTimeoutRetry(
      db,
      async (tx) => {
        await tx`set local row_security=off`;
        await tx`alter table public.task_listing add column if not exists updated_at timestamptz`;
        await tx.unsafe(taskTermsView).simple();
        const [hasBatchFn] = await tx`select to_regprocedure('public.refresh_task_listing()') is not null as present`;
        if (hasBatchFn.present) {
          await tx.unsafe(refreshFn).simple();
        }
      },
      retryOpts,
    );
    changed = true;
  }

  // Phase 2: Chunked, deadlock-free backfill of `task_listing.updated_at`.
  // Also resumable if a prior online run added the column and was interrupted mid-backfill.
  if (initial.hasTaskListing && (initial.needsTaskUpdatedColumn || initial.needsTaskUpdatedBackfill)) {
    const bf = await backfillTaskUpdatedAtBatched(db, { ...opts, ...retryOpts, telemetry });
    backfilledUpdatedAt = bf.totalUpdated;
    backfillBatches = bf.batches;
    if (bf.totalUpdated > 0) changed = true;
  }

  // Phase 3: Non-blocking concurrent index builds & zero-downtime covering replacement.
  if (initial.needsOutlineCovering) {
    const res = await createIndexConcurrently(
      db,
      {
        name: "outline_by_space",
        createSql: `create index concurrently if not exists outline_by_space on public.indexed_term(slot,system,key)
          include(scope,value) where code='@outline'`,
        matches: (def) => def.includes("INCLUDE (scope, value)"),
      },
      retryOpts,
    );
    if (res.created || res.replaced || res.droppedInvalid) changed = true;
  }

  if (initial.needsStructuredPagesTerm) {
    const res = await createIndexConcurrently(
      db,
      {
        name: "structured_pages_term",
        createSql: `create index concurrently if not exists structured_pages_term on public.indexed_term(slot,key)
          include(scope,value) where code='structured-questionnaire'`,
      },
      retryOpts,
    );
    if (res.created || res.droppedInvalid) changed = true;
  }

  if (initial.needsCollectionResponseTerm) {
    const res = await createIndexConcurrently(
      db,
      {
        name: "collection_response_term",
        createSql: `create index concurrently if not exists collection_response_term on public.indexed_term(slot,value,key)
          include(scope) where code='collection'`,
      },
      retryOpts,
    );
    if (res.created || res.droppedInvalid) changed = true;
  }

  if (initial.needsResourceScopeNonpublic) {
    const res = await createIndexConcurrently(
      db,
      {
        name: "resource_scope_nonpublic",
        createSql: `create index concurrently if not exists resource_scope_nonpublic on public.resource (scope, key)
          where scope <> 'public' and not deleted`,
      },
      retryOpts,
    );
    if (res.created || res.droppedInvalid) changed = true;
  }

  if (initial.hasTaskListing && initial.needsTaskAllModified) {
    const res = await createIndexConcurrently(
      db,
      {
        name: "task_all_modified",
        createSql: `create index concurrently if not exists task_all_modified on public.task_listing(slot,modified desc nulls last,key)
          include(scope,version) where not deleted`,
      },
      retryOpts,
    );
    if (res.created || res.droppedInvalid) changed = true;
  }

  if (initial.hasTaskListing && initial.needsTaskAllUpdated) {
    const res = await createIndexConcurrently(
      db,
      {
        name: "task_all_updated",
        createSql: `create index concurrently if not exists task_all_updated on public.task_listing(slot,updated_at desc nulls last,key)
          include(scope,version) where not deleted`,
      },
      retryOpts,
    );
    if (res.created || res.droppedInvalid) changed = true;
  }

  // Phase 4: Drop dead/unused indexes concurrently without blocking reads or writes.
  for (const idx of initial.deadIndexesPresent) {
    const dropped = await dropIndexConcurrently(db, idx, retryOpts);
    if (dropped) changed = true;
  }

  // Phase 5: Compact task_count_delta, ANALYZE tables, and rotate index_state.stamp.
  await foldAndAnalyzeOnline(db, retryOpts);

  if (changed) {
    await withLockTimeoutRetry(
      db,
      async (tx) => {
        await tx`set local row_security=off`;
        const [hasState] = await tx`select to_regclass('public.index_state') is not null as present`;
        if (hasState?.present) {
          await tx`update public.index_state set stamp=gen_random_uuid()`;
        }
      },
      retryOpts,
    );
  }

  return {
    changed,
    needsOutlineCovering: initial.needsOutlineCovering,
    needsStructuredPagesTerm: initial.needsStructuredPagesTerm,
    needsCollectionResponseTerm: initial.needsCollectionResponseTerm,
    needsResourceScopeNonpublic: initial.needsResourceScopeNonpublic,
    needsTaskAllModified: initial.needsTaskAllModified,
    needsTaskUpdatedColumn: initial.needsTaskUpdatedColumn,
    needsTaskUpdatedBackfill: initial.needsTaskUpdatedBackfill,
    needsTaskAllUpdated: initial.needsTaskAllUpdated,
    deadIndexesPresent: initial.deadIndexesPresent,
    invalidIndexesPresent: initial.invalidIndexesPresent,
    taskCountDeltaRows: initial.taskCountDeltaRows,
    staleAnalyzeTables: initial.staleAnalyzeTables,
    backfilledUpdatedAt,
    backfillBatches,
    lockRetries: telemetry.lockRetries,
    invalidIndexesCleaned: telemetry.invalidIndexesCleaned,
    online: true,
  };
}

/**
 * In-transaction performance migration retained for offline / single-transaction callers
 * (e.g., `upgradeMeetings` and transactional unit tests). Live clusters should use
 * `upgradePerfOnline(db)` via `scripts/engine-upgrade-perf.ts --install`.
 */
export async function upgradePerf(tx: TransactionSQL, install = false): Promise<PerfUpgradeReport> {
  await tx`set local row_security=off`;
  if (install) {
    await tx.unsafe(`set local lock_timeout = '${DEFAULT_LOCK_TIMEOUT_MS}ms'`);
    await tx`lock table write_gate in share mode`;
  }

  const st = await inspectPerfState(tx);
  const report: PerfUpgradeReport = {
    changed: false,
    needsOutlineCovering: st.needsOutlineCovering,
    needsStructuredPagesTerm: st.needsStructuredPagesTerm,
    needsCollectionResponseTerm: st.needsCollectionResponseTerm,
    needsResourceScopeNonpublic: st.needsResourceScopeNonpublic,
    needsTaskAllModified: st.needsTaskAllModified,
    needsTaskUpdatedColumn: st.needsTaskUpdatedColumn,
    needsTaskUpdatedBackfill: st.needsTaskUpdatedBackfill,
    needsTaskAllUpdated: st.needsTaskAllUpdated,
    deadIndexesPresent: st.deadIndexesPresent,
    invalidIndexesPresent: st.invalidIndexesPresent,
    taskCountDeltaRows: st.taskCountDeltaRows,
    staleAnalyzeTables: st.staleAnalyzeTables,
    backfilledUpdatedAt: 0,
    backfillBatches: 0,
    lockRetries: 0,
    invalidIndexesCleaned: 0,
    online: false,
  };
  if (!install) return report;

  let changed = false;

  if (st.needsOutlineCovering) {
    await tx`drop index if exists public.outline_by_space`;
    await tx.unsafe(await Bun.file(import.meta.dir + "/../search/outline.sql").text()).simple();
    changed = true;
  }

  if (st.needsStructuredPagesTerm || st.needsCollectionResponseTerm) {
    if (st.invalidIndexesPresent.includes("structured_pages_term")) {
      await tx`drop index if exists public.structured_pages_term`;
    }
    if (st.invalidIndexesPresent.includes("collection_response_term")) {
      await tx`drop index if exists public.collection_response_term`;
    }
    await tx.unsafe(await Bun.file(import.meta.dir + "/../search/forms.sql").text()).simple();
    changed = true;
  }

  if (st.needsResourceScopeNonpublic) {
    if (st.invalidIndexesPresent.includes("resource_scope_nonpublic")) {
      await tx`drop index if exists public.resource_scope_nonpublic`;
    }
    await tx`create index if not exists resource_scope_nonpublic on public.resource (scope, key)
      where scope <> 'public' and not deleted`;
    changed = true;
  }

  if (st.hasTaskListing) {
    if (st.needsTaskAllModified) {
      if (st.invalidIndexesPresent.includes("task_all_modified")) {
        await tx`drop index if exists public.task_all_modified`;
      }
      await tx`create index if not exists task_all_modified on public.task_listing(slot,modified desc nulls last,key)
        include(scope,version) where not deleted`;
      changed = true;
    }

    if (st.needsTaskUpdatedColumn) {
      await tx`alter table public.task_listing add column if not exists updated_at timestamptz`;
      const taskTermsView = await Bun.file(import.meta.dir + "/../search/task-terms-view.sql").text();
      await tx.unsafe(taskTermsView).simple();
      const [hasBatchFn] = await tx`select to_regprocedure('public.refresh_task_listing()') is not null as present`;
      if (hasBatchFn.present) {
        const refreshFn = await sliceSql(
          "../search/task-batches.sql",
          "create or replace function public.refresh_task_listing()",
          "create constraint trigger task_listing_flush",
        );
        await tx.unsafe(refreshFn).simple();
      }
      changed = true;
    }

    if (st.needsTaskUpdatedColumn || st.needsTaskUpdatedBackfill) {
      const updated = await tx`update public.task_listing l
        set updated_at = v.recorded
        from public.revision v
        where l.key = v.key and l.version = v.version and l.updated_at is null
        returning l.key`;
      report.backfilledUpdatedAt = updated.length;
      report.backfillBatches = updated.length > 0 ? 1 : 0;
      if (updated.length > 0) changed = true;
    }

    if (st.needsTaskAllUpdated) {
      if (st.invalidIndexesPresent.includes("task_all_updated")) {
        await tx`drop index if exists public.task_all_updated`;
      }
      await tx`create index if not exists task_all_updated on public.task_listing(slot,updated_at desc nulls last,key)
        include(scope,version) where not deleted`;
      changed = true;
    }
  }

  for (const idx of st.deadIndexesPresent) {
    await tx.unsafe(`drop index if exists public.${idx}`);
    changed = true;
  }

  await foldAndAnalyze(tx);

  const [hasState] = await tx`select to_regclass('public.index_state') is not null as present`;
  if (changed && hasState.present) {
    await tx`update public.index_state set stamp=gen_random_uuid()`;
  }

  return { ...report, changed };
}
