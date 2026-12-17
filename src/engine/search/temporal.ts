import { rangeStart, rangeEnd, temporalCodes } from "./date";

const codes = temporalCodes.map(code => "'" + code + "'").join(",");

// Replace only the trigger function when upgrading an existing database so
// Period intervals ("start/end", "start/", "/end") materialize cleanly without
// rewriting existing primitive date rows.
export const termDatesFunctionDDL = `
create or replace function term_dates() returns trigger language plpgsql set timezone='UTC' as $$
begin
  if new.code in (${codes}) then
    new.date_low := ${rangeStart("new.value")};
    new.date_high := ${rangeEnd("new.value")};
  else
    new.date_low := null;
    new.date_high := null;
  end if;
  return new;
end $$;
`;

// Reuse the parser's UTC half-open ranges. Keeping these on the term means
// slots, rollback, RLS, deletes and bulk loads follow the same write path.
// Run once as the schema owner, inside a transaction, before upgrading readers.
export const temporalDDL = `
alter table indexed_term add column if not exists date_low timestamptz, add column if not exists date_high timestamptz;
${termDatesFunctionDDL}
create or replace trigger index_dates before insert or update on indexed_term
  for each row when (new.code in (${codes}) or new.date_low is not null or new.date_high is not null)
  execute function term_dates();
update indexed_term set value=value where (date_low is null or date_high is null) and code in (${codes});
create index if not exists temporal_order on indexed_term(slot,code,date_low desc,key)
  include(scope,date_high) where date_low is not null;
create or replace view term with (security_invoker=true) as
  select key,ordinal,code,value,system,folded_digest,scope,occurrence,words,date_low,date_high from indexed_term
  where slot=(select active from index_state)
  with local check option;
`;

// Emit the same migration used by database initialization for existing installs.
if (import.meta.main) console.log(temporalDDL);
