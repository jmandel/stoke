// Visit current versions once under a single authorization and MVCC snapshot.
// Unlike paging a search, there is no total, offset, sort or retained cursor.
import type { SQL, TransactionSQL } from "bun";
import { scopedRead, type Access, type AccessSource } from "./store";
import { parseRevision } from "./wire";
import type { AppointmentScan, AgendaScan, AppointmentWindow } from "../calendar/store";
import { publicPractitioner } from "./account";
import { userScope } from "./access/policy";
import { accountPreferences, failure, preferenceId } from "../calendar/preferences";
import type { Actor } from "../calendar/types";
import { SYS_SPACE_KEY } from "../model";
import { onDay, rosterSpace, termsOf } from "../wiki/membership";
import { administrators } from "../workflow/access";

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

// Resolve WG calendar occurrences and their templates in the same snapshot
// via public.appointment_listing (never scanning meeting-session Appointments).
// Native PG RLS enforces audience/scope visibility without application encryption.
export async function scanAppointments(db: SQL, access: AccessSource, ...[visit, window]: Parameters<AppointmentScan>) {
  await scopedRead(db, access, tx => appointmentWindow(tx, visit, window));
}

// Snapshot-scoped carrier for public Groups resolved by calendarAccess() so scanAgenda()
// does not execute the identical Group?member=Practitioner/<id> scan a second time.
// Symbol properties are ignored by JSON.stringify(access) when setting engine.access.
const calendarGroups = Symbol("calendarGroups");
type CalendarAccessResult = Access & { [calendarGroups]?: any[] };

/**
 * Resolve native PG RLS scopes for a calendar reader inside the snapshot transaction
 * (before `scopedRead` switches to `engine_reader`):
 *   - always `"public"`
 *   - `"user:<id>"` for an authenticated account session (personal preferences)
 *   - `"calendar:members:<group>"` for spaces the user belongs to
 *   - `"calendar:chairs:<group>"` (and `"calendar:members:<group>"`) for spaces the user chairs
 */
export async function calendarAccess(
  tx: TransactionSQL,
  actor: Actor,
  demo = false,
): Promise<Access> {
  const who = actor.practitioner;
  if (!who) return { actor: "public", epoch: "1", scopes: ["public"] };
  const person = "Practitioner/" + who;
  const scopes = new Set<string>(["public"]);
  if (accountPreferences(actor)) scopes.add(userScope(who));
  const groupRows = await tx`
    select distinct r.key, v.body from term t
    join resource r on r.key=t.key
    join revision v on v.key=r.key and v.version=r.current_version
    where t.code='member' and t.key>='Group/' and t.key<'Group0'
      and t.folded_digest=md5(lower(${person}))::uuid and t.value=${person}
      and r.kind='Group' and r.scope='public' and not r.deleted`;
  const today = new Date().toISOString().slice(0, 10);
  const agentScope = actor.agent?.scope;
  const groups: any[] = [];
  let admin = false;
  for (const row of groupRows) {
    const g = parseRevision(row.body);
    groups.push(g);
    if (demo && administrators(g).includes(who)) admin = true;
    const roster = rosterSpace(g);
    if (roster) {
      const allowed = !agentScope || agentScope.kind === "account" || (agentScope.kind === "space" && agentScope.id === roster);
      if (!allowed) continue;
      const term = onDay(termsOf(g), today).find((t) => t.person === who);
      if (term) scopes.add("calendar:members:" + roster);
      if (term?.role === "cochair" || term?.role === "chair") scopes.add("calendar:chairs:" + roster);
    } else if (
      g.active !== false &&
      g.identifier?.some((i: any) => i.system === SYS_SPACE_KEY) &&
      g.member?.some((m: any) => !m.inactive && m.entity?.reference === person)
    ) {
      const allowed = !agentScope || agentScope.kind === "account" || (agentScope.kind === "space" && agentScope.id === g.id);
      if (allowed) scopes.add("calendar:members:" + g.id);
    }
  }
  if (admin && (!agentScope || agentScope.kind === "account")) {
    const calScopes = await tx`select distinct scope from resource where kind='Appointment' and not deleted and scope like 'calendar:%'`;
    for (const r of calScopes) scopes.add(r.scope);
  }
  const grant: CalendarAccessResult = { actor: person, epoch: "1", scopes: [...scopes] };
  grant[calendarGroups] = groups;
  return grant;
}

// Account status, membership, user-scoped preferences, and visible calls come
// from the same snapshot even when another worker removes access mid-request.
export async function scanAgenda(
  db: SQL, access: AccessSource, actor: Actor, visit: Parameters<AgendaScan>[1], window: Parameters<AgendaScan>[2]
) {
  return scopedRead(db, access, async (tx, grant) => {
    const who = actor.practitioner;
    const groups: any[] = [];
    let preferences = null;
    let prefFromUserScope = false;
    if (who) {
      const person = "Practitioner/" + who;
      if (!await publicPractitioner(tx, person, actor.method === "import"))
        throw failure(401, "Account unavailable");
      const prefs = accountPreferences(actor);
      const prefKey = "Basic/" + preferenceId(who);
      const personalScope = userScope(who);
      const prefetched = grant.actor === person ? (grant as CalendarAccessResult)[calendarGroups] : undefined;
      if (prefetched) {
        groups.push(...prefetched);
        if (prefs) {
          const rows = await tx`select r.scope, v.body from resource r
            join revision v on v.key=r.key and v.version=r.current_version
            where r.key=${prefKey} and r.kind='Basic' and not r.deleted
              and r.scope in (${personalScope},'public')`;
          for (const row of rows) {
            if (!prefFromUserScope || row.scope === personalScope) {
              preferences = parseRevision(row.body);
              prefFromUserScope = row.scope === personalScope;
            }
          }
        }
      } else {
        const rows = await tx`with keys as (
            select key from term where code='member' and key>='Group/' and key<'Group0'
              and folded_digest=md5(lower(${person}))::uuid and value=${person}
            union select ${prefKey}::text where ${prefs}
          )
          select r.kind,r.scope,v.body from keys k join resource r using(key)
            join revision v on v.key=r.key and v.version=r.current_version
          where not r.deleted
            and ((r.kind='Group' and r.scope='public')
              or (r.kind='Basic' and r.key=${prefKey} and r.scope in (${personalScope},'public')))`;
        for (const row of rows) {
          if (row.kind === "Group") groups.push(parseRevision(row.body));
          else if (row.kind === "Basic" && prefs) {
            // Prefer user:<id> RLS-scoped preferences over any legacy public row.
            if (!prefFromUserScope || row.scope === personalScope) {
              preferences = parseRevision(row.body);
              prefFromUserScope = row.scope === personalScope;
            }
          }
        }
      }
    }
    const publicOnly = !who || window.publicOnly || window.skipSealed;
    await appointmentWindow(tx, visit, publicOnly ? { ...window, publicOnly: true } : window);
    return { actor, groups, preferences };
  });
}

async function appointmentWindow(
  tx: TransactionSQL, visit: Parameters<AppointmentScan>[0], window?: AppointmentWindow
) {
  // Probe in this snapshot so a rolling upgrade can switch readers
  // without restarting the workers. Keep unrelated requests unchanged.
  const [index] = await tx`select to_regclass('public.appointment_listing') is not null as installed`;
  const publicOnly = Boolean(window?.publicOnly || window?.skipSealed);
  if (index.installed) {
    let where;
    if (!window) {
      where = tx`true`;
    } else if ("id" in window) {
      where = tx`key=${"Appointment/" + window.id}`;
    } else if (window.until !== undefined) {
      where = tx`stamp >= ${new Date(window.earliest).toISOString()}::timestamptz
        and stamp < ${new Date(window.until).toISOString()}::timestamptz`;
    } else {
      where = tx`stamp >= ${new Date(window.earliest).toISOString()}::timestamptz`;
    }
    if (publicOnly) where = tx`(${where}) and scope='public'`;
    await tx`declare current_rows no scroll cursor for
      select body from public.appointment_listing where ${where}`;
  } else {
    await legacyAgendaCursor(tx, window, publicOnly);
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
        and (${!publicOnly} or scope='public')`
    : await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=any(${[...parents]}::text[]) and r.kind='Appointment' and not r.deleted
      and (${!publicOnly} or r.scope='public')`;
  for (const row of rows) visit(parseRevision(row.body));
}

// Compatibility path for workspaces awaiting the appointment listing migration.
async function legacyAgendaCursor(tx: TransactionSQL, window: AppointmentWindow | undefined, publicOnly: boolean) {
  if (!window) {
    await tx`declare current_rows no scroll cursor for
      select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.kind='Appointment' and not r.deleted
        and r.key>='Appointment/' and r.key<'Appointment0'
        and (${!publicOnly} or r.scope='public')
        and v.body::jsonb @> '{"extension":[{"url":"https://stoke.exe.xyz/fhir/StructureDefinition/calendar-owner"}]}'`;
    return;
  }
  const keys = "id" in window
    ? tx`select ${"Appointment/" + window.id}::text collate "C" as key`
    : window.until !== undefined
    ? tx`select key from term where code='date' and key>='Appointment/' and key<'Appointment0'
        and date_low >= ${new Date(window.earliest).toISOString()}::timestamptz
        and date_low < ${new Date(window.until).toISOString()}::timestamptz`
    : tx`select key from term where code='date' and key>='Appointment/' and key<'Appointment0'
        and date_low >= ${new Date(window.earliest).toISOString()}::timestamptz`;
  await tx`declare current_rows no scroll cursor for
      select v.body from (${keys}) c join resource r on r.key=c.key
        join revision v on v.key=r.key and v.version=r.current_version
      where r.kind='Appointment' and not r.deleted
        and (${!publicOnly} or r.scope='public')
        and v.body::jsonb @> '{"extension":[{"url":"https://stoke.exe.xyz/fhir/StructureDefinition/calendar-owner"}]}'`;
}
