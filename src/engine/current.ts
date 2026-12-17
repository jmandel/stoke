// Visit current versions once under a single authorization and MVCC snapshot.
// Unlike paging a search, there is no total, offset, sort or retained cursor.
import type { SQL, TransactionSQL } from "bun";
import { scopedRead, type AccessSource } from "./store";
import { parseRevision } from "./wire";
import type { AppointmentScan, AgendaScan } from "../calendar/store";
import { publicPractitioner } from "./account";
import { accountPreferences, failure, preferenceId } from "../calendar/preferences";
import type { Actor } from "../calendar/types";

async function visitRows(tx: TransactionSQL, visit: (resource: any) => void) {
  for (;;) {
    const batch = await tx`fetch forward 256 from current_rows`;
    for (const row of batch) visit(parseRevision(row.body));
    if (batch.length < 256) break;
  }
}

export async function scanCurrent(db: SQL, access: AccessSource, kind: string, visit: (resource: any) => void) {
  await scopedRead(db, access, async tx => {
    // Bound only the heads. Repeating the same prefix range on revision
    // can make PostgreSQL rescan that range for every resource when its
    // row estimate is low. Each head already identifies one exact version.
    await tx`declare current_rows no scroll cursor for
      select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.kind=${kind} and not r.deleted
        and r.key>=${kind+"/"} and r.key<${kind+"0"}`;
    await visitRows(tx, visit);
  });
}

// Resolve occurrences and their templates in the same snapshot. Private
// dates stay encrypted. Only the calendar service can read the envelope
// and decide whether the viewer may see a call or its recurrence rule.
export async function scanAppointments(db: SQL, access: AccessSource, ...[visit, window]: Parameters<AppointmentScan>) {
  if (!window) return scanCurrent(db, access, "Appointment", visit);
  await scopedRead(db, access, tx => appointmentWindow(tx, visit, window));
}

// The calendar store supplies a decoder for the sealed appointments. Account
// status, membership and preferences must come from the same public snapshot
// as the calls, even when another worker removes access during the request.
export async function scanAgenda(
  db: SQL, access: AccessSource, actor: Actor, visit: Parameters<AgendaScan>[1], window: Parameters<AgendaScan>[2]
) {
  return scopedRead(db, access, async tx => {
    const who = actor.practitioner;
    const groups: any[] = [];
    let preferences = null;
    if (who) {
      const person = "Practitioner/" + who;
      if (!await publicPractitioner(tx, person, actor.method === "import"))
        throw failure(401, "Account unavailable");
      const prefs = accountPreferences(actor);
      const rows = await tx`with keys as (
          select key from term where code='member' and key>='Group/' and key<'Group0'
            and folded_digest=md5(lower(${person}))::uuid and value=${person}
          union select ${"Basic/" + preferenceId(who)}::text where ${prefs}
        )
        select r.kind,v.body from keys k join resource r using(key)
          join revision v on v.key=r.key and v.version=r.current_version
        where not r.deleted and r.scope='public'`;
      for (const row of rows) {
        if (row.kind === "Group") groups.push(parseRevision(row.body));
        else if (row.kind === "Basic" && prefs) preferences = parseRevision(row.body);
      }
    }
    await appointmentWindow(tx, visit, { ...window, skipSealed: !who });
    return { actor, groups, preferences };
  });
}

async function appointmentWindow(
  tx: TransactionSQL, visit: Parameters<AppointmentScan>[0], window: NonNullable<Parameters<AppointmentScan>[1]>
) {
  // Probe in this snapshot so a rolling upgrade can switch readers
  // without restarting the workers. Keep unrelated requests unchanged.
  const [index] = await tx`select to_regclass('public.appointment_listing') is not null as installed`;
  if (index.installed) {
    const target = "id" in window
      ? tx`key=${"Appointment/" + window.id}`
      : tx`stamp >= ${new Date(window.earliest).toISOString()}::timestamptz
            and stamp < ${new Date(window.until).toISOString()}::timestamptz`;
    const where = window.skipSealed ? tx`(${target}) and not sealed`
      : "id" in window ? target : tx`(${target}) or sealed`;
    await tx`declare current_rows no scroll cursor for
      select body from public.appointment_listing where ${where}`;
  } else {
    await legacyAgendaCursor(tx, window);
  }
  const parents = new Set<string>();
  await visitRows(tx, resource => {
    const series = visit(resource);
    if (series && series !== resource.id && /^[a-zA-Z0-9.-]{1,64}$/.test(series))
      parents.add("Appointment/" + series);
  });
  if (!parents.size) return;
  const rows = index.installed
    ? await tx`select body from public.appointment_listing where key=any(${[...parents]}::text[])
        and (${!window.skipSealed} or not sealed)`
    : await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=any(${[...parents]}::text[]) and r.kind='Appointment' and not r.deleted`;
  for (const row of rows) visit(parseRevision(row.body));

}

// Compatibility path for workspaces awaiting the appointment listing migration.
async function legacyAgendaCursor(tx: TransactionSQL, window: NonNullable<Parameters<AppointmentScan>[1]>) {
  const keys = "id" in window
      ? tx`select ${"Appointment/" + window.id}::text collate "C" as key`
      : tx`select key from term where code='date' and key like 'Appointment/%'
          and date_low >= ${new Date(window.earliest).toISOString()}::timestamptz
          and date_low < ${new Date(window.until).toISOString()}::timestamptz
          union
          select v.key from revision v join resource r on r.key=v.key and r.current_version=v.version
          where v.key like 'Appointment/%' and v.key>='Appointment/' and v.key<'Appointment0'
            and v.body::jsonb @> '{"extension":[{"url":"https://stoke.exe.xyz/fhir/StructureDefinition/calendar-private"}]}'`;
  await tx`declare current_rows no scroll cursor for
      select v.body from (${keys}) c join resource r on r.key=c.key
        join revision v on v.key=r.key and v.version=r.current_version
      where r.kind='Appointment' and not r.deleted`;
}
