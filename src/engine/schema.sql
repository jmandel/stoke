-- Bootstrap with a dedicated migration login in an empty test database.
-- Requires the pre-existing NOLOGIN role engine_reader.
create table resource (
  key text collate "C" primary key,
  kind text not null,
  scope text not null,
  current_version integer not null,
  deleted boolean not null default false,
  check (key like kind || '/%')
);
create table revision (
  key text collate "C" references resource,
  version integer not null,
  body text,
  recorded timestamptz not null default transaction_timestamp(),
  primary key(key,version)
);
alter table resource add foreign key (key,current_version) references revision(key,version) deferrable initially deferred;
create table term (
  key text collate "C" references resource,
  ordinal integer not null,
  code text not null,
  value text not null,
  system text,
  primary key(key,ordinal)
);
create index exact_term on term (code,md5(value),key);
create index owner_terms on term (key,code);
create index resource_scope on resource(kind,scope);
alter table resource enable row level security;
alter table revision enable row level security;
alter table term enable row level security;
create policy visible on resource for select to engine_reader using (
  scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
  and (scope='public' or (select current_setting('engine.access',true)::jsonb->'only') is null
    or key in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'only')))
);
create policy history on revision for select to engine_reader using (key in (select key from resource));
create policy projection on term for select to engine_reader using (key in (select key from resource));
grant select on resource,revision,term to engine_reader;
create table receipt (
  operation text primary key,
  digest text not null,
  response text not null
);
create table outbox (
  key text collate "C" not null,
  version integer not null,
  primary key(key,version),
  foreign key(key,version) references revision
);
create index narrative_terms on term using gin (to_tsvector('simple',value))
where code in ('_text','_content');
create index history_time on revision(recorded desc,key,version desc);

-- Decisions share this guard. Changes to authority evidence and definition
-- sets (including inserts invisible to a previous snapshot) advance it.
-- A serializable writer waiting on a changed row must retry authorization.
create table decision_guard (
  singleton boolean primary key default true check (singleton),
  generation bigint not null default 0
);
insert into decision_guard default values;
create function advance_decision_guard() returns trigger language plpgsql as $$
begin
  update decision_guard set generation=generation+1;
  return null;
end $$;
create trigger guard_evidence after insert or update on resource
  for each row when (new.scope='authority' or new.kind in ('Group','Questionnaire','Device'))
  execute function advance_decision_guard();
