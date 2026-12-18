import type { SQL, TransactionSQL } from "bun";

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
] as const;

const DEAD_INDEXES = [
  "resource_owner_task_owner",
  "task_facet_values",
  "task_facet_overflow",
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

export type PerfUpgradeReport = {
  changed: boolean;
  needsOutlineCovering: boolean;
  needsResourceScopeNonpublic: boolean;
  needsTaskAllModified: boolean;
  needsTaskUpdatedColumn: boolean;
  needsTaskAllUpdated: boolean;
  deadIndexesPresent: string[];
  taskCountDeltaRows: number;
  staleAnalyzeTables: string[];
  backfilledUpdatedAt: number;
};

/**
 * Idempotent performance schema/index migration for existing Gen-20 PostgreSQL 16
 * databases (Woodear & stoke.exe.xyz):
 *  - Upgrades `outline_by_space` to covering `(slot, system, key) INCLUDE (scope, value)`
 *  - Adds partial `resource_scope_nonpublic` on `resource (scope, key) WHERE scope <> 'public' AND NOT deleted`
 *  - Adds `task_all_modified` covering index on `task_listing`
 *  - Adds & backfills `task_listing.updated_at` + `task_all_updated` covering index + refreshes `task_terms` & `refresh_task_listing()`
 *  - Drops dead/unused indexes (`resource_owner_task_owner`, `task_facet_values`, `task_facet_overflow`)
 *  - Runs `fold_task_counts()` + `ANALYZE` across core & derived tables
 *  - Rotates `index_state.stamp` when capabilities change so live readers pick up `task_listing.updated_at`
 */
export async function upgradePerf(tx: TransactionSQL, install = false): Promise<PerfUpgradeReport> {
  await tx`set local row_security=off`;
  if (install) await tx`lock table write_gate in share mode`;

  const [outlineDef] = await tx`select pg_get_indexdef(to_regclass('public.outline_by_space')) as def`;
  const hasIndexedTerm = (await tx`select to_regclass('public.indexed_term') is not null as present`)[0].present;
  const needsOutlineCovering =
    Boolean(hasIndexedTerm) &&
    (!outlineDef?.def || !outlineDef.def.includes("INCLUDE (scope, value)"));

  const [hasNonpublic] = await tx`select to_regclass('public.resource_scope_nonpublic') is not null as present`;
  const needsResourceScopeNonpublic = !hasNonpublic.present;

  const [hasTaskListing] = await tx`select to_regclass('public.task_listing') is not null as present`;
  const [hasTaskAllModified] = await tx`select to_regclass('public.task_all_modified') is not null as present`;
  const needsTaskAllModified = Boolean(hasTaskListing.present) && !hasTaskAllModified.present;

  const [hasUpdatedCol] = await tx`select exists(
    select from pg_attribute where attrelid=to_regclass('public.task_listing')
      and attname='updated_at' and not attisdropped
  ) as present`;
  const needsTaskUpdatedColumn = Boolean(hasTaskListing.present) && !hasUpdatedCol.present;

  const [hasTaskAllUpdated] = await tx`select to_regclass('public.task_all_updated') is not null as present`;
  const needsTaskAllUpdated = Boolean(hasTaskListing.present) && !hasTaskAllUpdated.present;

  const deadRows = await tx`select c.relname as name from pg_class c
    where c.relnamespace='public'::regnamespace and c.relkind='i'
      and c.relname=any(${[...DEAD_INDEXES]}::text[])
    order by c.relname`;
  const deadIndexesPresent = deadRows.map((r: { name: string }) => r.name);

  const [hasDelta] = await tx`select to_regclass('public.task_count_delta') is not null as present`;
  const taskCountDeltaRows = hasDelta.present
    ? Number((await tx`select count(*)::bigint as n from public.task_count_delta`)[0].n)
    : 0;

  const staleRows = await tx`select relname from pg_stat_user_tables
    where schemaname='public' and relname=any(${[...ANALYZE_TABLES]}::text[])
      and last_analyze is null and last_autoanalyze is null
    order by relname`;
  const staleAnalyzeTables = staleRows.map((r: { relname: string }) => r.relname);

  const report: PerfUpgradeReport = {
    changed: false,
    needsOutlineCovering,
    needsResourceScopeNonpublic,
    needsTaskAllModified,
    needsTaskUpdatedColumn,
    needsTaskAllUpdated,
    deadIndexesPresent,
    taskCountDeltaRows,
    staleAnalyzeTables,
    backfilledUpdatedAt: 0,
  };
  if (!install) return report;

  let changed = false;

  if (needsOutlineCovering) {
    await tx`drop index if exists public.outline_by_space`;
    await tx.unsafe(await Bun.file(import.meta.dir + "/../search/outline.sql").text()).simple();
    changed = true;
  }

  if (needsResourceScopeNonpublic) {
    await tx`create index if not exists resource_scope_nonpublic on public.resource (scope, key)
      where scope <> 'public' and not deleted`;
    changed = true;
  }

  if (hasTaskListing.present) {
    if (needsTaskAllModified) {
      await tx`create index if not exists task_all_modified on public.task_listing(slot,modified desc nulls last,key)
        include(scope,version) where not deleted`;
      changed = true;
    }

    if (needsTaskUpdatedColumn) {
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
      const updated = await tx`with stamps as (
          select slot, key, max(public.task_date_start(value)) as updated_at
          from public.indexed_term
          where code='_lastUpdated' and key>='Task/' and key<'Task0'
          group by slot, key
        )
        update public.task_listing l
        set updated_at = s.updated_at
        from stamps s
        where l.slot=s.slot and l.key=s.key and l.updated_at is null
        returning l.key`;
      report.backfilledUpdatedAt = updated.length;
      changed = true;
    }

    if (needsTaskAllUpdated) {
      await tx`create index if not exists task_all_updated on public.task_listing(slot,updated_at desc nulls last,key)
        include(scope,version) where not deleted`;
      changed = true;
    }
  }

  for (const idx of deadIndexesPresent) {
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
