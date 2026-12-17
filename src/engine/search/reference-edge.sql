-- Install in one transaction as the schema owner. Maintain the two busiest
-- thread reference fields across all resource types and extraction slots.
-- The term table remains authoritative, including for out-of-order restores.
lock table public.indexed_term in share row exclusive mode;
create table public.reference_edge (
  slot uuid not null, key text collate "C" not null, ordinal integer not null,
  code text not null, scope text not null, value text not null,
  folded_digest uuid generated always as (md5(lower(value))::uuid) stored,
  primary key(slot,key,ordinal),
  foreign key(slot,key) references public.index_head(slot,key) on delete cascade,
  foreign key(key,scope) references public.resource(key,scope) on update cascade
);
alter table public.reference_edge enable row level security;
select public.install_visibility('public.reference_edge');
create policy live_edges on public.reference_edge as restrictive for select to engine_reader
  using (scope <> 'authority' and slot=(select active from public.index_state));
grant select on public.reference_edge to engine_reader;

-- Use row triggers only for the participating codes. A statement transition
-- table would copy large text postings on every load. Scope follows resource.
create function public.record_reference_edge() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if tg_op <> 'INSERT' then
    delete from public.reference_edge
      where slot=old.slot and key=old.key and ordinal=old.ordinal;
  end if;
  if tg_op <> 'DELETE' and new.code in ('part-of','sender') then
    insert into public.reference_edge(slot,key,ordinal,code,scope,value)
      values(new.slot,new.key,new.ordinal,new.code,new.scope,new.value);
  end if;
  return null;
end $$;
revoke all on function public.record_reference_edge() from public;
create trigger add_reference_edge after insert on public.indexed_term
  for each row when (new.code in ('part-of','sender')) execute function public.record_reference_edge();
create trigger remove_reference_edge after delete on public.indexed_term
  for each row when (old.code in ('part-of','sender')) execute function public.record_reference_edge();
create trigger change_reference_edge after update of slot,key,ordinal,code,value on public.indexed_term
  for each row when (old.code in ('part-of','sender') or new.code in ('part-of','sender'))
  execute function public.record_reference_edge();

insert into public.reference_edge(slot,key,ordinal,code,scope,value)
  select slot,key,ordinal,code,scope,value from public.indexed_term
  where code in ('part-of','sender') order by slot,key,ordinal;

-- Equality checks recheck the original value. Long pinned references stay
-- outside the bounded B-tree and still participate in logical-ID searches.
create index edge_target on public.reference_edge(slot,code,folded_digest,key);
create index edge_pinned on public.reference_edge(code,value collate "C")
  where value like '%/!_history/%' escape '!' and octet_length(value)<=512;
create index edge_long_pin on public.reference_edge(code)
  where value like '%/!_history/%' escape '!' and octet_length(value)>512;
analyze public.reference_edge;
