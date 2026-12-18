-- Queries for Type/id include Type/id/_history/* as well as exact_term.
-- Index the target range, not just the source key. Cap B-tree entries
-- because arbitrary strings and external URLs may also contain /_history/.
create index if not exists versioned_reference on indexed_term(code,value collate "C")
  where code not in ('_content','_text') and value like '%/!_history/%' escape '!'
    and octet_length(value)<=512;
create index if not exists oversized_reference on indexed_term(code)
  where code not in ('_content','_text') and value like '%/!_history/%' escape '!'
    and octet_length(value)>512;
-- Incoming edges for delete integrity: current heads only, B-tree keyed by
-- (target, source_key). Replaces full-history GIN on revision.
drop index if exists public.revision_references;
create table if not exists public.current_reference (
  target text collate "C" not null,
  source_key text collate "C" not null,
  source_scope text not null,
  foreign key (source_key, source_scope) references public.resource(key, scope) on update cascade on delete cascade
);
create index if not exists current_reference_target on public.current_reference (target);
create index if not exists current_reference_source on public.current_reference (source_key);
revoke all on public.current_reference from public, engine_reader;

create or replace function public.extract_current_references(doc text)
returns setof text language sql immutable strict parallel safe
set search_path=pg_catalog,pg_temp
begin atomic
  select distinct r.ref
  from jsonb_path_query(doc::jsonb, 'lax $.**.reference') as elem,
       lateral (select elem #>> '{}' as ref) r
  where jsonb_typeof(elem) = 'string'
    and r.ref is not null
    and left(r.ref, 1) <> '#'
    and strpos(r.ref, '/_history/') = 0;
end;
revoke all on function public.extract_current_references(text) from public;

create or replace function public.sync_current_references_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  head_deleted boolean;
  head_scope text;
begin
  select deleted, scope into head_deleted, head_scope
  from public.resource where key = new.key and current_version = new.version;
  if not found then
    return null;
  end if;
  delete from public.current_reference where source_key = new.key;
  if not head_deleted and new.body is not null then
    insert into public.current_reference(target, source_key, source_scope)
    select target, new.key, head_scope
    from public.extract_current_references(new.body) as target;
  end if;
  return null;
end $$;
revoke all on function public.sync_current_references_revision() from public;
drop trigger if exists current_reference_revision on public.revision;
create trigger current_reference_revision after insert or update of body on public.revision
  for each row execute function public.sync_current_references_revision();

create or replace function public.sync_current_references_resource() returns trigger
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  rev_body text;
begin
  if new.deleted then
    delete from public.current_reference where source_key = new.key;
    return null;
  end if;
  if old.deleted or old.current_version <> new.current_version then
    select body into rev_body from public.revision
    where key = new.key and version = new.current_version;
    if found then
      delete from public.current_reference where source_key = new.key;
      if rev_body is not null then
        insert into public.current_reference(target, source_key, source_scope)
        select target, new.key, new.scope
        from public.extract_current_references(rev_body) as target;
      end if;
    end if;
  end if;
  return null;
end $$;
revoke all on function public.sync_current_references_resource() from public;
drop trigger if exists current_reference_resource on public.resource;
create trigger current_reference_resource after update of current_version, deleted on public.resource
  for each row execute function public.sync_current_references_resource();

truncate public.current_reference;
insert into public.current_reference(target, source_key, source_scope)
select ref, r.key, r.scope
from public.resource r
join public.revision v on v.key = r.key and v.version = r.current_version
cross join lateral public.extract_current_references(v.body) as ref
where not r.deleted and v.body is not null;
analyze public.current_reference;
