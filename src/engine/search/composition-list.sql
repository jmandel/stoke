-- Compact, transactional access path for date-ordered Composition title searches.
-- Install after composition-terms.sql as owner in one transaction. The deferred trigger reads final terms
-- after normal writes, index rebuilds and restores. Slot deletion cascades.
create table composition_listing (
 slot uuid, key text collate "C", version integer not null, scope text not null, title text, stamp timestamptz,
 subject_ref text collate "C", author_refs text[] collate "C" not null,
 primary key(slot,key), foreign key(slot,key) references index_head(slot,key) on delete cascade,
 foreign key(key,scope) references resource(key,scope)
);
alter table composition_listing enable row level security;
select install_visibility('composition_listing');
create policy live_compositions on composition_listing as restrictive for select to engine_reader using (
 slot=(select active from index_state) and scope<>'authority'
);
grant select on composition_listing to engine_reader;
create function refresh_composition_listing() returns trigger language plpgsql security definer
set search_path=pg_catalog,pg_temp as $$
begin
  delete from public.composition_listing where slot=new.slot and key=new.key;
  insert into public.composition_listing select * from public.composition_terms t where t.slot=new.slot and t.key=new.key;
  return null;
end $$;
revoke all on function refresh_composition_listing() from public;
create constraint trigger composition_listing_change after insert or update on index_head
  deferrable initially deferred for each row when (new.key like 'Composition/%')
  execute function refresh_composition_listing();
insert into composition_listing select * from composition_terms;
create index composition_date on composition_listing(slot,stamp desc nulls last,key);
create index composition_subject_date on public.composition_listing(slot,subject_ref,stamp desc nulls last,key);
analyze composition_listing;
