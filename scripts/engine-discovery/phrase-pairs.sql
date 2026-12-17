-- Isolated disposable PostgreSQL 16 benchmark. Use a clone with text_listing.
-- Never install the temporary projection as an authorized search path.
-- All fixtures have two or more simple, consecutive lexemes. A collision
-- can admit additional candidates. The final phrase predicate is mandatory.
begin;
set local statement_timeout='180s';
set local maintenance_work_mem='160MB';
set local jit=off;
create function pg_temp.pairs(words tsvector) returns integer[] language sql immutable strict parallel safe as $$
  select coalesce(array_agg(
      case when q=p then -1 else ((h # (n<<1)) & 65535) end) filter(where q=p or q=p+1),'{}')
    from (select p,hashtext(lexeme) h,lead(p) over w q,lead(hashtext(lexeme)) over w n
       from unnest(words) v cross join lateral unnest(positions) p
       window w as (order by p)) u
$$;
create temp table pairs as select key,stamp,words from text_listing where key like 'Composition/%' and scope='public' and slot=(select active from index_state);
select count(*),pg_size_pretty(pg_total_relation_size('pairs')) from pairs;
create index base62 on pairs using gin(words);
select pg_size_pretty(pg_relation_size('base62')),clock_timestamp();
create index idx62 on pairs using gin((pg_temp.pairs(words)));
select pg_size_pretty(pg_relation_size('idx62')),clock_timestamp();
analyze pairs;
prepare ref(text) as select count(*) from pairs where words@@phraseto_tsquery('simple',$1);
-- Offset 0 separates the lossy phrase test from the exact bitmap.
prepare trial(text) as
  select count(*) from (
    select words from pairs
    where pg_temp.pairs(words) && array[-1,(pg_temp.pairs(to_tsvector('simple',$1)))[1]]
      and words @@ plainto_tsquery('simple',$1)
    offset 0
  ) shortlist where words @@ phraseto_tsquery('simple',$1);
set local plan_cache_mode='force_generic_plan';
select 'meeting minutes';
explain (analyze,buffers) execute ref('meeting minutes');
explain (analyze,buffers) execute trial('meeting minutes');
explain (analyze,buffers) execute trial('meeting minutes');
explain (analyze,buffers) execute ref('meeting minutes');
select 'minutes meeting';
explain (analyze,buffers) execute ref('minutes meeting');
explain (analyze,buffers) execute trial('minutes meeting');
explain (analyze,buffers) execute trial('minutes meeting');
explain (analyze,buffers) execute ref('minutes meeting');
select 'US Core';
explain (analyze,buffers) execute ref('US Core');
explain (analyze,buffers) execute trial('US Core');
explain (analyze,buffers) execute trial('US Core');
explain (analyze,buffers) execute ref('US Core');
select 'FHIR infrastructure';
explain (analyze,buffers) execute ref('FHIR infrastructure');
explain (analyze,buffers) execute trial('FHIR infrastructure');
explain (analyze,buffers) execute trial('FHIR infrastructure');
explain (analyze,buffers) execute ref('FHIR infrastructure');
select 'publication requests';
explain (analyze,buffers) execute ref('publication requests');
explain (analyze,buffers) execute trial('publication requests');
explain (analyze,buffers) execute trial('publication requests');
explain (analyze,buffers) execute ref('publication requests');
select 'patient access';
explain (analyze,buffers) execute ref('patient access');
explain (analyze,buffers) execute trial('patient access');
explain (analyze,buffers) execute trial('patient access');
explain (analyze,buffers) execute ref('patient access');
select 'ballot reconciliation';
explain (analyze,buffers) execute ref('ballot reconciliation');
explain (analyze,buffers) execute trial('ballot reconciliation');
explain (analyze,buffers) execute trial('ballot reconciliation');
explain (analyze,buffers) execute ref('ballot reconciliation');
select 'SMART app launch';
explain (analyze,buffers) execute ref('SMART app launch');
explain (analyze,buffers) execute trial('SMART app launch');
explain (analyze,buffers) execute trial('SMART app launch');
explain (analyze,buffers) execute ref('SMART app launch');
select 'FHIR Infrastructure Minutes';
explain (analyze,buffers) execute ref('FHIR Infrastructure Minutes');
explain (analyze,buffers) execute trial('FHIR Infrastructure Minutes');
explain (analyze,buffers) execute trial('FHIR Infrastructure Minutes');
explain (analyze,buffers) execute ref('FHIR Infrastructure Minutes');
select 'security and privacy';
explain (analyze,buffers) execute ref('security and privacy');
explain (analyze,buffers) execute trial('security and privacy');
explain (analyze,buffers) execute trial('security and privacy');
explain (analyze,buffers) execute ref('security and privacy');
select 'work group';
explain (analyze,buffers) execute ref('work group');
explain (analyze,buffers) execute trial('work group');
explain (analyze,buffers) execute trial('work group');
explain (analyze,buffers) execute ref('work group');
select 'January ballot';
explain (analyze,buffers) execute ref('January ballot');
explain (analyze,buffers) execute trial('January ballot');
explain (analyze,buffers) execute trial('January ballot');
explain (analyze,buffers) execute ref('January ballot');
rollback;
