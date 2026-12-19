-- Partial covering indexes for /forms directory & collection response counts.
-- The active slot and the term owner RLS policy protect every row.
create index if not exists structured_pages_term on public.indexed_term(slot, key)
  include(scope, value) where code='structured-questionnaire';
create index if not exists collection_response_term on public.indexed_term(slot, value, key)
  include(scope) where code='collection';
