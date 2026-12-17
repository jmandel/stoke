-- Communication.sent and Composition.date are both single-valued.
-- Partition by generation and resource so all payloads share that instant.
-- A self-join here can rescan an entire date range for every payload before
-- the first ANALYZE. The window also accepts a (slot,key) filter on writes.
create or replace view public.text_terms as
 select slot,key,ordinal,scope,code,stamp,words,
   (array[split_part(key,'/',1)||':'||code] || refs) collate "C" as tags
 from (
   select slot,key,ordinal,scope,code,words,
     -- Keep single-valued references with the text. Search by logical
     -- Type/id includes pinned versions. Absolute and overlong targets
     -- still use the full reference index. Bound individual GIN entries.
     array_agg(code||'='||split_part(value,'/_history/',1))
       filter (where code in ('sender','subject')
         and octet_length(split_part(value,'/_history/',1)) <= 256)
       over (partition by slot,key) as refs,
     max(date_low) filter (where code=case when key like 'Composition/%' then 'date' else 'sent' end)
       over (partition by slot,key) as stamp
   from public.indexed_term
   where code in ('_text','_content','date','sent','sender','subject')
     and (key like 'Composition/%' or key like 'Communication/%')
 ) dated
 where code in ('_text','_content');
