-- A direct group membership check needs every occurrence for one person.
-- Preserve the original member records (periods, modifiers, inactive flags).
-- Rosters with identifiers may require validation across all terms and must
-- still be evaluated as a unit. This private relation grants no permissions.
create table if not exists public.authority_member (
  key text collate "C", version integer not null, person text collate "C",
  evidence text not null,
  primary key(key,person),
  foreign key(key,version) references public.revision(key,version) on delete cascade
);
revoke all on public.authority_member from public, engine_reader;

-- Co-chair validation can depend on other members. Never reduce such a roster.
create or replace function public.direct_members(g jsonb)
returns table(person text, evidence text) language sql immutable strict
set search_path=pg_catalog,pg_temp
begin atomic
  select ref,
    jsonb_build_object('resourceType','Group','active',g->'active',
      'actual',g->'actual','type',g->'type','member',jsonb_agg(m))::text
  from (
    select m,m#>>'{entity,reference}' as ref
    from jsonb_array_elements(case when g->>'resourceType'='Group'
      and not (g ? 'identifier') and not (g ? 'modifierExtension')
      and jsonb_typeof(g->'member')='array' then g->'member' end) m
  ) entries
  where ref ~ '^Practitioner/[A-Za-z0-9.-]{1,64}$' group by ref;
end;
revoke all on function public.direct_members(jsonb) from public;

create or replace function public.refresh_authority_members() returns trigger
language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  if not exists (select from public.resource where key=new.key and current_version=new.version) then
    return null;
  end if;
  delete from public.authority_member where key=new.key;
  insert into public.authority_member(key,version,person,evidence)
    select new.key,new.version,person,evidence from public.direct_members(new.body::jsonb);
  return null;
end
$$;
revoke all on function public.refresh_authority_members() from public;
create or replace trigger project_members after insert on public.revision
  for each row when (new.scope='authority' and new.key like 'Group/%')
  execute function public.refresh_authority_members();

-- Run inside one migration transaction. Installing the trigger excludes
-- competing inserts through the end of the current-head backfill.
delete from public.authority_member;
insert into public.authority_member(key,version,person,evidence)
  select r.key,r.current_version,m.person,m.evidence
  from public.resource r join public.revision v on v.key=r.key and v.version=r.current_version
  cross join lateral public.direct_members(v.body::jsonb) m
  where r.scope='authority' and r.kind='Group' and not r.deleted;

-- Replace the historical expression indexes before changing their functions.
drop index if exists public.policy_by_audience, public.policy_by_scope;

-- These selectors only narrow the input to the ordinary policy evaluator.
-- Co-chair evidence requires a full roster. Groups reduced to one person's
-- evidence never have identifiers and cannot be qualifying rosters.
drop function if exists public.policy_audience(text), public.policy_scopes(text);
-- Parse each body once. A tombstone has no extensions and empty postings.
create or replace function public.policy_fields(doc jsonb)
returns table(audiences text[], scopes text[], root text)
language sql immutable set search_path=pg_catalog,pg_temp
begin atomic
  select coalesce(array_agg(case e->>'url'
      when 'https://stoke.exe.xyz/fhir/StructureDefinition/read-policy-signed-in' then '*'
      when 'https://stoke.exe.xyz/fhir/StructureDefinition/read-policy-cochair' then '@cochair'
      when 'https://stoke.exe.xyz/fhir/StructureDefinition/read-policy-member' then 'Group/verified-hl7-members'
      else e#>>'{valueReference,reference}' end order by n), '{}'),
    coalesce(array_agg(e->>'valueString' order by n)
      filter (where e->>'url'='https://stoke.exe.xyz/fhir/StructureDefinition/read-policy-scope'), '{}'),
    doc#>>'{subject,reference}'
  from jsonb_array_elements(case when jsonb_typeof(doc->'extension')='array'
    then doc->'extension' end) with ordinality as ext(e,n);
end;
revoke all on function public.policy_fields(jsonb) from public;

-- Limit postings to current Basic heads. Never duplicate the policy body.
create table if not exists public.authority_policy (
  key text collate "C" primary key,
  version integer not null,
  audiences text[] collate "C" not null,
  scopes text[] collate "C" not null,
  root text collate "C",
  foreign key(key,version) references public.revision(key,version) on delete cascade
);
revoke all on public.authority_policy from public, engine_reader;
create index if not exists authority_audience on public.authority_policy using gin(audiences) with (fastupdate=off);
create index if not exists authority_scopes on public.authority_policy using gin(scopes) with (fastupdate=off);

create or replace function public.refresh_authority_policy() returns trigger
language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  if exists(select from public.resource where key=new.key and current_version=new.version) then
    insert into public.authority_policy(key,version,audiences,scopes,root)
      select new.key,new.version,f.* from public.policy_fields(new.body::jsonb) f
      on conflict(key) do update set version=excluded.version,audiences=excluded.audiences,
        scopes=excluded.scopes,root=excluded.root;
  end if;
  return null;
end
$$;
revoke all on function public.refresh_authority_policy() from public;
create or replace trigger project_policy after insert on public.revision
  for each row when (new.scope='authority' and new.key like 'Basic/%')
  execute function public.refresh_authority_policy();

drop trigger if exists prevent_missing_policy on public.authority_policy;
delete from public.authority_policy;
insert into public.authority_policy(key,version,audiences,scopes,root)
  select v.key,v.version,f.*
  from public.resource r join public.revision v on v.key=r.key and v.version=r.current_version
  cross join lateral public.policy_fields(v.body::jsonb) f
  where r.scope='authority' and r.kind='Basic';

-- Absence of a competing policy could turn a denial into a grant. The
-- head is written before the revision, so check coverage at commit.
create or replace function public.require_authority_policy() returns trigger
language plpgsql set search_path=pg_catalog,pg_temp as $$
declare
  k text := case when tg_table_name='authority_policy' then old.key else new.key end;
begin
  if exists (
    -- Isolate the current version before parsing JSON. With a deep history
    -- the planner can otherwise evaluate both selectors on every revision
    -- of k for each deferred event, even though only one version can match.
    with head as materialized (
      select r.current_version, v.body, p.version, p.audiences, p.scopes, p.root
      from public.resource r
      left join public.authority_policy p on p.key=r.key
      left join public.revision v on v.key=r.key and v.version=r.current_version
      where r.key=k and r.scope='authority' and r.kind='Basic'
    )
    select from head h left join lateral public.policy_fields(h.body::jsonb) f on true
    where h.version is distinct from h.current_version
      or h.audiences is distinct from f.audiences
      or h.scopes is distinct from f.scopes
      or h.root is distinct from f.root
  ) then
    raise exception 'Missing or inconsistent authority policy projection' using errcode='23503';
  end if;
  return null;
end
$$;
revoke all on function public.require_authority_policy() from public;
drop trigger if exists require_current_policy on public.resource;
create constraint trigger require_current_policy after insert or update on public.resource
  deferrable initially deferred for each row when (new.scope='authority' and new.kind='Basic')
  execute function public.require_authority_policy();
create constraint trigger prevent_missing_policy after update or delete on public.authority_policy
  deferrable initially deferred for each row execute function public.require_authority_policy();

-- Only the trusted workflow login may request candidate facts. Include
-- every competing policy for a matched scope, even with an invalid root.
-- This definer function cannot be inlined into the caller. A static
-- RETURN QUERY lets PostgreSQL reuse its inner plan while reading fresh
-- evidence under each caller's snapshot. Never retain a grant here.
create or replace function public.read_policy_candidates(audiences text[])
returns table(key text, version integer, body text, live_scope text)
language plpgsql stable strict security definer set search_path=pg_catalog,pg_temp
as $$
begin
  return query
  with matched as (
    select distinct unnest(p.scopes) as scope from public.authority_policy p
    where p.audiences && $1
  ),
  -- Expand to every competing policy before touching revision bodies.
  -- Otherwise a plan driven by resource(kind,scope) can read every
  -- authority Basic revision even for a single matched scope.
  candidates as materialized (
    select p.key,p.version,p.root from public.authority_policy p
    where p.scopes && array(select scope from matched)
  )
  select v.key,v.version,v.body,root.scope
  from candidates p
  join public.resource r on r.key=p.key and r.scope='authority' and r.kind='Basic'
    and r.current_version=p.version and not r.deleted
  join public.revision v on v.key=p.key and v.version=p.version
  left join public.resource root on root.key=p.root and root.kind in ('Group','Basic') and not root.deleted;
end;
$$;
revoke all on function public.read_policy_candidates(text[]) from public, engine_reader;
