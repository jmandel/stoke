-- Private delivery infrastructure. Never grant these tables to engine_reader.
-- Only durable consumers register here. Browser tabs share a live router.
create table if not exists event_consumer (
  id text primary key,
  actor text not null,
  kinds jsonb not null check (jsonb_typeof(kinds) = 'array' and jsonb_array_length(kinds)>0)
);
create table if not exists event_delivery (
  consumer text not null references event_consumer(id) on delete cascade,
  key text collate "C" not null,
  version integer not null,
  lease uuid,
  available_at timestamptz not null default clock_timestamp(),
  attempts integer not null default 0,
  primary key (consumer,key,version),
  foreign key (key,version) references outbox(key,version)
);
create index if not exists event_ready on event_delivery(consumer,available_at,key,version);

create or replace function queue_event() returns trigger
language plpgsql as $$
begin
  insert into event_delivery (consumer,key,version)
    select c.id,new.key,new.version
    from event_consumer c where c.kinds ? split_part(new.key,'/',1)
      and not exists (select from resource where key=new.key and scope in ('identity-contacts','identity-cases','identity-directory'));
  return new;
end
$$;
create or replace trigger outbox_queue after insert on outbox
  for each row execute function queue_event();
