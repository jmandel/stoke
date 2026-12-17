-- Bootstrap with a dedicated migration login in an empty test database.
-- Requires the pre-existing NOLOGIN role engine_reader.
create table binary_store (singleton boolean primary key check(singleton), id uuid not null);
insert into binary_store values (true,gen_random_uuid());
create table resource (
  key text collate "C" primary key,
  kind text not null,
  scope text not null,
  current_version integer not null,
  deleted boolean not null default false,
  unique(key,scope),
  check (key like kind || '/%')
);
create table revision (
  key text collate "C",
  scope text not null,
  foreign key (key,scope) references resource(key,scope),
  version integer not null,
  body text,
  written_by xid8 not null default pg_current_xact_id(),
  recorded timestamptz not null default transaction_timestamp(),
  primary key(key,version)
);
alter table resource add foreign key (key,current_version) references revision(key,version) deferrable initially deferred;
create table term (
  key text collate "C",
  scope text not null,
  foreign key (key,scope) references resource(key,scope),
  ordinal integer not null,
  occurrence integer,
  code text not null,
  value text not null,
  system text,
  words tsvector generated always as (case when code in ('_text','_content') then to_tsvector('simple',value) end) stored,
  folded_digest uuid generated always as (md5(lower(value))::uuid) stored,
  primary key(key,ordinal)
);
-- A composite FK makes the copied owner a database invariant, including
-- on rebuild and restore. The usual batch insert supplies scope directly.
create function inherit_owner() returns trigger language plpgsql as $$
begin
  select scope into strict new.scope from resource where key=new.key;
  return new;
end $$;
create trigger inherit_revision before insert on revision
  for each row when (new.scope is null) execute function inherit_owner();
create trigger inherit_term before insert on term
  for each row when (new.scope is null) execute function inherit_owner();
create index exact_term on term (code,folded_digest,key);
create index owner_terms on term (key,code);
create index resource_scope on resource(kind,scope);
alter table resource enable row level security;
alter table revision enable row level security;
alter table term enable row level security;
-- Install the same policy on base tables and derived indexes whose
-- (key,scope) foreign key proves ownership. No function calls at read time.
create or replace function install_visibility(rel regclass) returns void language plpgsql as $$
begin
    execute format($policy$
      create policy visible on %s for select to engine_reader using (
        scope not in ('authority','identity-contacts','identity-cases','identity-directory')
        and scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
        and (scope='public' or (select current_setting('engine.access',true)::jsonb->'only') is null
          or key in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'only')))
      )
    $policy$,rel);
end $$;
revoke all on function install_visibility(regclass) from public;
select install_visibility('resource');
select install_visibility('revision');
select install_visibility('term');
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
create index history_time on revision(recorded desc,key desc,version desc);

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

-- Transaction admission only. This table must always be empty.
create table write_gate (unused boolean check(false));
