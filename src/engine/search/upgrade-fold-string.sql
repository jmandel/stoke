-- Run with psql as schema owner during a maintenance window. Stop readers,
-- writers and index builds. All retained slots must change together.
\set ON_ERROR_STOP on
begin;
set local search_path = public, pg_catalog;
lock table public.index_head, public.indexed_term, public.task_listing,
  public.composition_listing in share row exclusive mode;
-- A function replacement does not invalidate stored GIN expression keys.
drop index if exists public.discovery_typed_title_folded;
\ir fold-string.sql
\ir task-terms-view.sql
\ir composition-terms.sql
-- Recompute from source terms so composed and decomposed input, including
-- letters whose lowercase differs before NFD, agree with fresh installs.
drop index if exists public.task_discovery;
update public.task_listing l set summary=t.summary
  from public.task_terms t where (l.slot,l.key)=(t.slot,t.key)
  and l.summary is distinct from t.summary;
update public.composition_listing l set title=t.title
  from public.composition_terms t where (l.slot,l.key)=(t.slot,t.key)
  and l.title is distinct from t.title;
\ir task-discovery.sql
drop index if exists public.discovery_typed_title;
\ir indexed.sql
update public.index_state set stamp=gen_random_uuid();
commit;
