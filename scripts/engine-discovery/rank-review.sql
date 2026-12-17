-- Read-only offline quality check for one positive narrative query per job.
-- Use only the isolated imported lab clone. Do not expose as a search API.
-- Compare complete 20-result windows with the same membership for each arm.
-- Use the job descriptions in review.md, plus unscoped recent minutes.
\set ON_ERROR_STOP on
begin isolation level repeatable read read only;
set local statement_timeout='90s';
set local jit=off;
set local engine.access='{"scopes":["public"]}';
with jobs(job,kind,needle,scope) as (values
  ('a','Composition','minutes','subject=Group/cf-fhiri'),
  ('c','Task','exchange asynchronous',null),
  ('e','Task','search prefixes','space=Group/cf-fhiri'),
  ('g','Task','questionnaire enableWhen',null),
  ('h1','Composition','FHIR Infrastructure','subject=Group/cf-fhiri'),
  ('recent','Composition','minutes',null)
), hits as materialized (
  select job,kind,needle,h.hit_key as key,h.stamp,plainto_tsquery('simple',needle) as q
  from jobs cross join lateral public.text_hits('_text',needle,false,kind,
    case when scope is null then '{}'::text[] else array[scope] end) h
  where (kind='Composition' and h.hit_key like 'Composition/cf-%' and exists
    (select from public.term p where p.key=h.hit_key and p.code='type' and p.value='wiki-page' and p.scope='public'))
     or (kind='Task' and h.hit_key like 'Task/jira-%')
), scores as materialized (
  select h.job,h.key,h.stamp,
    max(ts_rank_cd(t.words,h.q,32)) as raw,
    max(ts_rank_cd(to_tsvector('simple',titles.value),h.q,32)) as title,
    max(ts_rank_cd(t.words,h.q,33)) as normalized
  from hits h join public.text_listing t on t.key=h.key and t.slot=(select active from public.index_state)
    and t.scope='public' and t.code='_text' and t.words @@ h.q
  join public.term titles on titles.key=h.key and titles.scope='public'
    and titles.code=case when h.kind='Task' then 'summary' else 'title' end
  group by h.job,h.key,h.stamp
), ranked as (
  select job,key,stamp,arm,
    row_number() over (partition by job,arm order by score desc,case when arm='date' then stamp end desc nulls last,key) as rank,
    count(*) over (partition by job,arm) as hits
  from scores cross join lateral (values
    ('date',0::numeric),('density',round(((raw+2.0*title)/3.0)::numeric,6)),
    ('length',round(((normalized+2.0*title)/3.0)::numeric,6))
  ) m(arm,score)
), windowed as (
  select * from ranked where rank<=20
)
select job,arm,rank,hits,key,to_char(stamp at time zone 'UTC','YYYY-MM-DD'),t.value
from windowed w join public.term t using(key)
where t.scope='public' and t.code=case when w.key like 'Task/%' then 'summary' else 'title' end
order by job,arm,rank;
rollback;
