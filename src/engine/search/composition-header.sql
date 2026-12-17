-- Install once as the schema owner, in one transaction. This is a subset
-- of a particular immutable revision, independent of search index slots.
create table public.composition_header (
  key text collate "C" primary key, version integer not null, scope text not null, body text, narrative text,
  foreign key(key,version) references public.revision(key,version) on delete cascade,
  foreign key(key,scope) references public.resource(key,scope) on update cascade
) with (toast_tuple_target=1024);
alter table public.composition_header enable row level security;
select public.install_visibility('public.composition_header');
create policy exclude_authority on public.composition_header as restrictive for select to engine_reader
  using (scope <> 'authority');
grant select on public.composition_header to engine_reader;

-- Retain original values including numeric lexemes and primitive shadows.
-- Keep the omitted fields in sync with useHeaders in store.ts.
create function public.composition_header_body(source text) returns table(body text, narrative text)
language sql immutable parallel safe set search_path=pg_catalog,pg_temp as $$
  select case when source is not null then
    '{' || coalesce(string_agg(to_json(k)::text || ':' || v::text, ',' order by i)
      filter (where k <> 'text'),'') || '}' end,
    max(v::text) filter (where k = 'text')
  from json_each(source::json) with ordinality as item(k,v,i)
  where ltrim(k,'_') not in ('section','extension','contained')
$$;
revoke all on function public.composition_header_body(text) from public;

-- A tombstone records the newest version even during out-of-order imports.
-- Earlier versions remain available from revision for pinned continuations.
create function public.update_composition_header() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  insert into public.composition_header as h (key,version,scope,body,narrative)
    select new.key,new.version,new.scope,p.body,p.narrative from public.composition_header_body(new.body) p
  on conflict(key) do update set version=excluded.version,scope=excluded.scope,body=excluded.body,narrative=excluded.narrative
    where h.version < excluded.version;
  return null;
end $$;
revoke all on function public.update_composition_header() from public;
create trigger composition_header_change after insert on public.revision
  for each row when (new.key like 'Composition/%') execute function public.update_composition_header();

insert into public.composition_header(key,version,scope,body,narrative)
  select r.key,v.version,v.scope,p.body,p.narrative
  from public.resource r join public.revision v on v.key=r.key and v.version=r.current_version
  cross join lateral public.composition_header_body(v.body) p
  where r.kind='Composition';
analyze public.composition_header;
