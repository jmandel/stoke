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
) with (toast_tuple_target = 128);
alter table resource add foreign key (key,current_version) references revision(key,version) deferrable initially deferred;
create table attachment_blob (
  sha256 bytea primary key,
  encoding smallint not null check (encoding in (0, 1)),
  raw_size integer not null check (raw_size >= 0),
  payload bytea not null
);
alter table attachment_blob alter column payload set storage external;
revoke all on attachment_blob from public, engine_reader;
create or replace function public.fetch_attachment_blobs(hashes text[])
returns table(hex text, encoding smallint, payload bytea)
language sql stable strict security definer
set search_path=pg_catalog,pg_temp
begin atomic
  select encode(b.sha256, 'hex') as hex, b.encoding, b.payload
  from public.attachment_blob b
  where b.sha256 = any(array(select decode(h, 'hex') from unnest(hashes) as h));
end;
revoke all on function public.fetch_attachment_blobs(text[]) from public;
grant execute on function public.fetch_attachment_blobs(text[]) to engine_reader;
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
  folded_digest uuid generated always as (
    case
      when code in ('_text','_content','@whole','@outline','recorded','authored','authored-on','modified','sent','received','date','period','due','when','_lastUpdated')
        or code like '@text:%'
      then null
      else md5(lower(value))::uuid
    end
  ) stored,
  primary key(key,code,ordinal)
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
create index exact_term on term (code,folded_digest,(split_part(key,'/',1))) where folded_digest is not null;
create index resource_scope on resource(kind,scope);
create index resource_scope_nonpublic on resource (scope, key) where scope <> 'public' and not deleted;
alter table resource enable row level security;
alter table revision enable row level security;
alter table term enable row level security;
-- Single-owner issue membership maintained incrementally on revision writes.
-- Tasks own themselves; Communications/QuestionnaireResponses belong to one Task
-- only if every non-tombstone revision in their history points solely to that Task.
-- A NULL owner_task marks a permanently tainted (shared or reparented) record.
create table resource_owner_task (
  key text collate "C" primary key,
  scope text not null,
  owner_task text collate "C",
  live boolean not null default true,
  foreign key (key, scope) references resource(key, scope) on update cascade on delete cascade
);
revoke all on resource_owner_task from public, engine_reader;

create or replace function extract_owner_task(row_key text, body text) returns text
language sql immutable strict parallel safe set search_path=pg_catalog,pg_temp
begin atomic
  select case
    when row_key like 'Task/%' then row_key
    when row_key like 'Communication/%' then
      case when jsonb_typeof(body::jsonb->'partOf') = 'array'
            and jsonb_array_length(body::jsonb->'partOf') = 1
            and (body::jsonb->'partOf'->0->>'reference') ~ '^Task/[A-Za-z0-9.-]{1,64}$'
        then body::jsonb->'partOf'->0->>'reference'
        else null end
    when row_key like 'QuestionnaireResponse/%' then
      case when (body::jsonb->'subject'->>'reference') ~ '^Task/[A-Za-z0-9.-]{1,64}$'
        then body::jsonb->'subject'->>'reference'
        else null end
    else null
  end;
end;
revoke all on function extract_owner_task(text, text) from public;

create or replace function sync_owner_task_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  owner text;
  head_deleted boolean;
begin
  if new.body is null then
    return null;
  end if;
  owner := public.extract_owner_task(new.key, new.body);
  select deleted into head_deleted from public.resource where key = new.key;
  insert into public.resource_owner_task(key, scope, owner_task, live)
  values (new.key, new.scope, owner, not coalesce(head_deleted, false))
  on conflict (key) do update set
    owner_task = case
      when public.resource_owner_task.owner_task is not null
        and public.resource_owner_task.owner_task = excluded.owner_task
      then public.resource_owner_task.owner_task
      else null
    end,
    live = not coalesce(head_deleted, false);
  return null;
end $$;
revoke all on function sync_owner_task_revision() from public;
create trigger owner_task_revision after insert or update of body on revision
  for each row when (new.key like 'Task/%' or new.key like 'Communication/%' or new.key like 'QuestionnaireResponse/%')
  execute function sync_owner_task_revision();

create or replace function sync_owner_task_resource() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  update public.resource_owner_task set live = not new.deleted where key = new.key;
  return null;
end $$;
revoke all on function sync_owner_task_resource() from public;
create trigger owner_task_resource after update of deleted on resource
  for each row when (new.kind in ('Task', 'Communication', 'QuestionnaireResponse'))
  execute function sync_owner_task_resource();

create or replace function public.issue_owned_visible(row_key text, row_scope text) returns boolean
language sql stable strict security definer set search_path=pg_catalog,pg_temp
begin atomic
  select exists (
    select from public.resource_owner_task o
    join public.resource_owner_task t
      on t.key = o.owner_task and t.scope = o.scope and t.owner_task = t.key and t.live
    where o.key = row_key
      and o.scope = row_scope
      and o.live
      and o.owner_task is not null
      and (
        o.owner_task = (current_setting('engine.access', true)::jsonb->>'ownerTask')
        or (
          coalesce((current_setting('engine.access', true)::jsonb->>'issuesOnly')::boolean, false)
          and row_scope not like 'user:%'
        )
      )
  );
end;
revoke all on function public.issue_owned_visible(text, text) from public;
grant execute on function public.issue_owned_visible(text, text) to engine_reader;

-- Install the same policy on base tables and derived indexes whose
-- (key,scope) foreign key proves ownership. Normal unrestricted reads
-- short-circuit via InitPlan constants without touching resource_owner_task.
create or replace function install_visibility(rel regclass) returns void language plpgsql as $$
begin
    execute format($policy$
      create policy visible on %s for select to engine_reader using (
        scope not in ('authority','identity-contacts','identity-cases','identity-directory')
        and scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
        and (
          scope='public'
          or (
            (select current_setting('engine.access',true)::jsonb->'only') is null
            and (select current_setting('engine.access',true)::jsonb->'ownerTask') is null
            and not coalesce((select (current_setting('engine.access',true)::jsonb->>'issuesOnly')::boolean), false)
          )
          or (
            (select current_setting('engine.access',true)::jsonb->'only') is not null
            and key in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'only'))
          )
          or (
            (
              (select current_setting('engine.access',true)::jsonb->>'ownerTask') is not null
              or (
                coalesce((select (current_setting('engine.access',true)::jsonb->>'issuesOnly')::boolean), false)
                and scope not like 'user:%%'
              )
            )
            and public.issue_owned_visible(key, scope)
          )
        )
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
create index practitioner_profile_redirect on revision (key, version)
  where key >= 'Practitioner/' and key < 'Practitioner0' and scope = 'public'
    and position('https://stoke.exe.xyz/fhir/StructureDefinition/profile-destination' in body) > 0;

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
  for each row when (new.scope='authority')
  execute function advance_decision_guard();

-- Transaction admission only. This table must always be empty.
create table write_gate (unused boolean check(false));
