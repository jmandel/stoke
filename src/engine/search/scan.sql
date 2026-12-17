-- Reference path. Recompute from the visible text in the caller's transaction.
create or replace function public.narrative_keys(field text, needle text, phrase boolean, resource_type text)
returns setof text language sql stable strict security invoker
set search_path=pg_catalog,pg_temp
begin atomic
  select t.key from public.term t
    where t.code in ('_text','_content') and t.code=field
      and split_part(t.key,'/',1)=resource_type and t.scope <> 'authority'
      and to_tsvector('simple',t.value) @@
        (case when phrase then phraseto_tsquery('simple',needle)
              else plainto_tsquery('simple',needle) end);
end;
revoke all on function public.narrative_keys(text,text,boolean,text) from public;
grant execute on function public.narrative_keys(text,text,boolean,text) to engine_reader;

-- Force date-ordered previews through the same caller-visible reference path.
-- The projection stays current. Reinstall text-hits.sql to enable it again.
drop function if exists public.text_hits(text,text,boolean,text);
drop function if exists public.text_hits(text,text,boolean,text,text[]);
drop function if exists public.text_hits(text,text,boolean,text,text[],text[]);
drop function if exists public.text_hits(text,text,boolean,text,text[],text[],date[]);

create or replace function public.content_keys(needle text, phrase boolean)
returns setof text language sql stable strict security invoker
set search_path=pg_catalog,pg_temp
begin atomic
  select t.key from public.term t
    where t.code='@whole' and t.key>='Communication/' and t.key<'Communication0' and t.scope <> 'authority'
      and case when phrase then exists (
        select from json_array_elements_text(public.content_fields(t.code,t.value)) f(s)
        where to_tsvector('simple',s) @@ phraseto_tsquery('simple',needle))
      else to_tsvector('simple',public.content_fields(t.code,t.value)) @@ plainto_tsquery('simple',needle) end;
end;
revoke all on function public.content_keys(text,boolean) from public;
grant execute on function public.content_keys(text,boolean) to engine_reader;
