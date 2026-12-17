-- Isolated pre-publication database. incoming contains validated heads only.
\set ON_ERROR_STOP on
-- A public response, comment or Provenance is independently readable. Reject
-- the whole batch if any owner was excluded, even one of several targets.
-- Load owners before dependents or in the same batch. Repeat with
-- -v audit_only=1 on the frozen database after restoring all older versions.
\if :{?audit_only}
create temporary view release_input as
  select key,version,body from revision where scope='public' and body is not null;
create temporary view release_batch as select key,version from release_input where false;
\else
create temporary view release_batch as select key,version from incoming;
create temporary view release_input as select key,version,body from incoming;
\endif

do $guard$
begin
  -- A reader with a filtered view of revision cannot certify this input.
  perform set_config('row_security','off',true);
  if not exists (select from release_input where split_part(key,'/',1)
      in ('Communication','QuestionnaireResponse','Provenance')) then return; end if;

  -- Each local address must resolve to a public head. A version-specific
  -- reference must also resolve to the exact public revision. Deleted heads
  -- and history-only rows cannot vouch for a child.
  create temporary table release_parent on commit drop as
    select r.key, array_agg(v.version) as versions
    from resource r join revision v using(key,scope)
    where r.scope='public' and not r.deleted and v.body is not null
    group by r.key having bool_or(v.version=r.current_version);
  -- In audit mode every input is already in revision. Do not turn a
  -- historical revision into an eligible head.
  insert into release_parent select key, array[version::integer] from release_batch;
  create unique index on release_parent(key);
  analyze release_parent;

  if exists (
    select from release_input i
    cross join lateral (
      select i.body::jsonb as b,split_part(i.key,'/',1) as kind
      offset 0
    ) x
    cross join lateral (
      -- Keep an empty or absent required owner as a failing row. Entity
      -- identifiers without a local reference are source evidence only.
      select a->>'reference' as ref from (values(1)) required(dummy)
      left join lateral jsonb_array_elements(
        case x.kind
          when 'QuestionnaireResponse' then jsonb_build_array(x.b->'subject')
          when 'Communication' then x.b->'partOf'
          when 'Provenance' then x.b->'target'
        end
      ) a on true
      union all
      select e->'what'->>'reference' from jsonb_array_elements(x.b->'entity') e
        where x.kind='Provenance' and e->'what' ? 'reference'
    ) link
    left join release_parent p on p.key=split_part(link.ref,'/_history/',1)
    where split_part(i.key,'/',1) in ('Communication','QuestionnaireResponse','Provenance')
      and (p.key is null or link.ref !~ '^[A-Z][A-Za-z0-9]+/[A-Za-z0-9.-]{1,64}(/_history/[1-9][0-9]*)?$'
        or (position('/_history/' in link.ref)>0
          and not (split_part(link.ref,'/_history/',2)=any(p.versions::text[]))))
  ) then
    raise exception 'Public release has an unresolved or ineligible owner. Quarantine dependent records and retry.';
  end if;
end
$guard$;
drop view release_batch, release_input;
\if :{?audit_only}
\else
-- A restore rebuilding the entire listing separately already has the
-- trigger disabled. Otherwise derive each chunk in its own transaction.
select exists(select from pg_trigger where tgrelid='index_head'::regclass
  and tgname='task_listing_change' and tgenabled='O')
  and exists(select from incoming where key like 'Task/%') as batch_tasks
\gset
set synchronous_commit=off;
select format($chunk$
begin;
%3$s
insert into resource(key,kind,scope,current_version)
  select key,split_part(key,'/',1),'public',version from incoming where seq between %1$s and %2$s;
insert into revision(key,scope,version,recorded,body)
  select key,'public',version,recorded,body from incoming where seq between %1$s and %2$s;
insert into indexed_term(slot,key,scope,ordinal,code,value,system,occurrence)
  select active,i.key,'public',t.ordinal,t.code,t.value,t.system,t.occurrence
  from incoming i cross join index_state cross join lateral jsonb_to_recordset(i.terms::jsonb)
    t(ordinal int,code text,value text,system text,occurrence int)
  where seq between %1$s and %2$s;
%4$s
commit;
select clock_timestamp(),%2$s;
$chunk$,lo,lo+2499,
  case when :'batch_tasks'::boolean then
    'alter table index_head disable trigger task_listing_change;' end,
  case when :'batch_tasks'::boolean then format($batch$
    insert into task_listing select * from task_terms
      where slot=(select active from index_state)
        and key=any(array(select key from incoming where seq between %s and %s and key like 'Task/%%'));
    set constraints all immediate;
    alter table index_head enable trigger task_listing_change;
  $batch$,lo,lo+2499) end) from generate_series(1,(select max(seq) from incoming),2500) lo
\gexec

-- Fold the contributions from all import batches once, if installed.
select 'select public.fold_task_counts()' where :'batch_tasks'::boolean
  and to_regprocedure('public.fold_task_counts()') is not null
\gexec

select 'analyze public.task_count_delta' where :'batch_tasks'::boolean
  and to_regclass('public.task_count_delta') is not null
\gexec
\endif
