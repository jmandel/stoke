-- Idempotent migration: move any legacy Subscription rows & tombstones into
-- the ungranted `system:subscription` scope so PG16 allow-list RLS isolates
-- them from all public, user, agent, and operator queries.
begin;
lock table public.write_gate in share row exclusive mode;
alter table public.revision alter constraint revision_key_scope_fkey deferrable initially immediate;
alter table public.indexed_term alter constraint term_key_scope_fkey deferrable initially immediate;
set constraints public.revision_key_scope_fkey, public.term_key_scope_fkey deferred;

update public.resource
   set scope = 'system:subscription'
 where kind = 'Subscription'
   and scope <> 'system:subscription';

update public.revision rev
   set scope = 'system:subscription'
  from public.resource r
 where rev.key = r.key
   and r.kind = 'Subscription'
   and rev.scope <> 'system:subscription';

update public.indexed_term t
   set scope = 'system:subscription'
  from public.resource r
 where t.key = r.key
   and r.kind = 'Subscription'
   and t.scope <> 'system:subscription';

do $$
begin
  if to_regclass('public.current_reference') is not null then
    update public.current_reference cr
       set source_scope = 'system:subscription'
      from public.resource r
     where cr.source_key = r.key
       and r.kind = 'Subscription'
       and cr.source_scope <> 'system:subscription';
  end if;
end $$;

set constraints public.revision_key_scope_fkey, public.term_key_scope_fkey immediate;
commit;
