-- Replace the dated text index in a single transaction. The month is an
-- expression over the same stored instant used for ordering, in UTC even
-- when writers and readers use different session time zones.
create index if not exists text_listing_months on public.text_listing using gin
  (words,tags,(array[date_trunc('month', stamp at time zone 'UTC')::date]));
drop index if exists public.text_listing_words;
