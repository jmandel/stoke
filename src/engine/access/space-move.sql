-- Keep the original composite ownership constraints immediate for all
-- ordinary writers. An administrative move defers only the affected keys
-- while relabelling the root, its versions and terms in one transaction.
alter table public.revision alter constraint revision_key_scope_fkey deferrable initially immediate;
alter table public.indexed_term alter constraint term_key_scope_fkey deferrable initially immediate;
