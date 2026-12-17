# Stoke Calendar

Open [all calls](http://127.0.0.1:8798/calendar) or a [space calendar](http://127.0.0.1:8798/s/FHIRI/calendar). Agenda, week and month views show local time. Scheduling uses US Eastern time. Links preserve dates, filters and selected calls.

## Build a personal schedule

Open a call to add a single date, a series or its group to **My calendar**. The action in a space adds every current calendar host associated with that space. Each choice is independent. Removing the group keeps dates and series you picked separately. Matching an event twice produces one entry. No selection implies an RSVP, attendance or voting eligibility.

In **Calendar apps**, connect My calendar once and adjust your choices in Stoke. Alternatively connect the current filtered view as a separate feed. The dates on screen do not limit a feed. It contains matching public dates from 90 days ago onward, including cancellations unless filtered out. In call details, **Calendar apps** lets you subscribe to one date or the entire series independently of the checkboxes in **My calendar**. You can also copy a single date to Outlook, Google Calendar or an .ics file. On Android use the file because the Google app may discard the event fields. Compose links include the title, time, host and Stoke link. The public meeting link goes in the event location, including in iCal downloads and feeds. Notes and feed credentials stay out of compose links.

Treat each feed URL as a secret. Copy it when issued. Replacing, revoking or deleting the link stops further reads. Calendar clients decide when to poll and may retain copies. A tailnet-only URL requires a client on the tailnet. Cloud services need a reachable deployment.

## Schedule a call

The host's current chair and co-chairs can schedule and change calls. In the demo the issue administrator group also has this authority. Preview dates before saving. Choose a single date or a weekly, fortnightly, four-weekly or monthly pattern. Overlap and WGM warnings allow a host to make the decision. An individual exception survives later series edits. Past dates are preserved.

**Also show in** cross-lists a call on another group's calendar. The host stays responsible. For example, a Security call with an invitation to FHIR-I appears once in each group's calendar, with the host and invited groups labeled. A group ID disambiguates common mailing list labels. Inviting a group does not grant access to restricted calls. Stoke sends no mail, manages no mailing list memberships and provisions no meeting rooms.

The [source audit](calls-proposal.md) covers the Conference Call Center. The public calendar rows identify one host. Where the signed-in form identifies an additional list by ID, the demo can show its invited group. The importer leaves ambiguous mappings unknown.

## Recurring calls

A weekly call with seven dates has eight Appointments. One template describes the schedule in Eastern time. Seven occurrences each have their own ID, version, time and status. Only the seven occurrences appear in search results in the calendar, subscriptions and iCalendar exports. A one-off has one Appointment.

Moving the first date to Tuesday leaves the weekly Monday rule intact. Cancelling it preserves its ID and the other six dates. A series subscription points at the template. A single-date selection points at the occurrence and follows it through a move.

The scheduling operation generates a finite set of dates in one FHIR transaction. Each read uses the stored dates. Individual exceptions survive later bulk edits. An edit covering all future dates updates the template defaults and eligible dates. An edit starting partway through a run changes only those eligible dates. Changing the recurrence pattern itself currently requires scheduling a replacement series.

## FHIR R4 mapping guide

The configured FHIR store holds the authoritative records. The native engine stores them in PostgreSQL. Upstream deployments use HAPI. Materialized indexes are rebuildable. Server-side operations supply computed views and permission checks. [R4 Appointment](https://hl7.org/fhir/R4/appointment.html) supplies dated events. Use the [R5 recurrence convention](https://hl7.org/fhir/R5/appointment-definitions.html#Appointment.recurrenceTemplate) via [HL7 cross-version extensions](https://hl7.org/fhir/uv/xver-r5.r4/0.1.0/StructureDefinition-ext-R5-Appointment.recurrenceTemplate.html). Preserve original IDs even if a host changes.

| Concept | R4 representation | Rules |
|---|---|---|
| Occurrence | Appointment.id, identifier | Stable local logical ID. Source identifier is wgConcallId under a distinct URI. One row per occurrence. Never hash title and time to create identity. |
| Owner | Appointment extension with valueReference to Group, identifier and display | A mapped space references Group/cf-key. Preserve wgId even for unmapped owners using Reference.identifier. A Group is not a permitted R4 participant actor. |
| Host role | Appointment.participant.type and status | Use a host role with accepted participation for a scheduled call. No fabricated participant accounts. |
| Topic and times | description, start, end, minutesDuration | Store offset-aware instants. Expand in America/New_York. Flag invalid source durations, preserving original values in the archive. |
| State | status booked or cancelled, cancelationReason.text | Historical dates do not imply attendance. Preserve status on a moved date and explicitly track exceptions. |
| Series template | Appointment with status proposed, requestedPeriod and the R5 recurrenceTemplate extension | Stoke uses requestedPeriod as the pattern anchor. No booked start or end. Stores time zone, cadence, weekday and inclusive end date. |
| Every occurrence | R5 originatingAppointment, recurrenceId, occurrenceChanged extensions | Each dated Appointment references the template. Numbers start at 1 and survive a move. Individual edits flag exceptions. |
| Host directory | Basic/calendar-directory | Each calendar-host extension stores a source ID, display name, optional verified space key and public list labels. A calendar-wgm extension records each warning date. |
| Cross-listing | Appointment, repeated calendar-invited-list extensions | Each pair contains owner.valueIdentifier and list.valueString. Verify the pair against the directory. Keep one Appointment. |
| Call information | comment and web meeting extension for public, reviewed content | Source credentials and arbitrary signed-in HTML stay private. The demo retains a link to CallDetails. Restricted calls use undated proposed Appointments with the payload encrypted in calendar-private. Older public versions remain public. |
| Personal calendar | One Basic per Practitioner, code calendar-preferences, subject Practitioner, versioned updates | The calendar-selections extension stores encrypted JSON containing Appointment IDs for dates and series origins, owner IDs, named filters and token digests. No copied events. Never modify the original Appointment or Group membership on follow. |
| Saved filter | Named selection within the preferences Basic | Stable ID, name and normalized criteria. A rolling filter excludes current viewport dates. My calendar resolves against current choices at feed time. |
| Feed | Random per-view capability, digest only in protected preferences | Store no raw URL tokens. Return plain secret once. Reissue invalidates prior digest. Delete or revoke stops access. Never re-use agent credentials. |
| Read view | Computed from Appointments, identity, owner directory and preferences | Only accessible records. Personalization cannot grant read access. UI and agents use the same service. |
| Changes | FHIR transaction Bundle and Provenance | Conditional updates against meta.versionId. Attribute the human and delegated agent. Surface conflicts without discarding local edits. |

The simulation permits choosing any account. Keep all real private data outside the demo. Protect personal selections and restricted demo fields from generic reads using authenticated encryption under the service secret. An identity picker still permits impersonation. Real private feeds require real authentication. Serve public events only via calendar feeds. For iCalendar use a stable UID per occurrence, UTC start/end, DTSTAMP, SEQUENCE, STATUS and the Stoke link. Escape text, honor UTF-8 line folding and CRLF. Omit join secrets and private subscriber details.

## Native agenda reads

For `GET /api/calendar`, the [native reader](../src/engine/current.ts) checks the public account and reads the caller's current public membership Groups, the eligible personal preference record, appointments and referenced templates in one PostgreSQL repeatable-read transaction. A membership change committed during a read takes effect on the next read. Browser account selection never supplies the grant itself. An inactive account is rejected for normal requests. The separately authenticated import path retains historical attribution.

The [calendar service](../src/calendar/service.ts) still applies workgroup terms, role dates, delegated scope, audience and recurrence rules. A space-scoped agent cannot read personal preferences. Anonymous readers skip sealed candidates on the indexed path. The directory of hosts and WGM dates is loaded separately and reused by the worker. Writes, calendar feeds and the upstream FHIR adapter keep their existing paths.

## UI and agent operations

See [request and response types](../src/calendar/types.ts) and the running server’s [agent guide](http://127.0.0.1:8798/llms.txt). Requests use JSON. Errors return OperationOutcome. Use an account token for personal choices. Scheduling requires host authority and account or matching space scope.

| Operation | Behavior |
|---|---|
| GET /api/calendar | Supply ISO instants from and to, up to 100 days with an exclusive end, or one id. Returns visible calls, owners, personal selections and WGM dates. |
| POST /api/calendar/preferences | Send personal.version as version. Add or remove a date, series, owner or space. Save a named filter with issue set to true for an immediate feed URL. Use the saved ID to issue a replacement, revoke or delete. |
| POST /api/calendar/manage | Send call, action, scope and preview. Review the returned dates and warnings. To commit set preview to false. For bulk changes to existing calls send versions keyed by each preview ID. Refresh on a conflict. |
| GET /api/calendar/event/{id}.ics | Download a public occurrence. |
| GET /calendar/feed/{token}.ics | Resolve the saved filter against current public events. |

Keep SESSION_SECRET stable across restarts. Losing it makes protected records unreadable. The simulation lets visitors choose an identity. Never put real private data into that environment.

## Refresh HAPI from the Call Center

Stop the local proxy while refreshing HAPI. In the community repository, use the signed-in browser on the configured CDP endpoint and run the following command. Add --dry-run to check the plan without writing to HAPI.

```sh
bun run calls:refresh --stoke ../stoke-workspace --hapi http://127.0.0.1:8196/fhir
```

The collector checks signed-in rows against an isolated anonymous session for every retained month. It compares occurrence ID, group ID and name, list, title, Eastern time, duration and cancellation. A digest binds the approved IDs, metadata and confirmed directory runs to the private SQLite snapshot. The directory gives a recurrence rule, date range and one linked occurrence. Monthly responses give dated wgConcallId values without a common series ID. The directory establishes a schedule for its advertised range. Stoke also groups public dates by host and normalized title, falling back to a named list. This is a heuristic. A recurring call can include earlier dates that have rolled out of the directory. Matching respects a known start and the advertised end. The first upcoming occurrence in a rolling directory is not evidence of the original start. Distinct directory runs remain separate. A moved time or changed duration is flagged as an exception. A series without a reliable cadence stores its last date in the calendar-listed-through extension on the template. Only actual occurrences appear in feeds. A repeated title may represent unrelated meetings, so review the dates before editing a whole series. For the demo, run `bun calls/enrich.ts --resume` in the community repository after the visibility check and before the HAPI import. It reads authorized upcoming edit forms without submitting changes. Only Zoom participant URLs and explicitly invited list mappings may supplement an approved occurrence with matching ID, owner and start. For publicly listed calls the demo publishes the Zoom participant URL including its embedded invitation parameter (pwd), even when HL7 requires sign-in to see it. Other parameters, separate passcodes, notes and raw forms are excluded. A new public proof invalidates earlier supplements. These fields stay out of community data releases.

To import the verified snapshot without collecting again, run the following from Stoke, then restart the proxy.

```sh
bun scripts/import-calls.ts http://127.0.0.1:8196/fhir \
  --db ../fhir-community-search/exports/community.db \
  --public-ids ../fhir-community-search/exports/calls-public.json
```

The local seed reads exports/calls-public.json beside community.db. Override the path with STOKE_PUBLIC_CALL_IDS. A withdrawn occurrence, changed public text or removed list can leave sensitive history in HAPI. The calendar importer exits with code 3 before writing in that case. Keep the demo offline and rebuild on a clean database with the fresh export. After a successful import restart the proxy to refresh its in-memory index. Normal calendar writes update that index directly.
