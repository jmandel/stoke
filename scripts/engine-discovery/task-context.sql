-- Run in psql on an isolated, populated rehearsal. Build a session-local
-- sample after applying the public grant. No materialized rows survive.
\set ON_ERROR_STOP on
begin isolation level repeatable read;
set local role engine_reader;
set local jit=off;
set local engine.access='{"actor":"anonymous","epoch":"public","scopes":["public"]}';
\timing on
-- FHIR paths (Questionnaire.item.enableWhen) would otherwise be treated
-- as one host name. Apply the same split to the query as to all documents.
create function pg_temp.parts(text) returns text immutable language sql as $$
  select regexp_replace($1, '[^[:alnum:]]+', ' ', 'g')
$$;
create temporary table candidates on commit drop as
select key, modified, summary, workgroups, specifications,
  setweight(to_tsvector('simple',pg_temp.parts(coalesce(summary,''))), 'A') ||
  setweight(to_tsvector('simple',pg_temp.parts(concat_ws(' ',array_to_string(workgroups,' '),
    array_to_string(specifications,' ')))), 'B') as words
from task_listing where key like 'Task/jira-%';
create index candidate_terms on candidates using gin(words);
analyze candidates;
select count(*) as tasks, pg_size_pretty(pg_relation_size('candidate_terms')) as index_size
from candidates;
-- All terms must match. Require title evidence, otherwise e.g. a workgroup
-- alone can return all its assigned issues. No changes to FHIR _text.
prepare context_hits(text) as
with hits as (
  select key, modified, summary, workgroups, specifications,
    ts_rank(words,plainto_tsquery('simple',pg_temp.parts($1))) as score
  from candidates where words @@ plainto_tsquery('simple',pg_temp.parts($1))
    and tsvector_to_array(ts_filter(words,'{A}')) &&
        tsvector_to_array(to_tsvector('simple',pg_temp.parts($1)))
)
select key, left(summary,64) as title, workgroups[1] as wg, specifications[1] as spec
from hits order by score desc, modified desc nulls last, key limit 10;
execute context_hits('exchange asynchronous');
execute context_hits('questionnaire enableWhen');
execute context_hits('search prefixes');
execute context_hits('us core race');
execute context_hits('infrastructure subscription');
execute context_hits('exchange asynchronous');
execute context_hits('us core race');
deallocate context_hits;
rollback;
