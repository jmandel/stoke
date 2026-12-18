-- Exact count projection. Install in the same transaction as the listing
-- or lock it while taking a baseline. The log belongs only to the owner.
lock table public.task_listing in share row exclusive mode;
create table public.task_count_delta (
  slot uuid not null references public.index_build on delete cascade,
  scope text not null, trackers text[] not null, statuses text[] not null,
  business_status public.task_coding[] not null, workgroups text[], specifications text[],
  weight bigint not null
);
create index if not exists task_count_delta_slot_scope on public.task_count_delta (slot, scope);
insert into public.task_count_delta
select slot,scope,trackers,statuses,business_status,workgroups,specifications,count(*)
from public.task_listing where not deleted group by 1,2,3,4,5,6,7;

-- Append independent changes, avoiding a shared counter lock for unrelated
-- issue submissions. Ignore edits that leave all count dimensions unchanged.
create function public.record_task_counts() returns trigger language plpgsql
set search_path=pg_catalog,pg_temp as $$
begin
  if tg_op='INSERT' then
    insert into public.task_count_delta
      select slot,scope,trackers,statuses,business_status,workgroups,specifications,count(*)
      from added where not deleted group by 1,2,3,4,5,6,7;
  elsif tg_op='DELETE' then
    -- An entire dropped generation already cascades to its count rows.
    insert into public.task_count_delta
      select slot,scope,trackers,statuses,business_status,workgroups,specifications,-count(*)
      from removed join public.index_build using(slot)
      where not deleted group by 1,2,3,4,5,6,7;
  else
    insert into public.task_count_delta
      select slot,scope,trackers,statuses,business_status,workgroups,specifications,sum(n)
      from (select *,1 n from added where not deleted union all
            select *,-1 n from removed where not deleted) changed
      group by 1,2,3,4,5,6,7 having sum(n)<>0;
  end if;
  return null;
end $$;
revoke all on function public.record_task_counts() from public;
create trigger count_new after insert on public.task_listing
  referencing new table as added for each statement execute function public.record_task_counts();
create trigger count_old after delete on public.task_listing
  referencing old table as removed for each statement execute function public.record_task_counts();
create trigger count_edit after update on public.task_listing
  referencing old table as removed new table as added for each statement execute function public.record_task_counts();

-- DELETE RETURNING folds exactly the rows removed. Concurrent appends survive
-- as separate changes. Compaction only affects cost and never gates freshness.
create function public.fold_task_counts() returns void language sql
set search_path=pg_catalog,pg_temp
begin atomic
  with changes as (delete from public.task_count_delta returning *)
  insert into public.task_count_delta
    select slot,scope,trackers,statuses,business_status,workgroups,specifications,sum(weight)
    from changes group by 1,2,3,4,5,6,7 having sum(weight)<>0;
end;
revoke all on function public.fold_task_counts() from public;

-- Non-blocking threshold compaction for periodic background invocation.
-- Acquires a session-independent transaction advisory lock so concurrent
-- compactors skip immediately without waiting on each other or writers.
create or replace function public.try_fold_task_counts(min_rows integer default 500) returns boolean
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if not pg_try_advisory_xact_lock(1937010544, 1) then
    return false;
  end if;
  if (select count(*) from (select 1 from public.task_count_delta limit min_rows) s) < min_rows then
    return false;
  end if;
  perform public.fold_task_counts();
  return true;
end $$;
revoke all on function public.try_fold_task_counts(integer) from public;

-- Only expose live groups in authorized scopes for the active generation.
-- A grant restricted to individual keys always uses the row-level path.
create or replace view public.task_counts with (security_barrier=true) as
select slot,scope,trackers,statuses,business_status,workgroups,specifications,
  case when cardinality(trackers)=1 then trackers[1] end tracker,
  case when workgroups is null then null when cardinality(workgroups)=1 and octet_length(workgroups[1])<=512
    then workgroups[1] else '' end workgroup,
  case when specifications is null then null when cardinality(specifications)=1 and octet_length(specifications[1])<=512
    then specifications[1] else '' end specification,
  false deleted,sum(weight)::bigint weight
from public.task_count_delta
where slot=(select active from public.index_state) and scope not in ('authority','identity-contacts','identity-cases','identity-directory')
  and scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
  and (select current_setting('engine.access',true)::jsonb->'only') is null
  and (select current_setting('engine.access',true)::jsonb->'ownerTask') is null
  and (not coalesce((select (current_setting('engine.access',true)::jsonb->>'issuesOnly')::boolean), false) or scope not like 'user:%')
group by 1,2,3,4,5,6,7 having sum(weight)>0;
grant select on public.task_counts to engine_reader;
