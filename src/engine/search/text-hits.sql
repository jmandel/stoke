-- The same active-slot, scope and delegated-key checks as narrative_keys.
-- Return only matching keys and instants. The outer plan checks resource RLS.
create or replace function public.text_hits(field text, needle text, phrase boolean, resource_type text, refs text[], choices text[], months date[])
returns table(hit_key text, stamp timestamptz) language sql stable strict security definer
set search_path=pg_catalog,pg_temp
begin atomic
  -- Keep overlap indexable in reusable plans. Only one branch executes.
  select t.key, t.stamp from (
    select * from public.text_listing where cardinality(months)=0 and cardinality(choices)=0
    union all
    select * from public.text_listing where cardinality(months)=0 and cardinality(choices)>0 and tags && choices
    union all
    select * from public.text_listing where cardinality(months)>0
      and array[date_trunc('month', stamp at time zone 'UTC')::date] && months
      and (cardinality(choices)=0 or tags && choices)
  ) t
    where t.slot=(select active from public.index_state)
      and t.code=field
      and t.tags @> (array[resource_type||':'||field] || refs)
      and t.scope not in ('authority','identity-contacts','identity-cases','identity-directory')
      and t.scope in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'scopes'))
      and (
        t.scope='public'
        or (
          (select current_setting('engine.access',true)::jsonb->'only') is null
          and (select current_setting('engine.access',true)::jsonb->'ownerTask') is null
          and not coalesce((select (current_setting('engine.access',true)::jsonb->>'issuesOnly')::boolean), false)
        )
        or (
          (select current_setting('engine.access',true)::jsonb->'only') is not null
          and t.key in (select jsonb_array_elements_text(current_setting('engine.access',true)::jsonb->'only'))
        )
        or (
          (
            (select current_setting('engine.access',true)::jsonb->>'ownerTask') is not null
            or (
              coalesce((select (current_setting('engine.access',true)::jsonb->>'issuesOnly')::boolean), false)
              and t.scope not like 'user:%'
            )
          )
          and public.issue_owned_visible(t.key, t.scope)
        )
      )
      and t.words @@ (case when phrase then phraseto_tsquery('simple',needle)
                            else plainto_tsquery('simple',needle) end);
end;
revoke all on function public.text_hits(text,text,boolean,text,text[],text[],date[]) from public;
grant execute on function public.text_hits(text,text,boolean,text,text[],text[],date[]) to engine_reader;

create or replace function public.text_hits(field text, needle text, phrase boolean, resource_type text, refs text[], choices text[])
returns table(hit_key text, stamp timestamptz) language sql stable strict security invoker
begin atomic
  select * from public.text_hits(field, needle, phrase, resource_type, refs, choices, '{}'::date[]);
end;
revoke all on function public.text_hits(text,text,boolean,text,text[],text[]) from public;
grant execute on function public.text_hits(text,text,boolean,text,text[],text[]) to engine_reader;

create or replace function public.text_hits(field text, needle text, phrase boolean, resource_type text, refs text[])
returns table(hit_key text, stamp timestamptz) language sql stable strict security invoker
begin atomic
  select * from public.text_hits(field, needle, phrase, resource_type, refs, '{}'::text[]);
end;
revoke all on function public.text_hits(text,text,boolean,text,text[]) from public;
grant execute on function public.text_hits(text,text,boolean,text,text[]) to engine_reader;

-- Keep the existing four-argument lookup for clients on the previous plan.
create or replace function public.text_hits(field text, needle text, phrase boolean, resource_type text)
returns table(hit_key text, stamp timestamptz) language sql stable strict security invoker
begin atomic
  select * from public.text_hits(field, needle, phrase, resource_type, '{}'::text[], '{}'::text[]);
end;
revoke all on function public.text_hits(text,text,boolean,text) from public;
grant execute on function public.text_hits(text,text,boolean,text) to engine_reader;
