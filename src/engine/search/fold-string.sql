-- FHIR R4 string search. Apply the same fold to needles, terms, and
-- projected values. Install changes via upgrade-fold-string.sql so stored
-- values and expression indexes cannot retain the previous semantics.
create or replace function public.fold_string(v text) returns text
language plpgsql immutable strict parallel safe set search_path=pg_catalog as $$
declare
  spaces constant text := E'\t\n\r\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
  folded text;
begin
  -- Skip Unicode decomposition and regexes for ordinary ASCII titles.
  if octet_length(v)=length(v) then
    if strpos(v,'''')=0 and strpos(v,E'\t')=0 and strpos(v,E'\n')=0
        and strpos(v,E'\r')=0 and strpos(v,'  ')=0 then
      return coalesce(nullif(lower(btrim(v)),''),v);
    end if;
    folded := translate(lower(v), E'\t\n\r''', '   ');
  else
    -- Map nonbreaking and typographic spacing to the normal word separator.
    -- Remove apostrophes in names. Keep punctuation such as FHIR-I, 4.0.1,
    -- paths, literal wildcard characters, and issue keys significant.
    folded := translate(lower(regexp_replace(
      normalize(v, NFD),
      E'[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+',
      '', 'g'
    )), spaces || '''‘’ʼ＇', repeat(' ',length(spaces)));
  end if;
  if strpos(folded,'  ')>0 then
    folded := regexp_replace(folded,' {2,}',' ','g');
  end if;
  -- A needle made only of marks, spaces or apostrophes must never become
  -- an empty prefix or an empty substring matching every resource.
  return coalesce(nullif(btrim(folded),''), v);
end $$;
revoke all on function public.fold_string(text) from public;
grant execute on function public.fold_string(text) to engine_reader;
