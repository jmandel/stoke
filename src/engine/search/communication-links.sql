-- Optional reverse joins through Communication.partOf. Install as the
-- schema owner in one transaction. No payload or target grant is copied.
lock table public.index_head, public.indexed_term in share row exclusive mode;
create table public.communication_link (
  slot uuid not null, key text collate "C" not null, ordinal integer not null,
  scope text not null, parent text collate "C" not null, sender_tag text collate "C",
  primary key(slot,key,ordinal),
  foreign key(slot,key) references public.index_head(slot,key) on delete cascade,
  foreign key(key,scope) references public.resource(key,scope) on update cascade
);
alter table public.communication_link enable row level security;
select public.install_visibility('public.communication_link');
create policy live_links on public.communication_link as restrictive for select to engine_reader
  using (scope <> 'authority' and slot=(select active from public.index_state));
grant select on public.communication_link to engine_reader;

-- R4 sender is scalar. Keep every partOf occurrence, even on a comment
-- without a sender or any text. Only a local Type/id can equal a root key.
-- Limit B-tree entries well above the longest registered type + 64-byte ID.
create view public.communication_link_terms as
  select slot,key,ordinal,scope,logical as parent,sender_tag
  from (
    select slot,key,ordinal,scope,code,split_part(value,'/_history/',1) as logical,
      max('sender='||split_part(value,'/_history/',1))
        filter (where code='sender' and octet_length(split_part(value,'/_history/',1)) <= 256)
        over (partition by slot,key) as sender_tag
    from public.indexed_term
    where key >= 'Communication/' and key < 'Communication0' and code in ('part-of','sender')
  ) t where code='part-of' and octet_length(logical) <= 256;
revoke all on public.communication_link_terms from public, engine_reader;

create function public.refresh_communication_links() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  delete from public.communication_link where slot=new.slot and key=new.key;
  insert into public.communication_link select * from public.communication_link_terms
    where slot=new.slot and key=new.key;
  return null;
end $$;
revoke all on function public.refresh_communication_links() from public;
create constraint trigger communication_links_change after insert or update on public.index_head
  deferrable initially deferred for each row when (new.key like 'Communication/%')
  execute function public.refresh_communication_links();
insert into public.communication_link select * from public.communication_link_terms;
create index communication_parent on public.communication_link(slot,parent);
create index communication_sender on public.communication_link(slot,sender_tag);
analyze public.communication_link;
