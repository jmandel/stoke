-- Dedicated database, PG16+. Run once as the non-superuser migration owner.
-- Both application logins have NOINHERIT and may SET ROLE engine_reader.
revoke all on database @database from public;
revoke all on schema public from public;
grant connect on database @database to @reader,@workflow;
grant usage on schema public to engine_reader,@reader,@workflow;
grant select(active,stamp) on index_state to @reader,@workflow;
grant select(slot,definition) on index_build to @reader,@workflow;

-- Authority evidence is never a valid scoped read, even with a malformed grant.
create policy no_authority on resource as restrictive for select to engine_reader using(scope<>'authority');
create policy no_authority on revision as restrictive for select to engine_reader using(scope<>'authority');
create policy no_authority on indexed_term as restrictive for select to engine_reader using(scope<>'authority');

-- Trusted host work before SET LOCAL ROLE. This principal authenticates and
-- resolves memberships across scopes, builds workflow graphs and replays receipts.
grant select on resource,revision,term,indexed_term to @workflow;
create policy host_facts on resource for select to @workflow using (
  kind in ('Basic','Device','Group','Practitioner','Questionnaire','Task',
           'QuestionnaireResponse','Communication','Provenance')
);
create policy host_facts on revision for select to @workflow using (
  split_part(key,'/',1) in ('Basic','Device','Group','Practitioner','Questionnaire','Task',
           'QuestionnaireResponse','Communication','Provenance')
);
create policy host_facts on indexed_term for select to @workflow using (
  scope<>'authority' and slot=(select active from index_state)
);

-- FOR SHARE requires an UPDATE privilege and a visible UPDATE policy.
-- Allow locks, deny all new states on the guards.
alter table index_state enable row level security;
alter table decision_guard enable row level security;
grant select(generation) on decision_guard to @workflow;
grant update(singleton) on index_state,decision_guard to @workflow;
create policy state_read on index_state for select to engine_reader,@reader,@workflow using(true);
create policy state_lock on index_state for update to @workflow using(true) with check(false);
create policy guard_read on decision_guard for select to @workflow using(true);
create policy guard_lock on decision_guard for update to @workflow using(true) with check(false);

-- Existing Tasks may advance by one revision. New resources are only the
-- answer and attribution. Authority, scope and identity remain immutable.
grant insert(key,kind,scope,current_version),update(current_version,deleted) on resource to @workflow;
create policy append_evidence on resource for insert to @workflow with check (
  scope<>'authority' and kind in ('QuestionnaireResponse','Provenance') and current_version=1
);
create policy advance_task on resource for update to @workflow using(true)
  with check (scope<>'authority' and kind='Task' and not deleted);
create function guard_workflow_update() returns trigger language plpgsql as $$
begin
  if old.deleted or new.current_version <> old.current_version+1 then
    raise insufficient_privilege using message='Expected a new version of a live Task';
  end if;
  return new;
end $$;
create trigger guard_workflow_update before update on resource for each row
  when (current_user = @workflow_name) execute function guard_workflow_update();

grant insert(key,scope,version,body,recorded) on revision to @workflow;
create policy append_revision on revision for insert to @workflow with check (
  scope<>'authority' and body is not null and exists (
    select from resource r where r.key=revision.key and r.current_version=revision.version
      and not r.deleted and r.kind in ('Task','QuestionnaireResponse','Provenance')
  )
);

-- Limit projection changes and notifications to revisions of this transaction.
grant insert,delete on term,indexed_term to @workflow;
create policy project_revision on indexed_term for insert to @workflow with check (
  scope<>'authority' and slot=(select active from index_state)
  and exists(select from revision v where v.key=indexed_term.key and v.written_by=pg_current_xact_id())
);
create policy replace_projection on indexed_term for delete to @workflow using (
  scope<>'authority' and slot=(select active from index_state)
  and exists(select from revision v where v.key=indexed_term.key and v.written_by=pg_current_xact_id())
);
grant select,insert on receipt to @workflow;
alter table outbox enable row level security;
grant insert on outbox to @workflow;
create policy enqueue_revision on outbox for insert to @workflow with check (
  exists(select from revision v where v.key=outbox.key and v.version=outbox.version
    and v.written_by=pg_current_xact_id())
);
grant select(id,actor) on event_consumer to @workflow;
grant select,update(lease,attempts,available_at),delete on event_delivery to @workflow;

-- Only these two owner-controlled triggers may populate heads and fanout.
-- No login can create objects in the search path, including temporary objects.
revoke all on function follow_head(),queue_event() from public;
alter function follow_head() set search_path=pg_catalog,public,pg_temp;
alter function follow_head() security definer;
alter function queue_event() set search_path=pg_catalog,public,pg_temp;
alter function queue_event() security definer;
grant update on write_gate to @workflow;
