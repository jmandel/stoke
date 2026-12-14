-- Reference path. Recompute from the visible text in the caller's transaction.
create or replace function public.narrative_keys(field text, needle text, phrase boolean)
returns setof text language sql stable strict security invoker
set search_path=pg_catalog,pg_temp
begin atomic
  select t.key from public.term t
    where t.code in ('_text','_content') and t.code=field and t.scope <> 'authority'
      and to_tsvector('simple',t.value) @@
        (case when phrase then phraseto_tsquery('simple',needle)
              else plainto_tsquery('simple',needle) end);
end;
revoke all on function public.narrative_keys(text,text,boolean) from public;
grant execute on function public.narrative_keys(text,text,boolean) to engine_reader;
