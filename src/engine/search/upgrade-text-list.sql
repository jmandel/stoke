-- Only for the original, untagged dated projection. Run as schema owner in
-- the same transaction as text-terms.sql, text-list.sql, text-months.sql and text-hits.sql.
-- Rebuild this derived table from indexed terms in every retained slot.
lock table public.index_head, public.indexed_term in share row exclusive mode;
do $$
begin
  if exists (select from pg_attribute where attrelid='public.text_listing'::regclass
             and attname='tags' and not attisdropped) then
    raise exception 'The text projection already has reference tags';
  end if;
end $$;
drop function public.text_hits(text,text,boolean,text);
drop trigger text_listing_change on public.index_head;
drop function public.refresh_text_listing();
drop table public.text_listing;
