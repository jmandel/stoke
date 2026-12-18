-- Dotted paths and hyphenated field codes share one lexical representation.
-- Keep oversized lexemes out of GIN (2046 bytes as in PostgreSQL full-text
-- search). Ordinary summaries and codes need no per-element size checks.
create or replace function public.long_discovery_words(value text)
returns text[] language sql immutable parallel safe
begin atomic
  select array(select w from regexp_split_to_table(public.fold_string(value),'[^[:alnum:]]+') as parts(w)
               where octet_length(w) between 1 and 2046);
end;
create or replace function public.discovery_words(value text)
returns text[] language sql immutable parallel safe
begin atomic
  select case when octet_length(value) > 2046 then public.long_discovery_words(value)
    else array_remove(regexp_split_to_array(public.fold_string(coalesce(value,'')),'[^[:alnum:]]+'),'') end;
end;
create or replace function public.issue_words(title text, groups_ text[], specs text[])
returns text[] language sql immutable parallel safe
begin atomic
  select public.discovery_words(coalesce(title,'') || ' ' || array_to_string(
    coalesce(groups_,'{}') || coalesce(specs,'{}'),' '));
end;
create index if not exists task_discovery on public.task_listing using gin
  (public.issue_words(summary,workgroups,specifications), public.discovery_words(summary)) where not deleted;

-- The reader's RLS barrier prevents a GIN probe. Restrict the index
-- lookup to the same active generation and visibility as task_listing.
-- The caller still checks the resource under RLS. Return keys only.
create or replace function public.issue_context_keys(needle text)
returns setof text language sql stable strict security definer
set search_path=pg_catalog,pg_temp
begin atomic
  with query as materialized (select public.discovery_words(needle) as words)
  select t.key from public.task_listing t
    where not t.deleted and t.slot=(select active from public.index_state)
      and t.scope not in ('authority','identity-contacts','identity-cases','identity-directory')
      and t.scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
      and (
        t.scope='public'
        or (
          (select current_setting('engine.access',true)::jsonb->'only') is null
          and (select current_setting('engine.access',true)::jsonb->'ownerTask') is null
          and not coalesce((select (current_setting('engine.access',true)::jsonb->>'issuesOnly')::boolean), false)
        )
        or (
          (select current_setting('engine.access',true)::jsonb->'only') is not null
          and t.key in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'only'))
        )
        or (
          (
            (select current_setting('engine.access',true)::jsonb->>'ownerTask') is not null
            or (
              coalesce((select (current_setting('engine.access',true)::jsonb->>'issuesOnly')::boolean), false)
              and t.scope not like 'user:%'
            )
          )
          and public.issue_owned_visible(t.key, t.scope)
        )
      )
      and cardinality((select words from query)) > 1
      and public.issue_words(t.summary,t.workgroups,t.specifications) @> (select words from query)
      and public.discovery_words(t.summary) && (select words from query)
      and not (public.discovery_words(t.summary) @> (select words from query));
end;
revoke all on function public.issue_context_keys(text) from public;
grant execute on function public.issue_context_keys(text) to engine_reader;
