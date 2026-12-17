-- PG16+, migration owner. Apply as a unit after the dedicated role install.
-- Keep the original grantees. The existing BEFORE UPDATE guard enforces a
-- single version advance from a live head. A deferred FK requires its image.
alter policy append_evidence on public.resource with check (
  scope <> 'authority' and current_version=1 and not deleted
  and kind in ('Task','QuestionnaireResponse','Provenance')
);

-- Admit only an existing tracker. A pre-existing future revision must not
-- allow an UPDATE to skip the image check on INSERT below.
alter policy advance_task on public.resource with check (
  scope <> 'authority' and not deleted and (
    kind='Task' or (
      kind='Basic' and exists (
        select from public.revision p where p.key=resource.key and p.version=resource.current_version-1
          and p.body::jsonb #> '{code,coding}' =
            '[{"system":"https://stoke.exe.xyz/fhir/CodeSystem/kind","code":"tracker"}]'::jsonb
      ) and not exists (
        select from public.revision v where v.key=resource.key and v.version=resource.current_version
      )
    )
  )
);

-- Pure, invoker-rights comparison. Never reconstruct a whole Basic from a
-- caller's partial projection. Build the only acceptable image from history.
create or replace function public.tracker_counter_step(
  prior text, proposed text, ref text, next_version integer, at_time timestamptz
) returns boolean language plpgsql stable strict
set search_path=pg_catalog,pg_temp
as $$
declare
  expected jsonb;
  pos integer;
  path text[];
  counter text;
begin
  if prior is not json object with unique keys or proposed is not json object with unique keys then
    return false;
  end if;
  expected := prior::jsonb;
  if expected->>'resourceType' is distinct from 'Basic'
     or ('Basic/' || (expected->>'id')) is distinct from ref
     or expected #> '{meta,versionId}' is distinct from to_jsonb((next_version-1)::text)
     or expected ?| array['modifierExtension','implicitRules','_implicitRules']
     or expected #> '{meta,tag}' @> '[{"system":"http://terminology.hl7.org/CodeSystem/v3-ObservationValue","code":"SUBSETTED"}]'::jsonb
  then return false; end if;

  select min(i)::integer - 1 into pos
  from jsonb_array_elements(expected->'extension') with ordinality e(ext,i)
  where ext->>'url'='https://stoke.exe.xyz/fhir/StructureDefinition/tracker-counter'
  having count(*)=1;
  if pos is null then return false; end if;
  path := array['extension',pos::text,'valueInteger'];
  -- json preserves numeric tokens, including invalid integer exponents.
  counter := prior::json #>> path;
  if jsonb_typeof(expected #> path) is distinct from 'number'
     or counter !~ '^(0|[1-9][0-9]{0,9})$' or counter::bigint >= 2147483647
     or (proposed::json #>> path) is distinct from (counter::bigint+1)::text
  then return false; end if;
  expected := jsonb_set(expected, path, to_jsonb(counter::integer+1));
  expected := jsonb_set(expected, '{meta,versionId}', to_jsonb(next_version::text));
  expected := jsonb_set(expected, '{meta,lastUpdated}',
    to_jsonb(to_char(at_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
  -- Compare text after normalization to retain precision such as 1.00 vs 1.
  return expected::text collate "C" = proposed::jsonb::text;
exception when data_exception then
  return false;
end $$;

alter policy append_revision on public.revision with check (
  scope <> 'authority' and body is not null and exists (
    select from public.resource r where r.key=revision.key and r.current_version=revision.version
      and not r.deleted and (
        r.kind in ('Task','QuestionnaireResponse','Provenance')
        or (r.kind='Basic' and exists (
          select from public.revision p where p.key=revision.key and p.version=revision.version-1
            and public.tracker_counter_step(p.body, revision.body, revision.key, revision.version, revision.recorded)
        ))
      )
  )
);
