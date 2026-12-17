-- Apply once as schema owner in a single transaction. Block head changes
-- during installation so no write can fall between backfill and trigger.
lock table public.index_head in share row exclusive mode;
create table public.appointment_listing (
  slot uuid not null,
  key text collate "C" not null,
  version integer not null,
  scope text not null,
  stamp timestamptz,
  sealed boolean not null,
  body text not null,
  primary key(slot,key),
  foreign key(slot,key) references public.index_head(slot,key) on delete cascade,
  foreign key(key,scope) references public.resource(key,scope) on update cascade,
  foreign key(key,version) references public.revision(key,version)
);
alter table public.appointment_listing enable row level security;
select public.install_visibility('public.appointment_listing');
create policy live_appointments on public.appointment_listing as restrictive for select to engine_reader
  using (slot=(select active from public.index_state) and scope <> 'authority');
grant select on public.appointment_listing to engine_reader;

-- Keep the original revision bytes. Use the same normalized instant as
-- Appointment?date, including for a replacement extraction generation.
-- Undated templates remain addressable. No envelope is decrypted here.
create view public.appointment_rows as
  select h.slot,h.key,h.version,v.scope,
    (select min(t.date_low) from public.indexed_term t
     where t.slot=h.slot and t.key=h.key and t.code='date') as stamp,
    v.body::jsonb @> '{"extension":[{"url":"https://stoke.exe.xyz/fhir/StructureDefinition/calendar-private"}]}' as sealed,
    v.body
  from public.index_head h join public.revision v using(key,version)
  where h.key >= 'Appointment/' and h.key < 'Appointment0' and v.body is not null;

-- Resource heads may be written before revisions or terms. Read their
-- final state, including deletions and repeated writes, at commit.
create function public.refresh_appointment_listing() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  delete from public.appointment_listing where slot=new.slot and key=new.key;
  insert into public.appointment_listing
    select * from public.appointment_rows a where a.slot=new.slot and a.key=new.key;
  return null;
end $$;
revoke all on function public.refresh_appointment_listing() from public;
create constraint trigger appointment_listing_change after insert or update on public.index_head
  deferrable initially deferred for each row when (new.key like 'Appointment/%')
  execute function public.refresh_appointment_listing();

insert into public.appointment_listing select * from public.appointment_rows order by slot,stamp,key;
create index appointment_by_start on public.appointment_listing(slot,stamp) where stamp is not null;
create index appointment_sealed on public.appointment_listing(slot,key) where sealed;
analyze public.appointment_listing;
