# Connectathon in the workspace: design

**Current design.** See the [Stoke PRD](stoke-prd.md) and [build notes](workspace-build.md#connectathon-identity-and-current-evidence). A lead publishes a page under the event in the FHIR space. FMG can manage the pages through ordinary wiki editing. No approval state or formal report is required. A lead can write up results on the track, link a separate page or contribute to an event-wide report.

## Earlier prototype
 Decisions: track and event pages are wiki pages (`Composition`, since Dec 11; they were form responses before); sign-ups are QuestionnaireResponses (no Device/Organization); demo sign-ups use jmandel-bot, lloydbot and Demo User systems in the SMART Imaging track, clearly marked as examples. Simplified in December 2026 to the screens below.

Evidence: `docs/connectathon-research.md`; data in `data/connectathon/` (Connectathon 44: 26 tracks from Confluence, 178 page gaps; SMART Imaging Access, now a 27th track; templates). Builds on the workspace design (spaces are `Group`, forms are `Questionnaire` / `QuestionnaireResponse`).

## What the research says we must fix

- **Inconsistent track pages:**
  - Kickoff calls: 10/26 have no date, and only 10 give a join link.
  - Roles and scenarios: 8 have no system roles, 7 have no success criteria, and 3 still contain template help text.
  - 9 carry stale text from earlier events.
- **A broken event index:** 25 rows for 26 tracks, with 5 of 10 columns empty in every row.
- **No structured participant roster:** only 3/26 pages have one.
- **Free-text report-outs** that can't show FMM 2. None of the 5 sampled report-outs completed the FMM 2 fields, and the system counts read "#", "15?" and "2".
- **SMART Imaging Access needs FMM 2 evidence** (at least three independent systems) from its January 21 virtual session, four weeks before its February 19 ballot.

## What the workspace does now (simplified Dec 2026)

The first build had a tracks dashboard, readiness checks, a results matrix, a report-out form and an FMM 2 check. It was too much to start with: those were removed (code, forms and data). They can come back once the basic pages are in use.

| Screen | Shows | FHIR |
|---|---|---|
| Event page (`/s/<EVENT>`) | Title, dates, format, the Confluence page; the next key date, with all key dates behind a disclosure; a searchable track list (leads, kickoff date, number of sign-ups) | `Group` (kind event); its page is a wiki page (`Composition/page-<Group id>`, subject = the event Group, category home): the summary is the dates and format, `## Key dates` a list (`YYYY-MM-DD[ – YYYY-MM-DD]: what happens`), `## Event details` the rest of the Confluence page (collapsed). The event also has a **Track page** template (`Composition/template-<event>-track`) |
| Track page (`/s/<TRACK>`) | Summary, leads, links (spec, Zulip, kickoff, Confluence), the description, roles, scenarios (steps behind "Details"), prerequisites, call for participants; Sign up; a link to open decisions | track `Group` (extension `part-of-event` → event Group; leads are `member`s with role lead, as `Practitioner`s); the page is a wiki page (`Composition/page-<Group id>`, a copy of the event's Track page template): summary, `## Links` (one item per link; the kickoff item reads `Kickoff Mon D, YYYY, <time> ([Join](…))`), `## Description`, `## Roles` and `## Scenarios` (one `###` per entry), `## Prerequisites`, `## Call for participants`, `## Track details` (everything else, collapsed). Any account edits its shared draft and publishes it; "Edit track page" opens the wiki editor |
| Participants (`/s/<TRACK>/participants`) | Signed-up systems: name, organization, roles; "example" marked; your own sign-ups can be edited or withdrawn | one **Participation** Questionnaire per track (choices = the `###` names under Roles and Scenarios on the track page; free text when the page has none; the proxy rewrites the form when the page is published); each sign-up is a `QuestionnaireResponse` (subject = track Group, author = Practitioner) |
| Open questions | Decision issues, found with `type = Decision` | `Task` with issue type `decision` |

Inside an event, the sidebar lists only the event and its tracks. Not in scope: calendar, writing back to Confluence, registration and fees.

## Data import (`scripts/import-connectathon.ts`)

- **Connectathon 44:**
  - The event Group, with key dates (and their Zoom links) on its page, and the event's Track page template (headings and hints from `templates.json`).
  - 26 track Groups, each with its page (a copy of the template, `from-template` set) holding every template field as written (emails, Zoom links and passcodes, as approved). Unfilled template rows ("Role 1 Name:") stay in the source as hints, so they are not sign-up choices.
  - Leads as Practitioners.
  - A participation Questionnaire per track.
  - Excluded: the API keys shown on PIQI's page and the test-server client secret on the Track Support page (these are credentials, not track content).
- **SMART Imaging Access:** a Connectathon 44 track (`Group/smart-imaging-2027-01-track`, key SIA) whose testing runs as a separate virtual session on January 21, 2027. It was a candidate standalone event until December 11, 2026; `scripts/narrow-to-connectathon.ts` folded it into Connectathon 44.
  - Its page drafted from the IG and call notes, a copy of the Connectathon 44 Track page template; the summary starts by saying it runs as a virtual session on Jan 21. The 8 derived roles are marked "proposed".
  - The participation form, and four example sign-ups from jmandel-bot, lloydbot and Demo User systems, each marked "example".
  - Decision items D1–D10 with their evidence and stated/inferred labels.
  - The 3 open GitHub issues (#13, #22, #23) and the December 17 proposals as issues in the track space, linked to their sources.
- Every imported record carries its Confluence page id or URL and the import date.

## Wiki pages (done Dec 11)

Track and event pages moved from form responses to wiki pages (`scripts/migrate-pages.ts` converts an existing server, keeping edits made in the app) (`Composition`, subject = the track or event Group, Markdown sections). Roles and scenarios become coded sections, so sign-up choices are still generated from them. Leads stay Group members. The track template is a page template. Next: the kickoff call becomes an `Appointment` in the Calendar round. Sign-up stays a form.
