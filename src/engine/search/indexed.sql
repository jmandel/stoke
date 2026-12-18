-- Intersect the type and field with lexemes in one GIN bitmap. Use
-- singleton array containment so ordinary word matches need no heap
-- recheck of the (often toasted) tsvector. Phrases still check positions.
create index if not exists narrative_typed on public.indexed_term
  using gin(words, (array[split_part(key,'/',1)||':'||code]))
  where code in ('_text','_content');
drop index if exists public.narrative_words;

-- PostgreSQL cannot push @@ through the reader's RLS barrier. Limit the
-- privileged operation to matching authorized keys in the active slot.
create or replace function public.narrative_keys(field text, needle text, phrase boolean, resource_type text)
returns setof text language sql stable strict security definer
set search_path=pg_catalog,pg_temp
begin atomic
  select t.key from public.indexed_term t
    where t.slot=(select active from public.index_state)
      and t.code in ('_text','_content') and t.code=field
      and array[split_part(t.key,'/',1)||':'||t.code] @> array[resource_type||':'||field]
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
revoke all on function public.narrative_keys(text,text,boolean,text) from public;
grant execute on function public.narrative_keys(text,text,boolean,text) to engine_reader;

-- LIKE with escaped metacharacters is the literal substring predicate
-- used by :contains. Separate posting lists keep issue summaries out of
-- title probes and vice versa, even with a generic prepared plan.
create extension if not exists pg_trgm;
create index if not exists discovery_typed_title_folded on indexed_term
  using gin(public.fold_string(value) gin_trgm_ops, (array[split_part(key,'/',1)]))
  where code='title';
drop index if exists public.discovery_page_title;
-- Task.description is scalar. Recheck trigram candidates on its normalized
-- listing beside the sort column instead of fetching the mixed term heap.
create index if not exists task_summary_trgm on public.task_listing using gin(summary gin_trgm_ops);
-- Install with the matching title_hits branch in a single transaction.
-- Readers with no such index keep the complete date-ordered walk.
create index if not exists composition_title_trgm on public.composition_listing using gin(title gin_trgm_ops);
-- Let the GIN index intersect independent terms in the same bitmap.
-- Bound planning work on a pasted paragraph. Every remaining term still
-- has to occur on the same visible row, including short fragments.
create or replace function public.title_hits(field text, needle text, max_keys integer, remaining text[], resource_type text)
returns table(hit_key text, version integer, modified timestamptz) language plpgsql stable strict security definer
set search_path=pg_catalog,pg_temp as $$
declare
  probes text[] := '{}';
  checks text[] := '{}';
  term text;
  cond text := '';
begin
  foreach term in array array_prepend(needle, remaining) loop
    term := public.fold_string(term);
    if term ~ '[a-z0-9]{3}' and cardinality(probes) < 6 then
      probes := array_append(probes, '%' || replace(replace(replace(term,'!','!!'),'%','!%'),'_','!_') || '%');
      cond := cond || format(' and t.folded like $3[%s] escape ''!''', cardinality(probes));
    else
      checks := array_append(checks, term);
    end if;
  end loop;
  -- Only the integer position in probes enters the SQL. User strings stay
  -- bound parameters, including the escaped wildcard and escape characters.
  return query execute $q$
  select t.key,t.hit_version,t.stamp from (
    select key,slot,scope,public.fold_string(value) as folded,null::integer as hit_version,null::timestamptz as stamp
      from public.indexed_term where code='title' and $1='title'
      and array[split_part(key,'/',1)] @> case when $2='' then '{}'::text[] else array[$2] end
    union all
    select key,slot,scope,title,l.version,l.stamp from public.composition_listing l
      where $1='page' and $2='Composition'
    union all
    select key,slot,scope,summary,l.version,l.modified from public.task_listing l
      where $1='summary' and $2 in ('','Task') and not deleted
  ) t
    where t.slot=(select active from public.index_state)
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
$q$ || cond || $q$
      and not exists (select from unnest($4) as required(word)
                      where (strpos(t.folded,required.word) > 0) is not true)
    limit nullif($5,0)
$q$ using field,resource_type,probes,checks,max_keys;
end;
$$;
revoke all on function public.title_hits(text,text,integer,text[],text) from public;
grant execute on function public.title_hits(text,text,integer,text[],text) to engine_reader;
drop index if exists public.discovery_issue_summary;

create or replace function public.title_keys(field text, needle text, max_keys integer, remaining text[], resource_type text)
returns setof text language sql stable strict security invoker
set search_path=pg_catalog,pg_temp
begin atomic
  select hit_key from public.title_hits(field,needle,max_keys,remaining,resource_type);
end;
revoke all on function public.title_keys(text,text,integer,text[],text) from public;
grant execute on function public.title_keys(text,text,integer,text[],text) to engine_reader;

create or replace function public.title_keys(field text, needle text, max_keys integer, remaining text[])
returns setof text language sql stable strict
set search_path=pg_catalog,pg_temp
begin atomic
  select k from public.title_keys(field,needle,max_keys,remaining,'') as keys(k);
end;
revoke all on function public.title_keys(text,text,integer,text[]) from public;
grant execute on function public.title_keys(text,text,integer,text[]) to engine_reader;

create or replace function public.title_keys(field text, needle text)
returns setof text language sql stable strict security invoker
set search_path=pg_catalog,pg_temp
begin atomic
  select k from public.title_keys(field,needle,0,'{}'::text[]) as keys(k);
end;
revoke all on function public.title_keys(text,text) from public;
grant execute on function public.title_keys(text,text) to engine_reader;

-- Cover facet values without fetching whole term pages for large Task sets.
-- Bound the combined size of variable-width attributes even for arbitrary
-- codes, scopes and reference URLs. The overflow arm reads exact heap values.
create index if not exists task_facet_values on public.indexed_term(slot,code,key) include(scope,system,value)
  where key >= 'Task/' and key < 'Task0' and code not in ('_text','_content','summary')
    and octet_length(value)+octet_length(coalesce(system,''))+
      octet_length(scope)+octet_length(code)+octet_length(key) <= 1800;
create index if not exists task_facet_overflow on public.indexed_term(slot,code,key)
  where key >= 'Task/' and key < 'Task0' and code not in ('_text','_content','summary')
    and octet_length(value)+octet_length(coalesce(system,''))+
      octet_length(scope)+octet_length(code)+octet_length(key) > 1800;
