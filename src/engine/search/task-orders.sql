-- Optional pack for bounded open-issue lists. Install together in one
-- transaction after task-list.sql. PostgreSQL maintains these on every
-- edit and generation build. No extra projection or refresh is needed.
create index if not exists task_open_priority on public.task_listing(slot,tracker,priority_rank,key)
  include(scope,version) where not deleted and not (statuses && array['completed','cancelled']::text[]);
create index if not exists task_open_status on public.task_listing(slot,tracker,status_rank,key)
  include(scope,version) where not deleted and not (statuses && array['completed','cancelled']::text[]);
create index if not exists task_open_created on public.task_listing(slot,tracker,created_at desc nulls last,key)
  include(scope,version) where not deleted and not (statuses && array['completed','cancelled']::text[]);
create index if not exists task_open_due on public.task_listing(slot,tracker,due_at,key)
  include(scope,version) where not deleted and not (statuses && array['completed','cancelled']::text[]);

-- Keep variable-width keys out of B-trees when they exceed the size
-- budget. The planner merges the exact order of both disjoint parts.
create index if not exists task_open_summary on public.task_listing(slot,tracker,summary,key)
  include(scope,version) where not deleted and not (statuses && array['completed','cancelled']::text[])
    and coalesce(octet_length(summary),0)<=512;
create index if not exists task_open_summary_long on public.task_listing(slot,tracker)
  where not deleted and not (statuses && array['completed','cancelled']::text[])
    and coalesce(octet_length(summary),0)>512;
create index if not exists task_open_identifier on public.task_listing(slot,tracker,identifier_min,key)
  include(scope,version) where not deleted and not (statuses && array['completed','cancelled']::text[])
    and coalesce(octet_length(identifier_min),0)<=512;
create index if not exists task_open_identifier_long on public.task_listing(slot,tracker)
  where not deleted and not (statuses && array['completed','cancelled']::text[])
    and coalesce(octet_length(identifier_min),0)>512;
