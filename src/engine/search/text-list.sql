-- Install after text-terms.sql as owner, then text-months.sql and text-hits.sql, in one transaction.
-- Keep matching keys and their single sort instant together in a small heap.
-- Let TOAST hold long positional vectors. Plain GIN matches rarely need them.
create table public.text_listing (
 slot uuid, key text collate "C", ordinal integer, scope text not null,
 code text not null, stamp timestamptz, words tsvector not null, tags text[] collate "C" not null,
 primary key(slot,key,ordinal), foreign key(slot,key) references public.index_head(slot,key) on delete cascade,
 foreign key(key,scope) references public.resource(key,scope) on update cascade
) with (toast_tuple_target=256);
alter table public.text_listing enable row level security;
-- No direct reader grants on either the projection or its source view.
-- The head and its terms may arrive in separate statements, including
-- during restore or reindex. Read final terms once the transaction is complete.
create function public.refresh_text_listing() returns trigger language plpgsql security definer
set search_path=pg_catalog,pg_temp as $$
begin
  delete from public.text_listing where slot=new.slot and key=new.key;
  insert into public.text_listing select * from public.text_terms t where t.slot=new.slot and t.key=new.key;
  return null;
end $$;
revoke all on function public.refresh_text_listing() from public;
create constraint trigger text_listing_change after insert or update on public.index_head
  deferrable initially deferred for each row when (new.key like 'Composition/%' or new.key like 'Communication/%')
  execute function public.refresh_text_listing();
insert into public.text_listing select * from public.text_terms;
analyze public.text_listing;
