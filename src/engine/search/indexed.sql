create or replace function public.narrative_keys(field text, needle text, phrase boolean)
returns setof text language sql stable strict security definer
set search_path=pg_catalog,pg_temp
begin atomic
  select t.key from public.indexed_term t
    where t.slot=(select active from public.index_state)
      and t.code in ('_text','_content') and t.code=field
      and t.scope <> 'authority'
      and t.scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
      and (t.scope='public' or (select current_setting('engine.access',true)::jsonb->'only') is null
        or t.key in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'only')))
      and t.words @@ (case when phrase then phraseto_tsquery('simple',needle)
                            else plainto_tsquery('simple',needle) end);
end;
revoke all on function public.narrative_keys(text,text,boolean) from public;
grant execute on function public.narrative_keys(text,text,boolean) to engine_reader;
