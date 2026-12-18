create or replace view public.task_terms as
  select h.slot,h.key,h.version,
    coalesce(array_agg(split_part(t.value,'/_history/',1)) filter(where t.code='tracker'),'{}') as trackers,
    coalesce(array_agg(distinct t.value) filter(where t.code='status'),'{}') as statuses,
    max(t.date_low) filter(where t.code='modified') as modified, r.scope, r.deleted,
    coalesce(array_agg(distinct case when t.code='business-status'
      then row(t.system,t.value)::public.task_coding
      else row(t.system,null::text)::public.task_coding end)
      filter(where t.code='business-status' or (t.code='@system' and t.value='business-status')),'{}') as business_status,
    public.fold_string(max(t.value) filter(where t.code='summary')) as summary,
    max(t.value::numeric) filter(where t.code='priority-order') as priority_rank,
    max(t.value::numeric) filter(where t.code='status-order') as status_rank,
    max(public.task_date_start(t.value)) filter(where t.code='authored-on') as created_at,
    max(public.task_date_start(t.value)) filter(where t.code='due') as due_at,
    min(t.value) filter(where t.code='code') as code_min,
    max(t.value) filter(where t.code='code') as code_max,
    min(t.value) filter(where t.code='identifier') as identifier_min,
    max(t.value) filter(where t.code='identifier') as identifier_max,
    array_agg(t.value) filter(where t.system='https://stoke.exe.xyz/fhir/field/workgroup' and t.code='field') as workgroups,
    array_agg(t.value) filter(where t.system='https://stoke.exe.xyz/fhir/field/specification' and t.code='field') as specifications,
    coalesce(array_agg(split_part(t.value,'/_history/',1)) filter(where t.code='space'),'{}') as spaces,
    max(public.task_date_start(t.value)) filter(where t.code='_lastUpdated') as updated_at
  from index_head h join resource r on r.key=h.key
  left join indexed_term t on h.slot=t.slot and h.key=t.key and (t.code in ('tracker','space','status','modified','_lastUpdated','business-status','summary',
    'priority-order','status-order','authored-on','due','code','identifier')
    or (t.code='@system' and t.value='business-status')
    or (t.code='field' and t.system in
      ('https://stoke.exe.xyz/fhir/field/workgroup','https://stoke.exe.xyz/fhir/field/specification')))
  where h.key like 'Task/%'
  group by h.slot,h.key,r.key;
