-- Run with psql as migration owner while the native engine is stopped.
-- Reconstruct derived state from indexed terms, including retained generations.
\set ON_ERROR_STOP on
begin;
set local search_path = public, pg_catalog;
-- Remove dependent lookup functions in reverse dependency order. Both
-- the listing and its entry points are rebuilt before this commit.
drop function if exists public.title_keys(text,text);
drop function if exists public.title_keys(text,text,integer,text[]);
drop function if exists public.title_keys(text,text,integer,text[],text);
drop function if exists public.title_hits(text,text,integer,text[],text);
drop index if exists public.discovery_titles;

drop function if exists public.issue_context_keys(text);
drop view if exists public.task_counts;
drop function if exists public.fold_task_counts();
drop table if exists public.task_count_delta;
drop view if exists public.task_terms;
drop table if exists public.task_listing;
drop function if exists public.record_task_counts();
drop type if exists public.task_coding;
-- A function replacement does not invalidate stored GIN expression keys.
drop index if exists public.discovery_typed_title_folded;
\ir ../src/engine/search/fold-string.sql
\ir ../src/engine/search/task-list.sql
\ir ../src/engine/search/task-terms-view.sql
insert into task_listing (
  slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
  summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
  identifier_min,identifier_max,workgroups,specifications,spaces,updated_at
) select slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
  summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
  identifier_min,identifier_max,workgroups,specifications,spaces,updated_at from task_terms;
\ir ../src/engine/search/task-discovery.sql
\ir ../src/engine/search/task-batches.sql
\ir ../src/engine/search/task-counts.sql
\ir ../src/engine/search/task-count-stats.sql
\ir ../src/engine/search/composition-terms.sql
update public.composition_listing l set title=t.title from public.composition_terms t
  where (l.slot,l.key)=(t.slot,t.key) and l.title is distinct from t.title;
drop index if exists public.discovery_typed_title;
\ir ../src/engine/search/indexed.sql
do $$
begin
  if (select count(*) from public.task_listing) <>
     (select count(*) from public.index_head where key like 'Task/%') then
    raise exception 'Task listing is incomplete';
  end if;
end $$;
analyze public.task_listing;
-- Sort order and search membership may change when string folding changes.
update public.index_state set stamp=gen_random_uuid();
commit;
