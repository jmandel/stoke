-- The active slot and the term owner policy also protect page outlines.
-- Covering index avoids random heap fetches into indexed_term and delivers entries in key order.
create index if not exists outline_by_space on indexed_term(slot,system,key)
  include(scope,value) where code='@outline';
