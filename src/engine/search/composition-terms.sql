create or replace view public.composition_terms as
 select h.slot,h.key,h.version,t.scope,public.fold_string(max(t.value) filter(where t.code='title')) as title,
        max(t.date_low) filter(where t.code='date') as stamp,
        -- R4 Composition.subject is scalar. Authors can repeat. Type/id
        -- also matches a pinned version. Bound indexed values above the
        -- largest possible registered resource kind plus a 64-byte ID.
        max('subject='||split_part(t.value,'/_history/',1))
          filter (where t.code='subject' and octet_length(split_part(t.value,'/_history/',1)) <= 256)
          collate "C" as subject_ref,
        -- Preserve source order even when a bulk rebuild uses a different join plan.
        coalesce(array_agg('author='||split_part(t.value,'/_history/',1) order by t.ordinal)
          filter (where t.code='author' and octet_length(split_part(t.value,'/_history/',1)) <= 256),
          '{}'::text[]) collate "C" as author_refs
 from index_head h join indexed_term t using(slot,key)
 where h.key like 'Composition/%' and t.code in ('title','date','author','subject')
 group by h.slot,h.key,h.version,t.scope
 having bool_or(t.code in ('title','date'));
