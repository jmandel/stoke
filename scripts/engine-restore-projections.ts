// Experiment for a new, offline database only. Never publish a candidate
// until the rebuild AND independent comparisons have succeeded.
import type { SQL, TransactionSQL } from "bun";
import assert from "node:assert/strict";

const triggers = [
  ["revision", "composition_header_change"],
  ["index_head", "appointment_listing_change"],
  ["index_head", "composition_listing_change"],
  ["index_head", "task_listing_change"],
  ["index_head", "text_listing_change"],
] as const;

const listings = [
  "appointment_listing", "composition_listing", "composition_header",
  "task_listing", "text_listing", "task_count_delta",
];

async function enabled(tx: TransactionSQL, enable: boolean) {
  for (const [table, trigger] of triggers) {
    await tx.unsafe(`alter table public.${table} ${enable ? "enable" : "disable"} trigger ${trigger}`);
  }
}

// Leave PKs, visibility rules, FK checks and the count trigger intact.
async function projectionIndexes(tx: TransactionSQL) {
  const indexes = await tx`select c.relname as name, pg_get_indexdef(c.oid) as definition,
      i.indisvalid and i.indisready and not i.indisclustered and not i.indisreplident
      and c.reltablespace=0 and c.reloptions is null and obj_description(c.oid,'pg_class') is null as stock
    from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid=i.indexrelid
    where i.indrelid in ('public.appointment_listing'::regclass,'public.composition_listing'::regclass,
      'public.task_listing'::regclass,'public.text_listing'::regclass)
    and not i.indisunique order by c.relname`;
  for (const index of indexes) assert(index.stock, "Expected fresh search indexes");
  return [...indexes];
}

async function lockCore(tx: TransactionSQL, expected?: string) {
  await tx`lock table public.resource,public.revision,public.index_head,public.indexed_term
    in access exclusive mode`;
  const [state] = await tx`select active from public.index_state
    where previous is null and building is null and (select count(*) from public.index_build)=1`;
  assert(state?.active, "Expected a single active generation");
  if (expected) {
    assert.equal(state.active, expected, "Rebuild must finish on the same generation");
  } else {
    for (const name of ["resource", "revision", "indexed_term", "index_head"]) {
      assert(!(await tx`select from public.${tx(name)} limit 1`).length, "Expected empty " + name);
    }
  }
  return state.active as string;
}

export async function deferProjections(tx: TransactionSQL) {
  const active = await lockCore(tx);
  for (const name of ["task_listing_batch", ...listings]) {
    assert(!(await tx`select from public.${tx(name)} limit 1`).length, "Expected empty " + name);
  }
  for (const [table, name] of triggers) {
    const [trigger] = await tx`select tgenabled from pg_catalog.pg_trigger
      where tgrelid=${"public." + table}::regclass and tgname=${name}`;
    assert.equal(trigger?.tgenabled, "O");
  }
  const indexes = await projectionIndexes(tx);
  await enabled(tx, false);
  for (const { name } of indexes) await tx`drop index public.${tx(name)}`;

  // Caller drains deferred checks and analyzes the four source tables
  // first. Using a second transaction is only safe in a disposable DB.
  return async function finish(load: TransactionSQL = tx) {
    const ms: Record<string, number> = {};
    let start = performance.now();
    function mark(name: string) {
      const now = performance.now();
      ms[name] = Math.round(now - start);
      start = now;
    }
    await lockCore(load, active);
    await enabled(load, true);
    // Only current revisions contribute, including a null header on delete.
    await load`insert into public.composition_header(key,version,scope,body,narrative)
      select r.key,v.version,v.scope,p.body,p.narrative
      from public.resource r join public.revision v on v.key=r.key and v.version=r.current_version
      cross join lateral public.composition_header_body(v.body) p where r.kind='Composition'`;
    mark("header");
    await load`insert into public.appointment_listing select * from public.appointment_rows`;
    mark("appointments");
    await load`insert into public.composition_listing select * from public.composition_terms`;
    mark("compositions");
    await load`insert into public.task_listing (
      slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
      summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
      identifier_min,identifier_max,workgroups,specifications,spaces,updated_at
    ) select slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
      summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
      identifier_min,identifier_max,workgroups,specifications,spaces,updated_at from public.task_terms`;
    mark("tasks");
    await load`insert into public.text_listing select * from public.text_terms`;
    mark("text");
    for (const { definition } of indexes) await load.unsafe(definition);
    assert.deepEqual(await projectionIndexes(load), indexes);
    mark("indexes");
    const [hasFold] = await load`select to_regprocedure('public.fold_task_counts()') is not null as present`;
    if (hasFold?.present) await load`select public.fold_task_counts()`;
    await load`analyze public.composition_header,public.appointment_listing,public.composition_listing,
      public.task_listing,public.text_listing,public.task_count_delta`;
    mark("analyze");
    return ms;
  };
}

// Optional second experiment for the same empty generation. Capture and
// restore only the six stock foreign keys that the core inserts would fire.
// Never use NOT VALID. A missing owner, revision or head must fail the run.
async function foreignKeys(tx: TransactionSQL) {
  const rows = await tx`select t.relname as name,c.conname as constraint_name,
      pg_get_constraintdef(c.oid) as definition,
      c.convalidated and obj_description(c.oid,'pg_constraint') is null
      and not exists (select from pg_catalog.pg_trigger g
        where g.tgconstraint=c.oid and g.tgenabled<>'O') as stock
    from pg_catalog.pg_constraint c join pg_catalog.pg_class t on c.conrelid=t.oid
    where c.contype='f' and t.oid in ('public.resource'::regclass,'public.revision'::regclass,
      'public.index_head'::regclass,'public.indexed_term'::regclass)
    order by t.relname,c.conname`;
  assert.deepEqual([...rows].map(r => r.name),
    ["index_head", "index_head", "indexed_term", "indexed_term", "resource", "revision"]);
  for (const row of rows) assert(row.stock, "Expected validated foreign keys on fresh schema");
  return [...rows];
}

export async function deferCoreForeignKeys(tx: TransactionSQL) {
  const active = await lockCore(tx);
  const keys = await foreignKeys(tx);
  for (const { name, constraint_name } of keys) {
    await tx`alter table public.${tx(name)} drop constraint ${tx(constraint_name)}`;
  }
  return async function finish(load: TransactionSQL = tx) {
    await lockCore(load, active);
    for (const { name, constraint_name, definition } of keys) {
      await load`alter table public.${load(name)} add constraint ${load(constraint_name)} ${load.unsafe(definition)}`;
    }
    assert.deepEqual(await foreignKeys(load), keys);
  };
}

export interface ProjectionVerificationReport {
  ok: boolean;
  activeSlot: string | null;
  triggersChecked: number;
  disabledTriggers: string[];
  totalIndexes: number;
  invalidIndexes: string[];
  unvalidatedForeignKeys: string[];
  counts: {
    resources: number;
    activeHeads: number;
    taskHeads: number;
    taskListings: number;
    compositionResources: number;
    compositionHeaders: number;
    compositionHeads: number;
    compositionListings: number;
    appointmentListings: number;
    textListings: number;
    taskCountDeltaRows: number;
  };
  errors: string[];
}

/**
 * Post-restore projection, trigger, FK, and index integrity check (read-only).
 * Verifies that after a `pg_restore` or projection rebuild:
 *  - Every projection trigger is enabled (`tgenabled = 'O'`)
 *  - Every index in `public` is valid and ready (`indisvalid AND indisready`)
 *  - Every foreign key constraint in `public` is validated (`convalidated = true`)
 *  - Projection row counts match `resource` / `index_head` for the active generation.
 */
export async function verifyRestoredProjections(db: SQL): Promise<ProjectionVerificationReport> {
  return db.begin("isolation level repeatable read read only", async (tx) => {
    await tx`set local row_security=off`;
    const errors: string[] = [];

    const [state] = await tx`select active::text as active from public.index_state`;
    const activeSlot = state?.active ? String(state.active) : null;
    if (!activeSlot) errors.push("Missing active generation in public.index_state");

    const requiredTriggers = [
      ...triggers,
      ["index_head", "task_listing_update"],
      ["task_listing_batch", "task_listing_flush"],
      ["task_listing", "count_new"],
      ["task_listing", "count_old"],
      ["task_listing", "count_edit"],
      ["revision", "owner_task_revision"],
      ["resource", "owner_task_resource"],
    ] as const;

    const disabledTriggers: string[] = [];
    for (const [table, name] of requiredTriggers) {
      const [row] = await tx`
        select t.tgenabled
        from pg_catalog.pg_trigger t
        join pg_catalog.pg_class c on c.oid = t.tgrelid
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = ${table} and t.tgname = ${name}
      `;
      if (!row) {
        disabledTriggers.push(`${table}.${name} (missing)`);
      } else if (row.tgenabled !== "O") {
        disabledTriggers.push(`${table}.${name} (tgenabled=${row.tgenabled})`);
      }
    }
    if (disabledTriggers.length) {
      errors.push(`Projection triggers not enabled: ${disabledTriggers.join(", ")}`);
    }

    const indexRows = await tx`
      select c.relname as name, i.indisvalid as valid, i.indisready as ready
      from pg_catalog.pg_index i
      join pg_catalog.pg_class c on c.oid = i.indexrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
      order by c.relname
    `;
    const invalidIndexes = (indexRows as { name: string; valid: boolean; ready: boolean }[])
      .filter((r) => !r.valid || !r.ready)
      .map((r) => r.name);
    if (invalidIndexes.length) {
      errors.push(`Invalid or unready indexes present: ${invalidIndexes.join(", ")}`);
    }

    const fkRows = await tx`
      select t.relname || '.' || c.conname as name
      from pg_catalog.pg_constraint c
      join pg_catalog.pg_class t on t.oid = c.conrelid
      join pg_catalog.pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public' and c.contype = 'f' and not c.convalidated
      order by 1
    `;
    const unvalidatedForeignKeys = (fkRows as { name: string }[]).map((r) => r.name);
    if (unvalidatedForeignKeys.length) {
      errors.push(`Unvalidated foreign keys present: ${unvalidatedForeignKeys.join(", ")}`);
    }

    const [c] = await tx`
      select
        (select count(*)::bigint from public.resource) as resources,
        (select count(*)::bigint from public.index_head where slot = ${activeSlot}::uuid) as active_heads,
        (select count(*)::bigint from public.index_head where slot = ${activeSlot}::uuid and key like 'Task/%') as task_heads,
        (select count(*)::bigint from public.task_listing where slot = ${activeSlot}::uuid) as task_listings,
        (select count(*)::bigint from public.resource where kind = 'Composition') as composition_resources,
        (select count(*)::bigint from public.composition_header) as composition_headers,
        (select count(*)::bigint from public.index_head where slot = ${activeSlot}::uuid and key like 'Composition/%') as composition_heads,
        (select count(*)::bigint from public.composition_listing where slot = ${activeSlot}::uuid) as composition_listings,
        (select count(*)::bigint from public.appointment_listing where slot = ${activeSlot}::uuid) as appointment_listings,
        (select count(*)::bigint from public.text_listing where slot = ${activeSlot}::uuid) as text_listings,
        (select count(*)::bigint from public.task_count_delta where slot = ${activeSlot}::uuid) as task_count_delta_rows
    `;
    const counts = {
      resources: Number(c.resources),
      activeHeads: Number(c.active_heads),
      taskHeads: Number(c.task_heads),
      taskListings: Number(c.task_listings),
      compositionResources: Number(c.composition_resources),
      compositionHeaders: Number(c.composition_headers),
      compositionHeads: Number(c.composition_heads),
      compositionListings: Number(c.composition_listings),
      appointmentListings: Number(c.appointment_listings),
      textListings: Number(c.text_listings),
      taskCountDeltaRows: Number(c.task_count_delta_rows),
    };

    if (counts.resources !== counts.activeHeads) {
      errors.push(`resource count (${counts.resources}) !== active index_head count (${counts.activeHeads})`);
    }
    if (counts.taskHeads !== counts.taskListings) {
      errors.push(`Task index_head count (${counts.taskHeads}) !== task_listing count (${counts.taskListings})`);
    }
    if (counts.compositionResources !== counts.compositionHeaders) {
      errors.push(`Composition resource count (${counts.compositionResources}) !== composition_header count (${counts.compositionHeaders})`);
    }
    if (counts.compositionHeads !== counts.compositionListings) {
      errors.push(`Composition index_head count (${counts.compositionHeads}) !== composition_listing count (${counts.compositionListings})`);
    }

    return {
      ok: errors.length === 0,
      activeSlot,
      triggersChecked: requiredTriggers.length,
      disabledTriggers,
      totalIndexes: indexRows.length,
      invalidIndexes,
      unvalidatedForeignKeys,
      counts,
      errors,
    };
  });
}
