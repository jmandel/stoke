-- Identity stewardship is provisioned separately. Neither ordinary workflow
-- SQL nor user-selected scopes may expose private identity history or replay bodies.
create policy no_contacts on resource as restrictive to @workflow,engine_reader
  using (scope not in ('identity-contacts','identity-cases','identity-directory'));
create policy no_contacts on revision as restrictive to @workflow,engine_reader
  using (scope not in ('identity-contacts','identity-cases','identity-directory'));
create policy no_contacts on indexed_term as restrictive to @workflow,engine_reader
  using (scope not in ('identity-contacts','identity-cases','identity-directory'));
alter table receipt enable row level security;
create policy workflow_receipts on receipt to @workflow
  using (operation not like 'identity-contacts:%' and operation not like 'identity-cases:%' and operation not like 'identity-directory:%');
