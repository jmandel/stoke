-- Optional. Install as owner in one transaction on a tagged text listing.
-- Keep the trigger, the reader capability (the view) and all retained
-- slots atomic. A task_listing refresh is itself deferred, so derive the
-- instant from the final terms without relying on trigger firing order.
lock table public.index_head, public.indexed_term in share row exclusive mode;
-- A previous installation only has the type tag. Replace its rows and
-- trigger in this transaction. Older readers still see the same type tag.
drop trigger if exists task_text_listing_change on public.index_head;
delete from public.text_listing where key like 'Task/%';

-- Match the indexer's logical references, including versioned targets.
-- Never add an unbounded value to the GIN index. The compiler only uses
-- complete groups of alternatives whose members all fit this limit.
create or replace function public.task_text_tag(code text, namespace text, v text)
returns text language sql immutable parallel safe set search_path=pg_catalog,pg_temp as $$
  select case
    when code in ('space','tracker') and octet_length(split_part(v,'/_history/',1)) <= 256
      then code||'='||split_part(v,'/_history/',1)
    when code='field' and namespace in ('https://stoke.exe.xyz/fhir/field/workgroup',
      'https://stoke.exe.xyz/fhir/field/specification') and octet_length(v) <= 256
      then namespace||'|'||v
    end
$$;
revoke all on function public.task_text_tag(text,text,text) from public, engine_reader;

create or replace view public.task_text_terms as
  select slot,key,ordinal,scope,code,stamp,words,
    (array['Task:_text'] || array_remove(refs,null)) collate "C" as tags
  from (
    select slot,key,ordinal,scope,code,words,
      array_agg(public.task_text_tag(code,system,value))
        filter (where code in ('field','tracker','space')) over (partition by slot,key) as refs,
      max(date_low) filter(where code='modified') over (partition by slot,key) as stamp
    from public.indexed_term where key like 'Task/%' and code in ('_text','modified','field','tracker','space')
  ) dated where code='_text';
revoke all on public.task_text_terms from public, engine_reader;

create or replace function public.refresh_task_text() returns trigger language plpgsql security definer
set search_path=pg_catalog,pg_temp as $$
begin
  delete from public.text_listing where slot=new.slot and key=new.key;
  insert into public.text_listing select * from public.task_text_terms where slot=new.slot and key=new.key;
  return null;
end $$;
revoke all on function public.refresh_task_text() from public;
create constraint trigger task_text_listing_change after insert or update on public.index_head
  deferrable initially deferred for each row when (new.key like 'Task/%')
  execute function public.refresh_task_text();
insert into public.text_listing select * from public.task_text_terms;
analyze public.text_listing;
