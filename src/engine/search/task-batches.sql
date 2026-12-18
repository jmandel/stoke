-- Install inside one migration-owner transaction after task-list.sql. This
-- requires the task_listing.spaces column. Rebuild older listings first.
drop trigger if exists task_listing_change on public.index_head;
drop trigger if exists task_listing_update on public.index_head;
drop table if exists public.task_listing_batch;

-- One deferred event per block of changed keys. Transition tables only exist
-- during a statement. Keep the blocks until final terms are available, then
-- delete them in the same transaction. The scratch rows can be unlogged
-- because they are never needed outside the writing transaction. The
-- listing and its indexes remain logged. Only trigger owners use this table.
create unlogged table public.task_listing_batch (
  slot uuid not null,
  keys text[] not null
);
create or replace function public.queue_task_listing() returns trigger language plpgsql security definer
set search_path = pg_catalog,pg_temp as $$
begin
  insert into public.task_listing_batch(slot, keys)
    select slot, array_agg(key) from (
      select slot,key,(row_number() over () - 1) / 2048 as block
      from changed_tasks where key like 'Task/%'
    ) b group by slot,block;
  return null;
end $$;
revoke all on function public.queue_task_listing() from public;
create trigger task_listing_change after insert on public.index_head
  referencing new table as changed_tasks for each statement execute function public.queue_task_listing();
create trigger task_listing_update after update on public.index_head
  referencing new table as changed_tasks for each statement execute function public.queue_task_listing();

-- Each key probes exactly one (slot,key) group. Keep this lookup parameterized
-- even before ANALYZE on a fresh import. A generic ANY(array) query can instead
-- scan all terms per batch. Reuse this plan even for a single changed Task.
create or replace function public.refresh_task_listing() returns trigger language plpgsql security definer
set plan_cache_mode = force_generic_plan
set search_path = pg_catalog,pg_temp as $$
begin
  insert into public.task_listing (
    slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
    summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
    identifier_min,identifier_max,workgroups,specifications,spaces,updated_at
  )
    select t.slot,t.key,t.version,t.trackers,t.statuses,t.modified,t.scope,t.deleted,t.business_status,
      t.summary,t.priority_rank,t.status_rank,t.created_at,t.due_at,t.code_min,t.code_max,
      t.identifier_min,t.identifier_max,t.workgroups,t.specifications,t.spaces,t.updated_at
    from unnest(new.keys) as b(key)
    cross join lateral (select * from public.task_terms l
      where l.slot=new.slot and l.key=b.key collate "C" offset 0) t
    on conflict(slot,key) do update set version=excluded.version,
      trackers=excluded.trackers,spaces=excluded.spaces,statuses=excluded.statuses,modified=excluded.modified,
      updated_at=excluded.updated_at,
      deleted=excluded.deleted,business_status=excluded.business_status,summary=excluded.summary,
      priority_rank=excluded.priority_rank,status_rank=excluded.status_rank,
      created_at=excluded.created_at,due_at=excluded.due_at,
      code_min=excluded.code_min,code_max=excluded.code_max,
      workgroups=excluded.workgroups,specifications=excluded.specifications,
      identifier_min=excluded.identifier_min,identifier_max=excluded.identifier_max;
  -- The AFTER INSERT event and delete share one transaction. No updates
  -- or relation rewrites can move this private row between those operations.
  delete from public.task_listing_batch where ctid=new.ctid;
  if not found then raise exception 'Missing Task listing batch'; end if;
  return null;
end $$;
revoke all on function public.refresh_task_listing() from public;
create constraint trigger task_listing_flush after insert on public.task_listing_batch
  deferrable initially deferred for each row execute function public.refresh_task_listing();
