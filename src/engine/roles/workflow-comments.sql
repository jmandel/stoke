-- Only the workflow login may append a revision of a live issue comment.
-- guard_workflow_update and the deferred revision FK also apply here.
create policy create_comment on public.resource for insert to @workflow with check (
  kind='Communication' and scope<>'authority' and current_version=1 and not deleted
);
create policy edit_comment on public.resource for update to @workflow
  using (kind='Communication' and scope<>'authority' and not deleted)
  with check (
    kind='Communication' and scope<>'authority' and not deleted
    and not exists (select from public.revision p
      where p.key=resource.key and p.version=resource.current_version)
  );
create policy append_comment on public.revision for insert to @workflow with check (
  scope<>'authority' and body is not null
  and body::jsonb->>'resourceType'='Communication'
  and 'Communication/'||(body::jsonb->>'id')=key
  and jsonb_array_length(body::jsonb->'partOf')=1
  and body::jsonb #>> '{sender,reference}' ~ '^Practitioner/[A-Za-z0-9.-]{1,64}$'
  and exists (select from public.resource r
    where r.key=revision.key and r.current_version=revision.version
      and r.kind='Communication' and r.scope=revision.scope and not r.deleted)
  and exists (select from public.resource parent
    where parent.key=revision.body::jsonb #>> '{partOf,0,reference}'
      and parent.kind='Task' and parent.scope=revision.scope and not parent.deleted)
  and (version=1 or exists (select from public.revision p
    where p.key=revision.key and p.version=revision.version-1 and p.scope=revision.scope
      and p.body::jsonb->'partOf'=revision.body::jsonb->'partOf'
      and p.body::jsonb->'sender'=revision.body::jsonb->'sender'))
);
