-- Preserve field boundaries for exact rechecks. CASE guards unrelated
-- postings regardless of predicate evaluation order.
create or replace function public.content_fields(code text, val text)
returns json language sql immutable strict parallel safe
return case when code='@whole' then val::json else '[]'::json end;

create index if not exists communication_content on public.indexed_term
  using gin(to_tsvector('simple', public.content_fields(code,value)))
  where code='@whole';

-- Like narrative_keys, expose only current, authorized keys. A quoted
-- search uses the same candidate bitmap but checks positions per field.
create or replace function public.content_keys(needle text, phrase boolean)
returns setof text language sql stable strict security definer
set search_path=pg_catalog,pg_temp
begin atomic
  select t.key from public.indexed_term t
    where t.slot=(select active from public.index_state)
      and t.code='@whole' and t.key>='Communication/' and t.key<'Communication0'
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
      and to_tsvector('simple',public.content_fields(t.code,t.value)) @@ plainto_tsquery('simple',needle)
      and (not phrase or exists (
        select from json_array_elements_text(public.content_fields(t.code,t.value)) f(s)
        where to_tsvector('simple',s) @@ phraseto_tsquery('simple',needle)));
end;
revoke all on function public.content_keys(text,boolean) from public;
grant execute on function public.content_keys(text,boolean) to engine_reader;
