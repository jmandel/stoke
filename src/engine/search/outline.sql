-- The active slot and the term owner policy also protect page outlines.
create index if not exists outline_by_space on indexed_term(slot,system)
  where code='@outline';
