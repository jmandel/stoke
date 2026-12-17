# Calls in Stoke

**Proposal for discussion.** Give every dated call a stable link. Let a person follow a work group, a series, or one date. A chair can prepare minutes for the date. Moving the call keeps its minutes, subscribers and old links intact.

## What the Call Center actually does

The [Conference Call Center](https://www.hl7.org/concalls/) combines a monthly grid, a work group selector, followed groups and an upcoming list. Personal subscriptions depend on listserv membership and confirmed addresses. The [directory](https://www.hl7.org/concalls/CallDirectory.cfm) offers a spreadsheet and links to individual calls. It directs people to group pages for non-public calls. The [subscription page](https://www.hl7.org/concalls/Subscribe.cfm) offers a personal calendar feed. Downloading one calendar entry and subscribing to updates serve different purposes.

I inspected the signed-in UI and its browser requests on 13 December 2026. These counts describe the account's view of the site. They cannot tell us who attended or whether a scheduled call happened.

| Observation | Design consequence |
|---|---|
| 84 month grids contained 39,282 rows for 25,977 distinct dated calls. Adjacent months include overlapping days. 5,807 dates were marked cancelled. | Preserve source IDs. Keep cancelled dates addressable and make their status obvious. |
| The signed-in directory and workbook listed 158 entries. The directory described 67 weekly, 47 fortnightly, 28 monthly, one every four weeks and 15 one-off entries. 22 linked dates were cancelled. | Show the next active date and any earlier cancellation. A monthly rule differs from every fourth week. |
| The calendar contained 1,033 dates from 14 December onward, including 83 cancellations. FHIR Infrastructure alone had 79 dates across seven distinct title values and two list labels. | Let people follow a single series and hide the others without leaving a work group or mailing list. |
| In 2026 through 12 December, 525 owner-days had multiple non-cancelled calls. On five owner/start-time combinations more than one call was scheduled. | Neither the day nor the exact start time identifies the call. Show overlap warnings and distinguish real resource conflicts. |
| The list picker offered 72 groups and 239 list entries. Four historical owners no longer appeared there. | Retain historical owners and list labels. Do not use the picker to reconstruct history. |

The scheduling form asks for an owning committee, primary list, optional invited lists, alternate description, date, times, recurrence, horizon, access, web meeting information and notes. The picker offers a week count, the next WGM or the maximum window. The client reads WGM dates and checks permissions, committee/list compatibility, closed-group restrictions, conflicts and passcode configuration. It advertises public, member and committee co-chair access. The UI distinguishes editing, cancelling, reinstating and deleting. Its instructions tell chairs to cancel or delete and recreate a series to change recurrence. These are observations of the interface and client logic. No scheduling changes or invitations were submitted.

### What identifies a series?

The directory supplies the rule, date range and a link to one dated call. Both signed-in and anonymous monthly grids supply a separate `wgConcallId` for each occurrence. Neither grid includes a shared series key. The Call Center JavaScript reads `results.callseriesid` after creating or updating a call and passes it to the invitation handler. Those operations change live data and are unsuitable for collection.

The signed-in subscription sample contained 169 events with 169 distinct UIDs and no RRULE or RECURRENCE-ID. Separate iCalendar downloads for two dates of one weekly call likewise had different UIDs. Signed-in edit forms for those dates and a cancelled occurrence carried the dated ID and no series identifier. The invitation picker loads the group and list directory. Its hidden `editcalladditionallistservs` field can contain real invited list IDs. This is signed-in metadata and does not establish public visibility.

The [calendar importer](calendar.md#refresh-hapi-from-the-call-center) checks dated rows against explicit directory schedules. A read-only export pairing occurrence IDs with native series IDs would help recover moved dates, exceptions and historical schedules no longer listed.

## A week in Stoke

**Find the right call.** On Home, show today's followed calls in the reader's time zone. A compact calendar page offers agenda and week views, owner and series filters, and a link that preserves the filters. Every space can embed the same list. On a phone, show the date, local time, owner, topic and cancellation first. Put authorized join details, minutes and agenda immediately below. Preserve normal navigation to Issues and the page tree.

**Follow just the work that matters.** Subscribe to one series, the owner's whole calendar, or an explicit selection. Keep email preferences separate. Show exactly why a call appears and which future dates a subscription includes. The subscribed calendar should update in place when dates move or disappear. A single downloaded invitation cannot promise that.

**Prepare minutes.** On a date choose Open minutes, or Prepare minutes when no page exists. Offer the previous page or a template, unfinished actions and a live tracker query. Let the chair link an existing page instead. Keep normal freeform editing and issue references. Two editors who click Prepare together get one shared draft. Several quarters can use one weeklong WGM page. Attendance remains editable separately. A calendar subscription, invitation or join click proves neither attendance nor voting rights.

**Change the series.** Preview all dates in Eastern time and the viewer's local zone, including the weeks where US and European daylight saving changes differ. Mark WGMs, overlaps, invited groups and excluded dates. Offer this date, this and following, or all future dates. Show the resulting changes before saving. Preserve manual exceptions. For a cancellation, retain a dated explanation and link forward to the next active date. For a genuine replacement, link old and new dates explicitly.

## Ownership and access

Keep the Call Center's numeric owner ID distinct from the home space. One owner can have many series and can invite several other communities. Preserve the owner even when no home is imported. An invitation adds a discovery path subject to access checks. It cannot grant chair authority or publish a restricted call.

The proposed crosswalk covers 53 of 55 observed owners and all 44 with future dates. It distinguishes 35 work group contexts, ten governance or management bodies, eight projects or accelerators, one regional body and one office. These are proposed navigation categories, independent of official organizational status.

| Owner | Home | Why this matters |
|---|---|---|
| FHIR Infrastructure 147 / FHIR Management Group 153 | FHIRI / FMG | Neither is the FHIR product space or FHIR issue tracker. |
| Argonaut 157 / Da Vinci 168 / CARIN 172 / Vulcan 173 | AP / DVP / CAR / VA | A project can own calls across several lists and invite other groups. |
| FAST 179 / Gravity 180 / Helios 178 / CodeX 174 | FAST / GRAV / PH / COD | PH is Helios. Public Health 43 uses PHWG. |
| CDA Management Group 166 / V2 Management Group 167 | CDA / V2MG | CPF and VPF are product spaces. |
| Business Process Management 183 / HL7 Europe 181 | BPM / HEU | Keep BPMDEV separate. Regional ownership is valid. |
| TSC 44 / US Realm Steering Committee 160 | TSC / USR | Mapping a home is separate from approving its import. |
| International Council 17 / Artificial Intelligence Office 185 | Unresolved | JIC is a different body. AI Activity alone does not establish an office home. |

For a real deployment enforce access on every read, search, cache, notification, history, calendar and agent operation. Use dated co-chair roles on the owning group and explicit scheduling grants. Offer revocable, scoped feeds with minimal information. Keep join secrets behind an authenticated link. The editable public simulation cannot protect private meetings by identity. Exclude private calls and access credentials before import, and keep outbound invitations disabled.

## R4 design

* Start with a profiled [Appointment](https://hl7.org/fhir/R4/appointment.html) per occurrence. Use the source call ID as an identifier, start and end as instants, booked or cancelled status, cancelationReason and a real host role as participant. R4 allows a participant role without an assigned person. Do not invent a patient or treat Group as a valid participant actor. Carry the owning Group by extension. Preserve the legacy owner identifier even if no Group is available.
* Follow the [R5 Appointment recurrence model](https://hl7.org/fhir/R5/appointment-definitions.html#Appointment.recurrenceTemplate). A separate undated Appointment carries the template. All dated Appointments refer back via `originatingAppointment`, retain a stable `recurrenceId` and use `occurrenceChanged` for exceptions. A one-off needs none of these. On Stoke’s R4 server use [HL7’s R5-in-R4 extension](https://hl7.org/fhir/uv/xver-r5.r4/0.1.0/StructureDefinition-ext-R5-Appointment.recurrenceTemplate.html) and corresponding cross-version fields. Verify validation, search and round trips on HAPI before adoption.
* For a fortnightly Tuesday call use America/New_York, Tuesday and a week interval of two. For “until next WGM” resolve the event boundary to the last eligible date when scheduling and show a preview. Exclude dates never scheduled. Keep a previously announced cancellation as an addressable cancelled Appointment. Imported dates stand alone until a reliable series key or explicit owner confirmation connects them. A repeated title or mailing list is insufficient.
* Use [Schedule](https://hl7.org/fhir/R4/schedule.html) and [Slot](https://hl7.org/fhir/R4/slot.html) when a genuinely reservable room or conferencing resource has availability and capacity. A group's list of meetings can already be queried from Appointments. Creating empty slots for every group would add maintenance without enabling a booking.
* Link [Composition.event.detail](https://hl7.org/fhir/R4/composition.html) to each covered Appointment. Keep attendance in the existing QuestionnaireResponse model. Preserve directly mentioned issues and their existing workflows. No speculative date-based backlinks.
* Give the UI and external agents the same search and scheduling operations. A proposed series operation should preview dates, conflicts and audience before committing a version-checked transaction. Record Provenance, broadcast changes through Stoke and update calendar feeds. Keep access checks server-side even after a successful preview.

## First useful release

Start with a permission-filtered, read-only calendar, deep links, single-series subscriptions for confirmed series, and an explicit association with minutes. Test against FHIR-I's parallel streams, FMG's closed membership and Argonaut's project home. Add editing once one-date exceptions, recurrence changes, duplicate prevention and revocable subscriptions work in both browser and agent tests. Add capacity scheduling only where a real shared resource warrants it.
