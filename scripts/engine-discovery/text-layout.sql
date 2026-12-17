-- Disposable PostgreSQL 16 clone only. Run as owner using psql -X.
-- Compare the physical text scan, without the outer resource join or API.
-- One transaction, private schema, no changes to any existing relation.
\set ON_ERROR_STOP on
\timing on
begin isolation level repeatable read;
set local statement_timeout='180s';
set local maintenance_work_mem='128MB';
set local jit=off;
set local max_parallel_workers_per_gather=0;
set local plan_cache_mode=force_generic_plan;
set local engine.access='{"scopes":["public"]}';
create schema layout_trial;
set local search_path=pg_catalog,layout_trial;
-- Build every variant from scratch with the same storage settings.
-- Repeat with -v control_last=1 to test for cache bias from build order.
create function pg_temp.make_control() returns void language plpgsql as $$
begin
  create unlogged table layout_trial.control (like public.text_listing) with (toast_tuple_target=256);
  insert into control select * from public.text_listing;
  create index control_gin on control using gin
    (words,tags,(array[date_trunc('month', stamp at time zone 'UTC')::date]));
  analyze control;
end $$;
\if :{?control_last}
\else
select pg_temp.make_control();
\endif
create unlogged table layout_trial.ordered (like public.text_listing) with (toast_tuple_target=256);
insert into ordered select * from public.text_listing
  order by split_part(key,'/',1),stamp desc nulls last,key,ordinal;
create index ordered_gin on ordered using gin
  (words,tags,(array[date_trunc('month', stamp at time zone 'UTC')::date]));
analyze ordered;

create unlogged table layout_trial.typed (like public.text_listing)
  partition by list (split_part(key,'/',1));
create unlogged table layout_trial.pages partition of typed for values in ('Composition') with (toast_tuple_target=256);
create unlogged table layout_trial.issues partition of typed for values in ('Task') with (toast_tuple_target=256);
create unlogged table layout_trial.comments partition of typed for values in ('Communication') with (toast_tuple_target=256);
insert into typed select * from ordered;
create index typed_gin on typed using gin
  (words,tags,(array[date_trunc('month', stamp at time zone 'UTC')::date]));
analyze typed;
\if :{?control_last}
select pg_temp.make_control();
\endif
select relname,pg_size_pretty(pg_relation_size(oid)) heap_or_index,pg_size_pretty(pg_total_relation_size(oid)) total
from pg_class where relnamespace='layout_trial'::regnamespace and relkind in ('r','i') order by 1;
-- Same checks as text_hits for the no-month, no-choice branch. The typed
-- layout can prune by type and still use the reference postings in a generic plan.
do $$
declare layout text;
begin
  foreach layout in array array['control','ordered','typed'] loop
    execute format($query$
      prepare %I(text,text,boolean,text,text[]) as
      select t.key,t.ordinal,t.stamp from %s t
      where t.slot=(select active from public.index_state)
        and t.code=$1 and t.tags @> (array[$4||':'||$1] || $5) %s
        and t.scope<>'authority'
        and t.scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
        and (t.scope='public' or (select current_setting('engine.access',true)::jsonb->'only') is null
          or t.key in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'only')))
        and t.words @@ (case when $3 then phraseto_tsquery('simple',$2) else plainto_tsquery('simple',$2) end)
    $query$, layout,layout,
      case when layout='typed' then $pred$and split_part(t.key,'/',1)=$4$pred$
           else '' end);
  end loop;
end $$;
create temp table samples as
select kind,case when kind='Communication' then '_content' else '_text' end as field,
  needle,phrase,'{}'::text[] as refs
from unnest(array['Composition','Task','Communication']) k(kind)
cross join (values ('minutes',false), ('epic',false), ('fhir',false), ('patient',false), ('quorum',false),
  ('subscription',false),('patient access',false),('ballot reconciliation',false),('meeting minutes',true),
  ('clinical decision support',true),('fhir infrastructure work group meeting minutes',false),
  ('absentlexemer69',false)) n(needle,phrase);
insert into samples
select kind,'_text',needle,false,array[ref] from
  (values ('Composition','subject=Group/cf-oo'),('Task','tracker=Basic/tracker-fhir')) t(kind,ref)
  cross join unnest(array['patient','fhir','minutes','clinical decision support']) q(needle);
create temp table measurements(run int, layout text, kind text, needle text, filtered boolean, hits int,
  ms float8, reads int, buffers int);
\timing off
do $$
declare s record; layout text; cmd text; plan json; baseline text[]; result text[];
begin
  for i in 0..4 loop
    for s in select * from samples order by md5(row(kind,needle,refs,i)::text) loop
      foreach layout in array case when i%2=0 then array['control','ordered','typed']
                              else array['typed','ordered','control'] end loop
        cmd:=format('execute %I(%L,%L,%L,%L,%L)',layout,s.field,s.needle,s.phrase,s.kind,s.refs);
        if i=0 then
          result:='{}';
          declare hit record;
          begin
            for hit in execute cmd loop
              result:=array_append(result,hit::text);
            end loop;
          end;
          select array_agg(v order by v collate "C") into result from unnest(result) u(v);
          if layout='control' then baseline:=result;
          elsif result is distinct from baseline then raise exception 'Mismatch % %',layout,s; end if;
        else
          execute 'explain (analyze,buffers,timing off,format json) '||cmd into plan;
          insert into measurements values(i,layout,s.kind,s.needle,cardinality(s.refs)>0,
            (plan->0->'Plan'->>'Actual Rows')::int,(plan->0->>'Execution Time')::float8,
            (plan->0->'Plan'->>'Shared Read Blocks')::int,(plan->0->'Plan'->>'Shared Hit Blocks')::int+
            (plan->0->'Plan'->>'Shared Read Blocks')::int);
        end if;
      end loop;
    end loop;
    raise notice 'Finished pass %',i;
  end loop;
end $$;
select kind,filtered,layout,sum(hits)/4 as matches,round(sum(ms)::numeric/4,1) as total_ms,
  sum(reads)/4 as reads,sum(buffers)/4 as buffers
from measurements group by 1,2,3 order by 1,2,3;
select kind,filtered,needle,max(hits) hits,
  round(avg(ms) filter(where layout='control')::numeric,2) as current_ms,
  round(avg(ms) filter(where layout='ordered')::numeric,2) as ordered_ms,
  round(avg(ms) filter(where layout='typed')::numeric,2) as typed_ms
from measurements group by 1,2,3 order by 1,2,4 desc;
rollback;
