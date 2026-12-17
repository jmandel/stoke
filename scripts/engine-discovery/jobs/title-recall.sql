-- Offline known-item study on a disposable PG16 capacity clone. Only
-- aggregate results leave this transaction. No writes to the FHIR indexes.
\set ON_ERROR_STOP on
begin isolation level repeatable read;
set local jit = off;
set local statement_timeout = '300s';
set local search_path = pg_temp, pg_catalog;
select definition, stamp, active from public.index_state join public.index_build on slot=active
where building is null and current_database() ~ '^journey_[0-9a-f]{32}$' \gset
\echo Definition :definition stamp :stamp
set local role engine_reader;
select set_config('engine.access','{"actor":"anonymous","epoch":"public","scopes":["public"]}',true);
set local client_min_messages = warning;
create temp table titles on commit drop as
with visible as (
  select key, 'pages' as surface, case when title ~* '\mminutes\M' then 'minutes' else 'other pages' end as cohort,
    stamp as modified, title
  from public.composition_listing where slot=:'active' and scope='public' and key like 'Composition/cf-%'
  union all
  select key, 'issues', case when tracker='Basic/tracker-fhir' then 'FHIR' else 'other issues' end, modified, summary
  from public.task_listing where slot=:'active' and scope='public' and not deleted and key like 'Task/jira-%'
), normalized as (
  select key, surface, cohort, modified, trim(regexp_replace(lower(title), '[^[:alnum:]]+', ' ', 'g')) as phrase
  from visible
)
select *, to_tsvector('simple',phrase) words, to_tsvector('english',phrase) stems from normalized;
create unique index on titles(key);
create index on titles using gin(words);
create index on titles using gin(stems);
analyze titles;
select cohort,count(*) as searchable from titles group by 1 order by 1;

-- An allowed vocabulary can depend on audience. Only use this snapshot's
-- visible titles. A corrected word is never supplied by the sample key.
create temp table vocabulary on commit drop as
select surface,word,count(*) as frequency
from (select surface,unnest(tsvector_to_array(words)) as word from titles) v group by surface,word;
create unique index on vocabulary(surface,word);
analyze vocabulary;

-- What does the unknown-only rule miss? Enumerate ambiguous transpositions
-- without guessing the searcher's intent or logging a rare imported term.
create temp table turns on commit drop as
  select v.surface,v.word,v.frequency, w.word as suggestion,w.frequency as support
  from vocabulary v cross join lateral generate_series(1,length(v.word)-1) i
  join vocabulary w on w.surface=v.surface
    and w.word=overlay(v.word placing reverse(substr(v.word,i,2)) from i for 2)
  where v.word ~ '^[a-z]{5,32}$' and v.frequency<=2 and w.frequency>=20*v.frequency;
select surface,count(*) as possible_swaps,count(distinct word) as rare_words,
  count(*) filter(where frequency=1) as occurs_once,count(*) filter(where support>=100) as frequent_neighbor,
  max(frequency) filter(where word='mintues' and suggestion='minutes') as typo,
  max(support) filter(where word='mintues' and suggestion='minutes') as corrected
from turns group by surface order by surface;
-- Common English counterexamples. Never output new imported terms here.
select surface,count(*) as ambiguous_controls from turns
where (word,suggestion) in (('filed','field'),('nuclear','unclear'),('potions','options'),('trail','trial'))
group by surface;


-- Generate repeatable corruptions of varied, real titles. A query retains
-- all title tokens, including dates. One occurrence is changed at a time.
create temp table pairs (kind text, a text, b text) on commit drop;
insert into pairs values
  ('abbreviation','implementation guide','ig'), ('abbreviation','work group','wg'),
  ('abbreviation','working group meeting','wgm'), ('abbreviation','international patient access','ipa'),
  ('abbreviation','structured data capture','sdc'), ('abbreviation','asynchronous','async'),
  ('vocabulary','delete','remove'), ('vocabulary','change','update'),
  ('vocabulary','create','add'), ('vocabulary','allow','permit'),
  ('vocabulary','error','failure'), ('vocabulary','deprecated','obsolete');
insert into pairs select kind,b,a from pairs;
create temp table sample on commit drop as
with pool as materialized (
  select key, cohort, surface, phrase
  from titles where length(phrase) between 10 and 160
    and cardinality(string_to_array(phrase,' ')) between 3 and 24
), edits as (
  select p.*, kind, trim(overlay(' '||phrase||' ' placing ' '||b||' '
    from strpos(' '||phrase||' ',' '||a||' ') for length(a)+2)) as attempt
  from pool p join pairs on strpos(' '||phrase||' ',' '||a||' ')>0
  union all
  select p.*, 'drop-s', regexp_replace(phrase,'\m([a-z]{4,})s\M','\1')
    from pool p where phrase ~ '\m[a-z]{4,}s\M'
  union all
  select p.*, 'transposition', regexp_replace(phrase,'\m([a-z])([a-z])([a-z])([a-z]{2,})\M','\1\3\2\4')
    from pool p where phrase ~ '\m[a-z]{5,}\M'
), candidates as (
  select distinct on (cohort,kind,key) cohort,surface,kind,key,phrase,attempt
    from edits where phrase<>attempt order by cohort,kind,key,md5(attempt)
), chosen as (
  select *,row_number() over(partition by cohort,kind order by md5('r118/'||key),key) as n from candidates
)
select cohort,surface,kind,key,phrase,attempt,'full' as style from chosen where n<=64;
-- Memorized fragments retain the change and at most one unchanged word on
-- either side. Require the full word/phrase to survive in both directions.
insert into sample
with split as (
  select cohort,surface,kind,key,string_to_array(phrase,' ') a,string_to_array(attempt,' ') b from sample
), bounds as (
  select *, (select min(i) from generate_series(1,cardinality(a)) i where a[i] is distinct from b[i]) as start,
    (select min(i) from generate_series(0,cardinality(a)-1) i
      where a[cardinality(a)-i] is distinct from b[cardinality(b)-i]) as tail from split
)
select cohort,surface,kind,key,array_to_string(a[greatest(1,start-1):cardinality(a)-tail+1],' '),
  array_to_string(b[greatest(1,start-1):cardinality(b)-tail+1],' '),'fragment'
from bounds where start is not null and tail is not null and (start>2 or tail>1);
-- Keep the target identity, change type and original phrase out of the
-- retrieval input. Share one retrieval for identical queries.
create temp table queries on commit drop as
select row_number() over(order by surface,q) as id, surface,q
from (select surface, attempt as q from sample union select surface, phrase from sample) s;
-- A hand-typed transposition from the user report, independent of sampling.
insert into queries select max(id)+1,'pages','mintues' from queries where not exists
  (select from queries where surface='pages' and q='mintues') having count(*)>0;
-- Compare with the stock substring finder, including recent-first ordering.
-- Exclude unimported rows before LIMIT. This is not the full masthead.
create temp table contains_hits on commit drop as
select c.id,h.hit_key as key,h.modified from queries c cross join lateral (
  select string_to_array(c.q,' ') as terms
) f cross join lateral (
  select hit_key,modified from public.title_hits(
    case when c.surface='pages' then 'page' else 'summary' end,terms[1],0,terms[2:],
    case when c.surface='pages' then 'Composition' else 'Task' end)
  where hit_key like case when c.surface='pages' then 'Composition/cf-%' else 'Task/jira-%' end
  order by modified desc nulls last,hit_key limit 10
) h;
create unique index on contains_hits(id,key);
analyze contains_hits;
create temp table probes on commit drop as
select c.id, c.surface, 'simple' as arm, plainto_tsquery('simple',q) needle from queries c
union all
select c.id,c.surface,'english',plainto_tsquery('english',q) from queries c;
-- Swap an unknown word. Study known rare words as a separate last tier.
-- These are possible suggestions, never replacements of the input.
insert into probes
with tokens as (
  select c.id,c.surface,c.q,t.word from queries c cross join lateral
    unnest(tsvector_to_array(to_tsvector('simple',q))) t(word)
  where word ~ '^[a-z]{5,32}$' and not exists
    (select from vocabulary v where v.surface=c.surface and v.word=t.word)
), swaps as (
  select *,overlay(word placing reverse(substr(word,i,2)) from i for 2) correction
  from tokens cross join lateral generate_series(1,length(word)-1) i
)
select s.id,s.surface,'swap',
  plainto_tsquery('simple',replace(' '||s.q||' ',' '||s.word||' ',' '||s.correction||' '))
from swaps s join vocabulary v on v.surface=s.surface and v.word=s.correction;
insert into probes
select c.id,c.surface,'rare',plainto_tsquery('simple',
  replace(' '||q||' ',' '||t.word||' ',' '||t.suggestion||' '))
from queries c cross join lateral unnest(tsvector_to_array(to_tsvector('simple',q))) w(word)
join turns t on t.surface=c.surface and t.word=w.word;
insert into probes
select c.id,c.surface,'alias',plainto_tsquery('simple',replace(' '||q||' ',' '||a||' ',' '||b||' '))
from queries c join pairs on strpos(' '||q||' ',' '||a||' ')>0;
analyze probes;
-- Keep native substring hits first and in their original order. Only
-- produce alternatives if a slot remains. Retain ten candidates per
-- probe before deduplication, ranking each by the same score and ties.
create temp table hits on commit drop as
select p.id,p.arm,h.* from probes p cross join lateral (
  select t.key,t.modified,ts_rank_cd(t.words,p.needle,1) score from titles t
  where t.surface=p.surface and t.words @@ p.needle
  order by score desc,modified desc nulls last,key limit 10
) h where p.arm<>'english' and (select count(*) from contains_hits x where x.id=p.id)<10
union all
select p.id,p.arm,h.* from probes p cross join lateral (
  select t.key,t.modified,ts_rank_cd(t.stems,p.needle,1) score from titles t
  where t.surface=p.surface and t.stems @@ p.needle
  order by score desc,modified desc nulls last,key limit 10
) h where p.arm='english' and (select count(*) from contains_hits x where x.id=p.id)<10
union all
select id,'literal',key,modified,0::real from contains_hits;
create temp table ranked on commit drop as
with combined as (
  select distinct on(id,key) id,key,arm,score,modified,case arm
    when 'literal' then 0 when 'simple' then 1 when 'english' then 2 when 'swap' then 3 when 'alias' then 4 else 5 end as tier
  from hits order by id,key,tier,score desc
), ordered as (
  select id,key,arm,row_number() over(partition by id order by tier,score desc,modified desc nulls last,key) pos
  from combined
)
select * from ordered where pos<=10;
do $$
begin
  if not exists (select from sample) or exists (
    (select id,key,row_number() over(partition by id order by score desc,modified desc nulls last,key) from hits where arm='literal')
    except (select id,key,pos from ranked where arm='literal')
  ) then raise exception 'Empty sample or changed exact prefix'; end if;
end $$;

-- Clean counts unmodified queries using the native title finder.
with targets as (
  select s.cohort, s.style, s.kind,s.key,clean.key as original,r.arm,r.pos,x.key as literal,
    not exists(select from contains_hits h where h.id=q.id) as empty
  from sample s join queries c on c.q=s.phrase and c.surface=s.surface
  join queries q on q.q=s.attempt and q.surface=s.surface
  left join contains_hits x on x.id=q.id and x.key=s.key
  left join contains_hits clean on clean.id=c.id and clean.key=s.key
  left join ranked r on r.id=q.id and r.key=s.key
)
select style,coalesce(cohort,'all') cohort,kind,count(*) attempts,count(original) clean,count(literal) as literal,
  count(*) filter(where empty) as empty,count(pos) filter(where empty) as rescued,
  count(*) filter(where arm='simple') as added_simple,
  count(*) filter(where arm='english') as added_stem,
  count(*) filter(where arm='swap') as added_swap,
  count(*) filter(where arm='alias') as added_alias,
  count(*) filter(where arm='rare') as added_rare,
  count(pos) as final_hits,count(*) filter(where pos=1) as first_hits
from targets group by grouping sets ((style,kind),(style,kind,cohort)) order by 1,2,3;
select arm,count(*) as results,count(*) filter(where cohort='minutes') as minutes
from queries join ranked using(id) join titles using(key,surface)
where surface='pages' and q='mintues' group by arm order by arm;
rollback;
