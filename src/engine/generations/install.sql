-- Only install with the schema owner. A populated pre-generation database
-- cannot prove the extractor that produced its terms. Force a fresh build.
create table index_build (
  slot uuid primary key default gen_random_uuid(),
  definition text not null,
  started timestamptz not null default clock_timestamp()
);
create table index_state (
  singleton boolean primary key default true check (singleton),
  active uuid not null references index_build,
  previous uuid references index_build,
  building uuid references index_build,
  job uuid,
  check ((job is null) = (building is null)),
  stamp uuid not null default gen_random_uuid(),
  check (active <> building and active <> previous)
);
with first_build as (
  insert into index_build(definition) values ('unknown') returning slot
) insert into index_state(active) select slot from first_build;

create table index_head (
  slot uuid references index_build on delete cascade,
  key text collate "C",
  version integer not null,
  primary key(slot,key),
  foreign key(key,version) references revision(key,version) deferrable initially deferred
);
insert into index_head(slot,key,version)
  select active,key,current_version from index_state cross join resource;

-- Include tombstones and resources with no terms. Record the exact version
-- in the same transaction as its terms. No per-term or per-key SQL function.
create function follow_head() returns trigger language plpgsql as $$
begin
  insert into index_head(slot,key,version)
    select active,key,current_version from index_state cross join changed
    on conflict(slot,key) do update set version=excluded.version;
  return null;
end $$;
create trigger index_insert after insert on resource
  referencing new table as changed for each statement execute function follow_head();
create trigger index_update after update on resource
  referencing new table as changed for each statement execute function follow_head();

alter table term rename to indexed_term;
alter table indexed_term add column slot uuid;
update indexed_term set slot=(select active from index_state);
alter table indexed_term drop constraint term_pkey;
alter table indexed_term add primary key(slot,key,ordinal);
alter table indexed_term add foreign key(slot,key) references index_head(slot,key) on delete cascade;

-- The writer pins the slot once per transaction. Its default cannot insert
-- rows into another generation via this view, even with an incorrect pin.
alter table indexed_term alter column slot set default current_setting('engine.slot')::uuid;
create view term with (security_invoker=true) as
  select key,ordinal,code,value,system,folded_digest,scope,occurrence,words from indexed_term
  where slot=(select active from index_state)
  with local check option;
create policy active_index on indexed_term as restrictive for select to engine_reader using (
  slot=(select active from index_state)
);
grant select(active) on index_state to engine_reader;
grant select on term to engine_reader;

-- PostgreSQL cannot push @@ through the reader's RLS barrier. Keep the
-- privileged operation fixed, limited to matching keys in the active slot.
-- No dynamic SQL, caller-controlled tsquery language or resource contents.
create index narrative_words on indexed_term using gin(words)
  where code in ('_text','_content');

create function narrative_keys(field text, needle text, phrase boolean)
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
revoke all on function narrative_keys(text,text,boolean) from public;
grant execute on function narrative_keys(text,text,boolean) to engine_reader;
