-- Private calls have no public date. Find their envelopes without indexing
-- their decrypted data. The agenda reader still joins the current head
-- and applies revision and resource RLS in its own snapshot.
create index if not exists sealed_appointments on revision(key,version)
  where key like 'Appointment/%'
    and body::jsonb @> '{"extension":[{"url":"https://stoke.exe.xyz/fhir/StructureDefinition/calendar-private"}]}';
