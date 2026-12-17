-- Existing listings only. Apply composition-terms.sql immediately before
-- this script in the same transaction. The deferred head trigger already
-- copies every column from that view, including on generation rebuilds.
alter table public.composition_listing add column subject_ref text collate "C",
  add column author_refs text[] collate "C";
update public.composition_listing l set subject_ref=t.subject_ref, author_refs=t.author_refs
  from public.composition_terms t where t.slot=l.slot and t.key=l.key;
alter table public.composition_listing alter column author_refs set not null;
create index composition_subject_date on public.composition_listing(slot,subject_ref,stamp desc nulls last,key);
analyze public.composition_listing;
