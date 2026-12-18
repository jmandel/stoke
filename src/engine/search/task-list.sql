-- Preserve coding pairs. Distinct pairs make each Task contribute at most
-- once per bucket even if the source repeats a coding.
create type task_coding as (system text, value text);
create table task_listing (
  slot uuid, key text collate "C", version integer not null,
  trackers text[] not null, statuses text[] not null, modified timestamptz,
  scope text not null, deleted boolean not null,
  business_status task_coding[] not null,
  summary text, priority_rank numeric, status_rank numeric,
  created_at timestamptz, due_at timestamptz,
  code_min text, code_max text, identifier_min text, identifier_max text,
  workgroups text[], specifications text[], spaces text[] not null,
  updated_at timestamptz,
  -- NULL means absent. Keep repeats and oversized values outside the
  -- B-tree key and recheck them against the array via the empty bucket.
  workgroup text generated always as (case when workgroups is null then null
    when cardinality(workgroups)=1 and octet_length(workgroups[1])<=512 then workgroups[1] else '' end) stored,
  specification text generated always as (case when specifications is null then null
    when cardinality(specifications)=1 and octet_length(specifications[1])<=512 then specifications[1] else '' end) stored,
  tracker text generated always as (case when cardinality(trackers)=1 then trackers[1] end) stored,
  foreign key(key,scope) references resource(key,scope),
  primary key(slot,key),
  foreign key(slot,key) references index_head(slot,key) on delete cascade
);
create index task_by_workgroup on task_listing(slot,workgroup) where workgroup is not null;
create index task_by_specification on task_listing(slot,specification) where specification is not null;
create index task_by_tracker on task_listing(slot,tracker);
alter table task_listing enable row level security;
select install_visibility('task_listing');
create policy live_tasks on task_listing as restrictive for select to engine_reader using (
  slot=(select active from index_state) and not deleted and scope<>'authority'
);
grant select on task_listing to engine_reader;
-- Partial FHIR dates start at midnight UTC, including during bulk restore.
create or replace function task_date_start(v text) returns timestamptz
language sql stable strict set timezone='UTC' as $$
  select (case length(v) when 4 then v||'-01-01' when 7 then v||'-01' else v end)::timestamptz
$$;

create index task_open_tracker on task_listing(slot,tracker,modified desc nulls last,key) include(scope,version)
where not deleted and not (statuses && array['completed','cancelled']::text[]);
-- Other bounded sorts can read the four fixed-size dates and ranks here.
-- Avoid random heap fetches in modification order across all open Tasks.
create index task_open_all on task_listing(slot,modified desc nulls last,key)
include(scope,version,priority_rank,status_rank,created_at,due_at)
where not deleted and not (statuses && array['completed','cancelled']::text[]);
create index if not exists task_all_modified on task_listing(slot,modified desc nulls last,key)
  include(scope,version) where not deleted;
create index if not exists task_all_updated on task_listing(slot,updated_at desc nulls last,key)
  include(scope,version) where not deleted;
