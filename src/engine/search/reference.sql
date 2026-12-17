-- Queries for Type/id include Type/id/_history/* as well as exact_term.
-- Index the target range, not just the source key. Cap B-tree entries
-- because arbitrary strings and external URLs may also contain /_history/.
create index if not exists versioned_reference on indexed_term(code,value collate "C")
  where code not in ('_content','_text') and value like '%/!_history/%' escape '!'
    and octet_length(value)<=512;
create index if not exists oversized_reference on indexed_term(code)
  where code not in ('_content','_text') and value like '%/!_history/%' escape '!'
    and octet_length(value)>512;
-- Incoming edges for delete integrity. PostgreSQL maintains this from the
-- original body on every write, including bulk loads and history restores.
create index if not exists revision_references on revision using gin
  (jsonb_path_query_array(body::jsonb,'lax $.**.reference','{}',true) jsonb_path_ops);
