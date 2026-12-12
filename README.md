# <img src="src/logo.svg" width="32" height="32" alt=""> Stoke

A workspace that lives in FHIR, used to run HL7 FHIR Connectathon 44. Spaces hold issues, forms, wiki pages and Connectathon events and tracks, with live presence and scoped tokens for agents. The only datastore is an unmodified FHIR R4 server (HAPI FHIR JPA): issues are `Task`s, comments are `Communication`s, people are `Practitioner`s, spaces are `Group`s, forms are `Questionnaire`s with `QuestionnaireResponse`s, wiki pages are `Composition`s, and trackers (key prefix, workflow, fields) and saved searches are `Basic` resources (see [docs/workspace-design.md](docs/workspace-design.md)).

**Live:** https://stoke.exe.xyz · **FHIR API:** https://stoke.exe.xyz/fhir · **How it works:** [docs/fhir-design.md](docs/fhir-design.md) (also at [/about](https://stoke.exe.xyz/about))

![The SMART Imaging Access track in Connectathon 44](docs/screenshot-track.png)

## Features

- Two modes, switched in the top bar: **Pages** (spaces, with their pages, forms and participants in the sidebar) and **Issues** (trackers and saved searches in the sidebar). The URL sets the mode; Home and Inbox keep the one you were in. A space opens on its pages, Confluence-style (`/s/<KEY>`): its home page when it has one, else the tree of its pages, with a quiet "Issues in this space" link (a home page that wants issues on it uses an `issues` block). Old `/s/<KEY>/issues…`, `/s/<KEY>/reports` and `/p/<KEY>/…` links go to the space
- One issue list everywhere (`src/views/IssueList.tsx`): the context's scope as removable chips (`tracker = FHIR`, `space = FHIRI`), your own terms in the query language, a table one server page at a time (sort, columns, CSV, bulk edit, Save search), and counts per status. The tracker page, Search, the Inbox, a person's page, an issue's sub-tasks and `issues` blocks in pages all use it. There are no boards, backlogs, sprints or ranking
- A space's Pages (`/s/<KEY>/pages`): every page as a tree you filter as you type (or grouped by kind: minutes by meeting series and month, requests, decisions), from the space's outline (`Group/<id>/$outline`, kept by the proxy), so a 1,445-page space opens at once. In Pages mode the sidebar shows, under the space you are in, its shortcuts (links kept on the space, `space-shortcut`; a ported Confluence space brings its "Space shortcuts") and a collapsible page tree that opens to the page on screen
- Find (⌘K): one box scoped to the space you are in (a removable "in <space>" chip): page titles at once from the outline, then page text and issues; without the chip, the whole site
- A page per person (`/people/<id>`): their spaces, open issues, reported issues, recent activity, action items and pages; every @mention and name links there
- Trackers, separate from spaces: a tracker (`/t/<KEY>`) is a key prefix with its numbering and references to a shared workflow and field set, and cuts across spaces; a space is the organisational home and lists the trackers it uses. Issues belong to a tracker (their key) and are owned by a space (which can change). HL7 Jira projects are mirrored as live trackers whose issues' histories are replayed as Stoke transitions (`scripts/mirror-jira.ts`), with "Discuss in Jira" on each issue
- Workflows shared across trackers (`/workflows`), every transition a form (FHIR Questionnaire with SDC pre-population, conditions, calculations and definition-based extraction): named transition buttons on the issue, a pre-filled form when a card moves, each transition and its answers in History, and `POST Task/<id>/$transition` for agents. Ships HL7 Jira's FHIR specification feedback workflow (derived from HL7's documents and the Jira data; docs/workflows.md), a Connectathon track workflow and a Basic one
- Forms: a builder (sections, show-if conditions, help text, versions once a form has answers), a fill page that works as a public link (anonymous answers on public forms), response tables and summaries with CSV export, and `$validate`. A bug-report form can create an issue from each response, linked both ways; "Ask someone to fill this" creates a form request that shows on the board and in their Inbox and closes when they submit
- Page building blocks: live lists of issues, pages, action items, responses, forms or people (a query and a `show` line in a code fence; sortable, CSV, live), page properties (`- Key: value`, typed when a template declares them), `![[Page#Section]]` reuse, callouts, an automatic outline, a side column (`## Title {aside}`), and action items (`- [ ] @anne Do it by 2027-01-07`) in each person's Inbox. Help at `/help/pages`; agents: `/llms-full.txt?section=pages-syntax` and `Composition/<id>/$render` (docs/page-blocks.md)
- Paste or drop images into any Markdown editor (wiki pages, descriptions, comments): resized and stripped of metadata in the browser, stored as FHIR `Binary` resources and shown as `![alt](/fhir/Binary/<id>)`
- Issue view with Markdown descriptions and comments (an edited comment shows its earlier versions), `SIA-3` / `#123` / `@person` references, links, sub-tasks and history
- Every object page has one header row: the title, then one action row: who else is here, the object's own actions (Create sub-task, Link issue, Ask someone to fill this, Amend), Edit (where editing is a separate page), History (event and track pages; elsewhere it is a tab on the page), Copy link, Delete, then **Agent ▾** (one click copies an onboarding prompt with a scoped token) and **FHIR ▾** (the request, View as JSON, Where each field lives, Validate, Version history, Copy curl). No ⋯ menu
- The FHIR overlay is optional: **Show FHIR details** in the account menu (signed in or out; remembered as `stoke.showFhir`, on by default) hides FHIR ▾, the FHIR and How it works links, the compiled query under Search, resource ids and FHIR wording. Everything else works the same with it off. FHIR things carry a cube mark, agent things a robot mark
- **Query language** (`tracker = SIA AND type = Decision AND done = false ORDER BY key`; `space = FHIRI AND workgroup = "FHIR Infrastructure"`), with typeahead, compiled to FHIR search. OR runs as plain searches whose union the proxy pages (`Task/$or`: no id lists), and every compiled URL is shown under the query
- Live updates (polling `Task/_history?_since`, which also catches deletes), optimistic concurrency (`If-Match`), and transactions for bulk moves
- Open read/write: pick or create an account (a `Practitioner`). There are no passwords. Optional GitHub OAuth sign-in

![An issue viewed as FHIR](docs/screenshot-fhir-view.png)

## Layout

- `server.ts`: Bun server that serves the React SPA and proxies `/fhir` to HAPI (a browser opening `/fhir` itself as a page gets the app's FHIR page). Writes are limited to Task, Communication, Basic, Group, Questionnaire, QuestionnaireResponse, Composition and Binary (images; plus creating a Practitioner), follow per-type ownership rules, are stamped with the acting user, and are recorded as `Provenance`. Submitting a response also closes the form request it answers and, for a bug-report form, creates the issue, in the same transaction.
- `src/model.ts`: the issue ↔ FHIR mapping.
- `src/kinds.tsx`: the kind registry (issues and spaces; forms and responses register in `src/forms/kinds.tsx`). `src/views/kit/` holds the building blocks it drives: the shared header row (`PageHeader.tsx`), the detail layout, comments and history on any resource, links to any resource, and a list view.
- `src/app.tsx`: the shell. Top bar: logo, the Pages · Issues switch, Search (Find), Create (its first choice follows the mode) and the account menu (My open issues, Agent tokens, Live updates, account, then Theme and Show FHIR details); the footer links FHIR and How it works (with FHIR details shown) and llms.txt; a "Reconnecting…" / "Offline" notice appears only while the live stream is down.
- `src/views/FhirPage.tsx`: `/fhir` (old `/fhir-console` redirects). Query: any read, with a JSON explorer, paging, headers and curl, plus Validate and the field table for a resource of a known kind (`&show=validate` runs it, `&show=fields` scrolls to the table). Traffic: every FHIR request the tab has made.
- `src/settings.ts`: the Show FHIR details setting (`useShowFhir`, `<FhirOnly>`).
- `src/agent/`: the Agent menu, onboarding prompts, agent tokens and `/llms.txt` (docs/agent-pivots.md).
- `src/binary/`: images in Markdown: the Binary write rule and serving (`server.ts`), the hourly sweeper (`sweep.ts`), paste/drop upload in the editors (`upload.ts`).
- `src/workflow/`: workflows (docs/workflows.md): `engine.ts` (check a response, extract it into the issue, make a transition; shared by the proxy, the browser and the Jira import), `forms.ts` (building transition forms), `templates.ts` and `hl7.ts` (the shipped workflows), `server.ts` (the proxy's rules and `$transition`, `$create`, `$populate`, `$update-workflow`). `src/forms/sdc.ts`: SDC expressions with fhirpath.js.
- `src/forms/`: the forms engine (`model.ts`, `api.ts`, `Builder.tsx`, `Fill.tsx`, `Responses.tsx`, `ResponseView.tsx`, `summary.ts`, `extract.ts`), form requests (`requests.ts`) and the Forms pages (`pages.tsx`: `/s/<KEY>/forms`, `/forms/<id>`, `/forms/<id>/fill`, `/responses/<id>`).
- `src/connectathon/`: Connectathon event and track spaces (event and track pages as wiki pages, sign-ups; docs/connectathon-design.md).
- `src/wiki/`: wiki pages (Composition): model and Markdown ↔ sections, drafts and publishing, the CodeMirror editor, the page screens.
- `src/query.ts`, `src/querySuggest.ts`: the query compiler and typeahead.
- `src/port/`: porting into Stoke: `confluence.ts` (Confluence storage format → Markdown), `jira.ts` (Jira markup → Markdown), `jql.ts` (JQL → the query language, against the mirrored trackers).
- `src/markdown.tsx`: rendering with issue references and mentions.
- `scripts/`:
  - `conformance.ts`: publishes the CodeSystems, ValueSets, extension StructureDefinitions, the `issue` Task profile and the custom SearchParameters (`search-params.ts`). Run it before loading data; safe to re-run.
  - `import-connectathon.ts`: imports Connectathon 44 and its tracks, including SMART Imaging Access, from `data/connectathon/` (not in the repository) straight to HAPI, with the demo accounts it writes as; re-running changes nothing.
  - `test-proxy.ts`: checks the proxy's write rules against a running server with the Connectathon data. It writes test data, so use a disposable copy.
  - `narrow-to-connectathon.ts`: one-off for an existing server: archives, then deletes the SIG, IGP and SUSHI spaces and everything only they used, and folds the SMART Imaging Access event into Connectathon 44 as a track (`--dry-run` first; writing needs `--archive <dir>`). Re-running changes nothing.
  - `migrate-pages.ts`: one-off for an existing server: turns the Connectathon track and event page responses (with any edits made in the app) into wiki pages, then deletes the responses, the Event page and Track page forms and their Provenance (`--dry-run` first). Re-running changes nothing.
  - `migrate-page-blocks.ts`: one-off for an existing server: Facts sections become Properties, the track template declares typed properties, track pages get Kickoff and Leads properties, the event page gets its Tracks list, and every page and draft is stamped as the proxy stamps a write; then `$reindex` of Composition (`--dry-run` first). Run `conformance.ts` before it. Re-running changes nothing.
  - `migrate-trackers.ts`: one-off for an existing server: every key prefix in use becomes an explicit tracker (keys unchanged, counter moved from the space), every issue names its tracker and space, spaces list their trackers and lose the counter, `project =` in saved filters and lists becomes `tracker =` (`--dry-run` first; run `conformance.ts` before and after). Re-running changes nothing.
  - `migrate-lists.ts`: one-off for an existing server, for the one-list design (docs/ux-audit.md): archives (`--archive <dir>`) and deletes sprints and removes the sprint extension from issues; `--strip-rank` removes the inert rank extension (it rewrites every issue, so leave it off for mirrored trackers); slims ported pages (no `Port` property; import-source keeps url, page id and dates); `$reindex` of Questionnaire for the new `space` SearchParameter (`--dry-run` first; run `conformance.ts` before). Re-running changes nothing.
  - `migrate-workflows.ts`: one-off for an existing server (after migrate-trackers): writes the shipped workflows, their forms and field sets, points every tracker at one, removes the per-tracker copies and keeps every issue's state valid (`--dry-run` first). Re-running changes nothing.
  - `mirror-jira.ts`: mirrors HL7 Jira projects from fhir-community-search's SQLite export (`--db`) as live trackers on HL7's workflows: each issue's history replayed as Stoke transitions (replay mode through the proxy with the import credential, or bulk mode straight to HAPI with the same result), issues owned by their work group's space, comments by mirrored accounts at their times; a refresh replays what Jira changed since and reports issues also changed in Stoke.
  - `test-workflows.ts`: standalone functional tests of workflows against any Stoke base URL (it makes and removes its own tracker, accounts and issues): every FHIR transition, going back, roles, tokens, the import credential, concurrency, workflow changes, form edge cases; a pass/fail line per story.
  - `port-confluence.ts`: ports a Confluence export (docs/confluence-port.md); Jira keys of mirrored issues become live references and JQL tables issues lists.
  - `migrate-ported-pages.ts`: one-off for a server holding a port when the port cannot re-run (an export without read-restriction data): re-converts only the pages already there from the cached export and updates them in place (layouts as `{aside}` sections, recently updated, last editor and edit), skipping pages the export marks restricted and pages edited in Stoke (`--dry-run` first). Re-running changes nothing.
  - `rename-namespace.ts`: one-off for an existing server: moves every resource from one canonical base to another (`--from https://jirafhir.exe.xyz/fhir --to https://stoke.exe.xyz/fhir`), SearchParameters first, then `$reindex` (`--dry-run` first).
- `deploy/`: Docker Compose file for HAPI + Postgres, and the systemd unit for the Bun server.

## Run it

```sh
docker compose -f deploy/docker-compose.yml up -d     # HAPI on localhost:8080 (give it a minute)
bun install
bun scripts/conformance.ts http://localhost:8080/fhir
bun scripts/import-connectathon.ts http://localhost:8080/fhir   # reads data/connectathon/
PUBLIC_URL=http://localhost:8000 bun server.ts        # http://localhost:8000
```

Environment: `FHIR_UPSTREAM` (default `http://localhost:8080/fhir`), `PUBLIC_URL`, `PORT` (8000), `READ_CACHE_MB` (the proxy's read cache, default 64; 0 turns it off). `/ops/stats` shows read-cache hits and misses, open streams and live Subscriptions. Optional: `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_SECRET` for GitHub sign-in (OAuth callback `<PUBLIC_URL>/auth/callback`).

## Data

- **Connectathon 44** (January 12–14, 2027, virtual): the event and its 26 tracks, copied from their HL7 Confluence pages (leads, links, roles, scenarios), each with a sign-up form. Every record names its source page and import date.
- **SMART Imaging Access**, a 27th track whose testing is a separate virtual session on January 21, 2027. Its page is drafted from the IG and call notes; its issues are decision items, the open GitHub issues and their proposals; four example sign-ups come from the demo accounts (jmandel-bot, lloydbot, Demo User), each marked as an example.

## License

MIT
