# One list per kind; Pages · Issues (Dec 2026)

Design: docs/ux-audit.md (audit, proposal, what was built), docs/workspace-design.md "Shell". Josh's decision: one issue-list core embedded where it helps, each place keeping its own surroundings; no boards, backlogs, sprints, ranking or Reports; pages from a light outline; index instead of app-side ORs.

| Thread | Status |
|---|---|
| IssueList: scope chips, query terms, server-paged table, status counts, CSV, bulk edit, Save search; on the tracker page, a space's home, Search, Inbox, person pages, sub-tasks and `issues` blocks | done |
| Boards, backlogs, sprints, ranking, Reports, the space Issues tab, Basic search mode, the old palette removed; old URLs redirect | done |
| `Group/<id>/$outline` (proxy-kept); Pages view as a filterable tree and By kind; the reading trail; no whole-space page loads | done |
| Find (⌘K) with a removable "in <space>" chip | done |
| Start-up: spaces and trackers gate the page; `Practitioner/$directory` for names | done |
| Forms by the `space` SearchParameter; responses filterable and paged | done |
| OR queries paged by the proxy (`Task/$or`), HAPI-3069 fixed | done; test over 9,000 matches |
| `involves` on Task (stamped `issue-involved`) and Composition; "updated" is Task.lastModified | done; backfill run on test HAPI and stoke-port |
| Person pages (`/people/<id>`); mentions and names link there | done |
| Sidebar: no horizontal scroll at 240–480 px (indented tracks were 17 px too wide); page-tree titles wrap | done |
| Open: the first visit after an app restart waits about 2.6 s for the space's `$outline` (FHIRI landing cold 4.0 s once; 0.8–1.3 s cold after that, 0.4 s warm) | open |
| Lists page inline: every list block shows 10 rows (`limit N` = page size), "Show 10 more · N more", "Show fewer"; `issues` blocks page through the server; `$render` gives `pageSize` | done |
| Time windows (`updated > -30d`, h/d/w/m/y, `today`) on every kind's date fields (forms gained `updated`); autocomplete, help and llms-full from one list (`DATE_WINDOWS`); the pages column `published by` is now `updated by` | done |
| `scripts/migrate-lists.ts` (sprints, ported-page slimming, Questionnaire reindex) | done on stoke-port (0 sprints; 1,804 pages slimmed) |
| Production: deploy; `conformance.ts`; `migrate-lists.ts --dry-run`, then with `--archive`; `backfill-involves.ts --dry-run`, then without; restart. Read-only check (Dec 12): 0 sprints, 16 issues with an inert rank, 3 saved filters (none uses sprint or rank) | open (coordinator) |
| Open: a mirror re-import that rebuilds Tasks drops `issue-involved` (re-run the backfill after it); the issue page and New issue still load the space's 1,000 newest open issues for parent and label pickers; status counts are one search per state | open |

# Shared workflows; every transition a form (Dec 2026)

Design: docs/workflows.md. Josh's decision: shared workflow definitions (as Jira shares workflows), every transition a FHIR Questionnaire with SDC, a clean break (one migration, no shims). Correction (Josh): HL7 Jira is mirrored live, its history replayed as Stoke transitions; the read-only flag is gone.

| Thread | Status |
|---|---|
| Model: workflow, field set and tracker Basics (tracker → workflow + field set + source); transitions with from, to, who (anyone / members / leads), form, fixed resolution, clears; transition records (QuestionnaireResponse with transition-record); fields as a shared field set (a Task profile per field set does not work in HAPI: re-slicing fails `$snapshot`, the key discriminator fails `$validate`) | done |
| SDC with fhirpath.js in browser and proxy: launchContext (%issue, %user, %space), variable, initialExpression, calculatedExpression, enableWhenExpression, answerExpression, definition-based extraction, `$populate` | done; unit tests `src/workflow/*.test.ts` |
| Proxy: `$transition`, `$create`, `$populate`, `$update-workflow` (state mapping); direct changes of state, resolution, resolved time and locked fields refused; plain POST Task refused; workflow, field set and form rules; import credential (`STOKE_IMPORT_SECRET`: past times, own keys, mirrored definitions) | done; test-proxy 695 checks pass, `scripts/test-workflows.ts` 18/18 stories (dev mode, test HAPI) |
| Templates: Basic, Connectathon track, FHIR specification feedback (derived from HL7 documents and the snapshot; no change history in it), HTA, UTG proposal | done |
| `scripts/migrate-workflows.ts` | done; rehearsed on the Dec 12 production dump: 73 resources in 1 s (5 field sets and workflows, 48 forms, SIA on Connectathon track, 16 issues; In Review → In progress for 4); second run writes nothing; smoke test all pages ok; a Start transition and a refused status PATCH on the copy |
| Conformance: workflow and field-set profiles, workflow/transition/record extensions, transition and launch-context code systems, SearchParameters tracker-workflow, tracker-field-set, transition | done |
| UI: transition buttons, transition dialog (pre-filled, live validation), board moves open the form, History with answers, `/workflows` admin with the form builder (SDC expressions), Create through the Create form | done; screenshots `~/hobby/.agent-scratch/workflows/shots/`; smoke test all pages ok |
| Jira replay and bulk import (`scripts/mirror-jira.ts`, `src/workflow/replay.ts`): replay through the proxy with the import credential, bulk to HAPI, same resources (`scripts/test-replay.ts`, 18 of 18); resumable; unmirrored links dropped and counted; restricted issues never written; refresh replays what changed and reports issues also changed in Stoke | done on the June snapshot (synthesised histories: no changelogs in it); bulk all FHIR 902 s, replay 35 issues/s (docs/workflows.md) |
| Real Jira histories: exporter with `expand=changelog` and every raw response kept compressed (`.scratch-workflows/fcs/jira/export-history.ts` in the worktree, on a scratch copy of fhir-community-search; cookies in memory from Josh's browser over CDP, 2 req/s, stops on a challenge, restricted issues stripped to keys) | blocked: the run against jira.hl7.org was refused by the permission check and needs Josh's explicit approval; a one-page probe matched what replay reads |
| Confluence port: read-restricted pages (own or inherited) never ported, an export without restriction data refused, earlier-ported restricted pages deleted | done in `port-confluence.ts`; the re-port of stoke-port needs a re-export with `restrictions.read` (confluence.hl7.org refuses scripted requests) |
| Open: Published with a no-change disposition (55), Applied with Retracted (10) and dispositions in Submitted or Waiting (~40) have no path in the FHIR workflow; Propose disposition always lands in Triaged; PSS has no workflow until its data is exported; who may make FHIR transitions is "members" of the issue's space, not Jira's work-group roles | open |
| stoke-port (private clone): app deployed; conformance; migrate-workflows (6,750 resources in 122 s; a second run writes nothing); mirror-jira bulk replay of FHIR, HTA and UP (51,558 issues, 706,319 resources in 1,654 s through an SSH tunnel; end state equal to Jira for 51,434; a refresh writes nothing in 47 s); disk 5.7 GB free after. FHIR-55151 shows Create, Triage, Resolve and Apply by Lloyd McKenzie at Jira's times | done (synthesised histories) |
| Browser end-to-end (`~/hobby/.agent-scratch/workflows/e2e-workflow.cjs`, seeded by `ui-seed.ts`): board drop opens the pre-filled Resolve form, live validation, calculated vote, submit, History, Reopen | pass |
| Production: deploy the app; `bun scripts/conformance.ts http://localhost:8080/fhir`; `bun scripts/migrate-workflows.ts http://localhost:8080/fhir --dry-run`, then without; `conformance.ts` again; restart the app (read cache) | open (coordinator) |


# Trackers, separate from spaces; HL7 Jira mirror (Dec 2026)

Design: docs/fhir-design.md "Trackers and spaces", docs/workspace-design.md "Trackers". Josh's decision: a clean break (no defaults that make the new model act like the old, no shims; one migration, old code deleted).

| Thread | Status |
|---|---|
| Model: tracker = Basic (code tracker; key prefix, counter, states with columns, resolutions, types, fields, source, read-only); space = Group (lists the trackers it uses, first = Create default); issue = Task with issue-tracker and issue-space extensions and issue-field values | done |
| Proxy: keys minted from the tracker's counter (If-Match, retried), state/resolution/type/fields/Task.status checked against the tracker, mirrored issues and their comments refused, tracker key/counter/source/read-only immutable, spaces may change members and trackers | done; test-proxy 683 checks pass (dev mode, test HAPI) |
| Query language: tracker, space, done, tracker fields by key or name (`workgroup = "FHIR Infrastructure"`); project retired with a pointer; autocomplete; list blocks and count() rows on `space` | done |
| UI: Create picks the tracker; issue page shows tracker, key, space (movable), fields, "Discuss in Jira" on mirrors; board per space and tracker (columns from the tracker, 100 cards a column); Issues tab across trackers; `/t/<KEY>` tracker page; issue references are chips with summary and status | done |
| `scripts/migrate-trackers.ts` | done; rehearsed on the Dec 12 production dump (47 resources in 1 s; second run writes nothing); run on test HAPI and stoke-port |
| Production: deploy; `conformance.ts`; `migrate-trackers.ts --dry-run`, then without; `conformance.ts` again; restart the app | open (coordinator) |
| HL7 Jira export: needs Josh signed in to jira.hl7.org in his Chromium (HL7 SSO asks for a password); the mirror ran on the fhir-community-search `jira-latest` snapshot (2026-06-08: FHIR, HTA, UP; no PSS) | blocked on sign-in |
| Mirror (`scripts/mirror-jira.ts`) into stoke-port (143,700 resources in 580 s; HAPI 130 MB → 1,775 MB; re-run writes nothing): read-only trackers FHIR, HTA, UP; work groups → ported spaces (fhir-i FHIRI, fmg FMG, sd SD, cdamg CDA) else JIRA; comments by mirrored accounts; refresh by Jira's updated time; removed issues labelled | done (snapshot data) |
| Confluence port: real space keys (`--yield-key FHIRI=FHIRITEST` on stoke-port), mirrored keys as live references, JQL tables as issues lists (`src/port/jql.ts`), whole FHIR-I space (1,439 pages) exported in bulk | done |
| Open: PSS and the saved filters behind `filter=23033` (46 FHIR-I minutes pages) need the live Jira export; a full refresh rewrites every issue (each open tab's live poll would then page through it); the 40k-issue fallback space JIRA has 5,159 open issues (a space loads its newest 1,000 open, cold 5.1 s for all 5,159 lean): split it by work group into more spaces once those are ported | open |

# Load round 3: the HL7 Jira mirror and the FHIR-I port at load (Dec 2026)

Same method as round 2 (stoke-loadgen against the 2 vCPU / 4 GB clone stoke-load; JFR, pg_stat_statements, per-route timings, CPU steal), on a fresh production dump plus the §4b data set: 52,300 Tasks (50,686 mirrored FHIR), 95,000 comments, 1,961 pages (1,445 in FHIR-I), 2,300 accounts; HAPI database 1.8 GB. The generator adds FHIR-I/JIRA browsing (Issues tab, boards, `/t/FHIR`, mirrored issues with long threads, ported minutes with chips and lists), tracker-field queries, count columns over big trackers, and a mirror refresh of 200 changed issues during runs. Results: `~/hobby/.agent-scratch/load3/PROGRESS3.md`.

| Thread | Status |
|---|---|
| Space page lists without sections, titles from the same search (one cache entry; FHIR-I page views were three 8.7 MB requests, 4.9 s cold) | done |
| Mirror refresh reads only Jira's changes (`--full` for the old whole-tracker read); 89 s -> 9 s for 200 issues under load | done |
| Backstop: authors of outside writes from the Provenance in the same window (116,000 searches during the full mirror) | done; tests |
| Live boards: one poll per space at a time; after a notice, the space's changes (`_lastUpdated=ge`) and named issues at a newer version, not every write since; a move notifies the space left | done; tests |
| Read cache judges outside writes of issues, comments, pages and responses by resource (a refresh no longer empties every space's lists) | done |
| Open: HAPI JSON parse/serialise is 62% of HAPI CPU (1,000-issue space loads, 200-row lists, `_total=accurate` counts over 50k); full-text (`_content` over 95k comments) 150-200 ms a search; the JIRA space's 1,000-issue list reloads after each refresh that touches it; the polling fallback still walks the whole type history | open |
| Open: test-proxy needs a HAPI in this release's tracker model (the shared test HAPI now holds another agent's workflow model) | open |

# Confluence port prototype (Dec 2026)

Design and results: docs/confluence-port.md. A 552-page slice of confluence.hl7.org is ported into stoke-port.exe.xyz (private clone); since Dec 12 the whole FHIR-I space (1,753 pages in all).

| Thread | Status |
|---|---|
| Converter (`src/port/confluence.ts`, tests) and importer (`scripts/port-confluence.ts`): stable `cf-` ids, proxy-equivalent stamping, Provenance, a re-run writes nothing, pages edited in Stoke kept | done |
| `@<account id>` mentions render as links (imported accounts have no login) | done |
| Panels are their title and content, not quotes (nested panels made "> > >"); untyped ADF panels too; info/tip/note/warning stay callouts | done; stoke-port re-converted (11 of 1,753 pages lost all their non-alert quote lines; FHIR home 35718269 has none) |
| Recently-updated: `in this space AND updated > -30d`, newest first, `show title, updated by, updated`, `limit <max>` (default 10) | done; migrated on stoke-port |
| Links point inside Stoke when the target is ported or mirrored (`src/port/links.ts`: Confluence URLs in every form incl. tiny links, Jira browse and JQL URLs); links out show an arrow, legacy HL7 hosts also their name; `port-confluence.ts` (pages) and `migrate-links.ts` (mirrored issue text) apply it in place | done; migrated on stoke-port |
| Gaps, ranked in the doc §7: Jira chips and lists; attachments (DocumentReference + storage); tables Markdown can't express; labels as a multi-valued property; page-tree `_elements` for large spaces; old-URL redirects; account claim and names in mentions; read restrictions on export; `[[Page|label]]`; template inference; form plugins; comment threads; blog posts | open |
| Before any real cut-over: an export from HL7's side (the WAF challenges browser traffic) with `restrictions.read`; decide what restricted pages become | open |

# Load round 2: performance to the acceptance bar (Dec 2026)

Measured from a data-centre load generator (stoke-loadgen) against a 2 vCPU / 4 GB clone of production, with JFR on HAPI, pg_stat_statements, server-side request accounting (`/ops/stats`) and CPU steal recorded. Scripts and results outside the repo (`~/hobby/.agent-scratch/load/`, `.scratch-load2/` in the worktree).

| Thread | Status |
|---|---|
| Request accounting: `/ops/stats` counts per class (static, read, live, write) with server time, HAPI calls and time, SSE frames by event, per-route timings (`?routes`); `Server-Timing` on /fhir (`src/opsMetrics.ts`) | done |
| Read cache judges a search's filters (a write matters only if its resource matched before or after; unknown filters left out); gzip-only answers; 5 min TTL; the proxy's own reads (current version, rule lookups, live facts, stamping, `$render`) through it; HAPI's answer primed after a single write | done; hit rate 69% -> 87% on a day |
| Unstored searches (`no-store, max-results`) for `_count` >= 100 that fit; `POST <Type>/_search`; the query language's OR merge posted (no `_filter` fallback: 7 such searches took 98 s each) | done |
| Draft saves: one-line draft narrative (no whole-page text), checks from the cache, Hibernate Search `read-sync` | done; a save 138 -> 81 ms in the proxy, HAPI calls 3.9 -> 1.0, Postgres 13.6 -> 8.5 ms |
| Co-editing: typing every 100 ms, cursor 250 ms; saves at most every 5 s, only on change, at once on leave/publish | done (Josh: 5 s gap is fine for implicit saves) |
| Draft history expunged on publish, in batches of 500 (one call of 8,572 versions ran HAPI out of heap) | done; test-proxy checks |
| Live bus replay buffer bounded by bytes (32 MB): Bun RSS grew to 1.4 GB with full drafts in it | done; RSS ~150 MB over a day |
| Count columns: one page of 1000 lean resources (was 5 sequential pages), split into searches of 8 rows' values (a sign-up re-reads one chunk); one page-title request per space for all prose blocks (was 7); titles with commas percent-encoded in `![[…]]` and stamping (were refused by HAPI) | done |
| Read cache re-fetches hot answers a write drops (`READ_CACHE_WARM=0` off) | done |
| Acceptance (final build, one clone loaded at a time): day all page types p95 <= 142 ms, browser p95 174 ms; 300 at once p95 <= 444 ms, 0 failed; kickoff spike cold load p95 184 ms, 0 failed; soak 24 min memory levelling off; 500 at once degrades (p95 1-7 s) with 0.02% failed under 39% CPU steal | done; numbers in `~/hobby/.agent-scratch/load/PROGRESS2.md` |
| Open: publish of a block page and \$tick at 300 users (median 466 ms / p95 0.9 s, n=6; tick p95 0.8 s): 3-4 HAPI calls each, not yet profiled | open |
| A write or publish that can't reach HAPI: 503 with Retry-After (was 500) | done |
| Open: two clones on the same host steal each other's CPU (runs with both loaded are not valid); the event page in a real browser is three sequential stages (page, lists, count) | open |

# Page building blocks (Dec 2026)

Design: docs/macros-proposal.md (Phases 1 and 2, decided Dec 2026), as adjusted after Josh's review of a mockup (general primitives; page properties instead of "facts"; action items are page lines, not issues). Built: docs/page-blocks.md.

| Thread | Status |
|---|---|
| Live lists: fences named by list kind (`issues`, `pages`, `actions`, `responses`, `forms`, `people`), the query language with page scopes (`under this page`, `in this space`, `from template "…"`), `show` columns, sort, filter, CSV; one engine over `LIST_KINDS` (`src/blocks/resolve.ts`); one tab Subscription for all lists (`watchKind`) | done |
| Page properties (`## Properties`, any keys, any page; a template may declare types in hints); stamped `page-property` + `property` SearchParameter; header rows | done |
| Reuse: `![[Page#Section]]`, `[[Page]]`; ids recorded as `issue-link` (`link-target`); "Missing: …"; `$rename {title}` offered after a publish that renames | done |
| Action items: checklist lines naming a person, derived `action-item` extensions (stable ids), `action-owner-done` token, `$tick` from the reader view, Inbox "Action items", `actions` lists | done |
| Prose: GitHub alerts (two looks), outline at ≥ 1240 px, page mentions in the Inbox | done |
| Editor: checks (unknown kinds, fields, columns, forms, templates, pages, sections, undeclared properties with "did you mean", values that do not fit) and completion; hints link to /help/pages | done |
| Docs from one registry (`src/blocks/syntax.ts`): `/help/pages` (examples rendered live on sample data; FHIR notes with "Show FHIR details") and `/llms-full.txt?section=pages-syntax`; a test checks every kind and type appears in both | done |
| `Composition/<id>/$render`, `$tick`, `$rename` (property on a template; references to a renamed page) | done; test-proxy "Page blocks" |
| Connectathon: track template declares Type, Work group, Kickoff (date-time with the kickoff window), Leads (people); the event's track list is a `pages` list in the event page; dedicated track list, `kickoffOf` and the event's sign-up loading deleted; import writes properties and stamps | done |
| Production: deploy; `bun scripts/conformance.ts http://localhost:8080/fhir` (new SearchParameters and extensions); `bun scripts/migrate-page-blocks.ts http://localhost:8080/fhir --dry-run`, then without (about 5 min with the Composition $reindex); restart the app (read cache). Optional: re-run the import over the tunnel (`--dry-run` first; expect only pages not edited in the app to change) | open |
| Open: a space-wide "broken references" list (the editor marks them as you type); an embed's columns for "sign-ups per track" are gone from the event page (not a page property); `$tick` does not touch a draft line that was edited since; HAPI composites could not correlate owner and state, so action items carry an index token; Phase 3 (governance processes) not started | open |

# Agent and FHIR notation; FHIR as an optional overlay (Dec 2026)

| Thread | Status |
|---|---|
| One header action row (`src/views/kit/PageHeader.tsx`): presence, object actions, Edit, History (event/track pages), Copy link, Delete, then Agent ▾ and FHIR ▾ last. The ⋯ menu is gone; "Ask someone to fill this", Amend / Continue draft, Create sub-task and Link issue moved into the row | done |
| Marks: FHIR = cube, agent = robot head (`src/ui.tsx` icons `fhir`, `agent`), on the two menus, footer, FHIR page title, Provenance and history links, compiled query, via-agent, Agent tokens | done |
| Show FHIR details (`src/settings.ts`, account menu next to Theme, signed in or out, `stoke.showFhir`, on by default): hides FHIR ▾, footer FHIR and How it works, palette FHIR, compiled query, Bundle export, resource ids and FHIR wording; plain wording instead | done |
| New homes for things that only worked through the FHIR page: an edited comment's earlier versions (click "(edited)"); an agent token's writes (click its count on Agent tokens) | done |
| Open: Create sub-task / Link issue expand inline inside the header row; the FHIR page itself stays reachable by URL with the setting off; a search hit for a comment on an object with no page still opens the FHIR page | open |

# Search everything; compressed app bundle (Dec 2026)

Track native search defects, interoperability gaps, performance limits and verification in the [FHIR R4 search tracker](docs/engine-r4-tracker.md).

| Thread | Status |
|---|---|
| Whole-text narratives (`src/narrative.ts`): the proxy stamps every Task, Questionnaire and Composition it writes (pages: title + every section), the import too; `_text` finds words in descriptions, page bodies, form descriptions | done; tested on a copy of production with full text on (docs/fhir-design.md "Full-text search") |
| `scripts/backfill-narratives.ts`: narrative into the current version in Postgres (no new versions, `lastUpdated` kept), read-back check, `$reindex` | done; rehearsed on the Dec 11 dump (72 resources, reindex 4 min; re-run finds nothing) |
| Site search (`src/views/SiteSearch.tsx`): palette and Search page find issues, pages, comments, forms, people in parallel, grouped, with snippets; issue keys still jump; `text ~` = `_text`; suggestions and /llms-full.txt `query` updated | done |
| App shell precompressed in production (`src/appBundle.ts`): brotli / gzip / identity, `Vary`, immutable hashed files, `no-cache` index | done: cold load 1.52 MB to 417 kB; at 4 Mbit/s top bar 3.3 s to 1.1 s |
| Production: deploy; `bun scripts/backfill-narratives.ts http://localhost:8080/fhir --compose "-f deploy/docker-compose.yml" --dry-run`, then without; restart the app (read cache) | open |
| Open: a page's shared draft is found by `Composition?_text` (the app filters to final/amended); no stemming (`mentioning` misses `mentions`); results are newest first, not by relevance | open |

# Images in Markdown (Dec 2026, branch images)

| Thread | Status |
|---|---|
| Binary write rule, token scope, serving, rate limit (`src/binary/server.ts`, server.ts) | done; test-proxy "Images (Binary)" |
| Paste/drop in the wiki editor (Yjs), description, new issue, comments; resize + re-encode (drops EXIF) | done; Playwright e2e (two co-editors, description, comment, EXIF) |
| Hourly sweeper of unreferenced images older than a day (`src/binary/sweep.ts`) | done; scans every current workspace resource, so cost grows with the workspace |
| /llms-full.txt `images` section; issue and page prompts | done |
| Open: Markdown fields edited outside these editors (form descriptions, the sprint goal) take no paste; images in co-edit sessions that never checkpoint for a day could be swept | open |

# Polish round (Dec 2026)

Source: review agenda (26 items, ranked). Item numbers below refer to it.

| Stream | Items | Status |
|---|---|---|
| A: write paths and data correctness | 1 silent write failures, 2 dates one day early, 3 due-date PUT per keystroke, 13 live updates (deletes, sprints, comments), 14 sub-task parenting, 15 readable history, 16 empty/error states, 18 resolution and "Won't do" | merged; production `migrate-resolution.ts` run (6 SUSHI issues set to Won't do) |
| B: search and links | 4 two-sided issue links, 6 slow OR-of-AND query, 7 shared query links, 17 navigator sorting and export, 21 more query fields and operators | merged; production `migrate-links.ts` run (9 mirrored links dropped, $reindex). Open: `comment ~` (HAPI rejects `_has:…:content:contains`); >8-branch OR with non-`_filter` clauses still errors |
| C: FHIR modelling and server | 8 publish CodeSystem / StructureDefinition / SearchParameter and $validate, 12 single-transaction create with Provenance, 24 FHIR console, 25 proxy authorization | merged; production `conformance.ts` run (30 resources). It also fixed `saveIssue`, which never sent If-Match |
| D: mobile, keyboard, bulk | 5 phone navigation and issue layout, 9 card action menu and shortcuts, 10 multi-select and bulk edit, 11 dialog focus and Esc, 19 mentions inbox on home, 23 visual polish | merged (23 partial: due-date placeholder left to A) |
| Deferred | 19 watchers and notifications beyond mentions, 20 richer reports, 22 attachments, 26 project creation and settings | not started |

Already done before this round: Save filter dialog (replacing a browser prompt); comment `sent` stamped by the server.

Notes for remaining merges: HAPI next links are `…/fhir?_getpages=` (no slash); the `/^.*?\/fhir\//` pattern in Reports.tsx and Search.tsx breaks paging, so use `/^.*?\/fhir\/?/`. A stale If-Match gets 409 from HAPI, not 412.

Verification after all four merges (local copy of production data): stream B's query regression (12 examples + 10 saved filters, same results; slowest OR query 18.2 s to 36 ms); stream C's proxy test (all passed); browser smoke test of every main view at 1440 and 412 px (no page errors, no overflow); end-to-end create, edit, comment, history and delete through the new proxy.

# Workspace round (Dec 2026)

Design: docs/workspace-design.md. Decisions: space-first navigation; spaces become FHIR Group; this round = generalize + Forms.

| Stream | Scope | Status |
|---|---|---|
| R: generalize | kind registry, generic comments/history/links/FHIR view, space-first shell and URLs (with redirects), Group migration + proxy rules | merged to main (not yet deployed); verified on a local copy of production data (migration, proxy test, browser smoke and write tests at 1440 and 412 px). Production: deploy, then `migrate-spaces.ts` and `conformance.ts` against HAPI |
| F: forms engine | builder, fill renderer (enableWhen, required), response table and summaries, $extract mapping, as standalone modules under src/forms | merged |
| I: integrate | Forms section in the space shell, form requests (fill-form Tasks), bug-report form → issue, Inbox, cross-kind search | done on branch ws-integrate (not merged, not deployed). Kinds `form` and `form-response`; `/s/<KEY>/forms`, `/forms/<id>` (Build / Fill in / Responses / Response page, comments, history, FHIR), `/forms/<id>/fill` (public links), `/responses/<id>`; proxy rules for Questionnaire and QuestionnaireResponse; form requests and form → issue applied by the proxy in the response's transaction; Inbox "Forms to fill"; forms in the search palette. Verified on the local copy: `test-proxy.ts` (all pass, incl. every forms rule), browser end-to-end and smoke at 1440 and 412 px. Production: deploy, `conformance.ts`, `seed-forms.ts` (on the VM, against HAPI). Open: query has no form fields (only `type = "Form request"`); the seeded IGP responses predate the proxy, so they have no issues |

# Connectathon proof-out (Dec 2026)

Goal: run Connectathon 44 (Jan 12–14, 2027, virtual, 26 tracks) and the candidate standalone SMART Imaging Access connectathon (Jan 21, 2027) in the workspace.
Approved scope: event and track spaces with landing pages; participation forms and roster; results matrix and report-out (FMM 2 check); readiness checklist, decision items and event dashboard.
Data: all 26 tracks plus SMART Imaging Access in depth. Copy everything on the track pages (including lead emails and Zoom links), each item linked to its Confluence source and import date.

| Step | Status |
|---|---|
| 1. Research (process, templates, report-outs, 26 tracks extracted to data/connectathon/) | done (docs/connectathon-research.md) |
| 2. Feature design (docs/connectathon-design.md) | approved: form-backed track pages; sign-ups and results as QuestionnaireResponses; bot example participants in SMART Imaging |
| 3. Build (after streams R and F merge) | after 2 is approved |

# Release plan (Dec 2026)

1. Done: merged Connectathon screens (C2) and agent pivots (P); agent menu on event and track pages.
2. Done Dec 11: HAPI backed up (~/backups on the VM); deployed; migrate-spaces (3 Groups, 8 sprints), conformance (57), seed-forms (4 forms, 10 responses, 0 errors), import-connectathon run over an SSH tunnel from the local data (185 created, re-run 0 changes; 105 resources validated, 0 errors). Live checks: 21 page types at 1440 and 412 px with no errors or overflow; CATXLIV dashboard 26 tracks with research counts; SIA FMM 2 'Interoperated'; D1–D10 present; /llms.txt and CapabilityStatement link live.
3. Done: pushed (data/connectathon not in git).
4. Next, when the user is ready: an independent adversarial security audit of the layer below "pick any account" (identity is an intentionally open, pluggable top layer; everything below must be real), with fixes.
| 3a. Data modules and import (forms, typed views, readiness, roster / FMM 2, examples, scripts/import-connectathon.ts) | done on main |
| 3b. Screens, proxy rules, conformance (branch ws-connectathon-ui) | done, not merged or deployed. Event overview (key-date timeline, generated tracks dashboard with research counts and filters), track Overview / Participants / Results / Report-out / Decisions, decision issue type, proxy rules per connectathon form role (shared pages amendable by any account; participation and results author-only; no anonymous writes; connectathon Questionnaires refused through the proxy), conformance (space-kind, member-role, connectathon-form, resolution CodeSystems; part-of-event, member-role, organization-name, fmm2-evidence, connectathon-form, import-source extensions), test-proxy checks. Import keeps pages and issues edited in the app (`--overwrite-edits` to replace) |

Open: the report-out's FMM 2 panel for a new report reflects the prefill, not unsaved typing; FMG acceptance of standalone-event evidence (decision D10) is unresolved; calendar, Confluence write-back and registration stay out of scope.

Simplified (branch ws-cath-simplify): the event page is title, dates, next key date and a plain track list; the track page is one readable page (summary, leads, links, description, roles, scenarios, sign-up); Participants is a plain list; the sidebar inside an event lists only its tracks. Deleted: tracks dashboard, readiness checks, results matrix, report-out and FMM 2 check, the Decisions page (decision issues stay), the Result and Report-out forms and example results. Production cleanup done Dec 11 (see the realtime round).

Follow-ups: agent menu on the space Forms list; live updates / presence designs (proxy events over SSE, topic-based Subscriptions with a custom SSE channel, presence as Device sessions + Task edit leases) are explored, not decided.

# Realtime round (Dec 2026)

Current behavior is documented in [Live synchronization](docs/realtime-design.md). The phase notes below describe earlier builds.

| Stream | Scope | Depends on | Status |
|---|---|---|---|
| E1 | event bus, topics, stored Subscriptions (tabs + agents), SSE channel, rest-hook, $status/$events, sweeper, backstop reader, browser client replacing polling, agent prompts/llms.txt that subscribe | - | built on branch ws-events (main merged in; not merged to main, not deployed). Topics as R4 Basics (backport 1.2.0-ballot shape), stored Subscriptions written only through the proxy (owner, scope, caps, anonymous limits), $stream SSE with Last-Event-ID resume and gap, rest-hook with handshake/retry/suspend, $status/$events/$binding-token, sweeper, backstop reader, computed-event hook (none registered: readiness/FMM were removed from the app), browser client replacing board and comment polling. Open: rest-hook endpoints checked by name, not resolved address; pages other than boards, issue pages and comment threads (forms, track pages) still load once; readiness-changed and connectathon-result-recorded dropped with the simplified Connectathon pages. Production: deploy; keep HAPI's own subscription delivery off (no hapi.fhir.subscription.* settings); `bun scripts/conformance.ts http://localhost:8080/fhir` (topic Basics, sse channel code, Subscription extensions); check that the front proxy passes `/fhir/$stream` unbuffered and sets X-Forwarded-For (else every anonymous visitor shares one 6-Subscription cap and falls back to polling) |
| E2 | PATCH via proxy (JSON Patch with test, FHIRPath Patch), field intents in the app, per-field blame, version diff and restore | - | done on branch ws-patch (not merged, not deployed). Proxy PATCH (single and transaction entries; rules/scope/stamping on the computed result; Provenance records the patch; race retry; failed test → 409 with path), restore via X-Stoke-Restore-From, issue edits as field intents (JSON Patch with test per field; labels/links as FHIRPath set ops; bulk/complete-sprint/unlink as PATCH entries), conflict toast with "Apply mine anyway", per-field blame, Compare any two versions, Restore, changed-since-you-looked, agent prompts + llms.txt. Production: deploy, then `conformance.ts` (provenance-patch, restored-from extensions). Open: an empty field set concurrently by two people is last-writer-wins (JSON Patch can't test absence); Restore is offered on issues only |
| E3 | presence: $process-message, replay buffer, avatars per page/section, advisory editing | E1 | done on branch ws-presence (not merged, not deployed). `$process-message` (presence only; stamped who/via/space; token scope must cover the subject; shape, size and rate limits; never stored), replay buffer for late joiners and filter changes, a presence Subscription per tab, avatars in object and space headers, "is editing" marker and Save-anyway warning on issue descriptions, editing with section on amended form responses, CodeSystem presence, llms-full section presence, optional "announce presence" prompt rule. Caps now 40 Subscriptions per account and 9 per anonymous address (three per tab). Verified: test-proxy presence checks, bun tests, multi-browser Playwright (see the branch's report). Production: deploy, then `bun scripts/conformance.ts http://localhost:8080/fhir` (CodeSystem/ValueSet presence); nothing else. Open: presence is invisible while a tab's stream is down (no polling fallback); the save warning covers issue descriptions only (form fills show a passive marker) |
| W | wiki pages: Composition page model (subject = space Group, Markdown sections, coded `roles`/`scenarios` sections, page tree), Markdown source editor with draft (preliminary Composition, draft-of) + Publish, page templates; Connectathon track and event pages migrated from form responses to pages; sign-up choices read from coded sections | - | next |
| E3 | presence: $process-message, replay buffer, avatars per page/section, advisory editing | E1 | after E1 |
| W | wiki pages: Composition page model (subject = space Group, Markdown sections, coded `roles`/`scenarios` sections, page tree), Markdown source editor with draft (preliminary Composition, draft-of) + Publish, page templates; Connectathon track and event pages migrated from form responses to pages; sign-up choices read from coded sections | - | built on branch ws-wiki (not merged, not deployed). `src/wiki/` (model + Markdown ↔ sections, draft.ts = the draft/publish API for E4, CodeMirror 6 editor with preview, `/pages/<id>`, `/pages/<id>/edit`, `/s/<KEY>/pages`, sidebar page tree, kind `page`), proxy rules for Composition and `POST Composition/<id>/$publish` (Provenance lists contributors; a track page's publish rewrites its participation form), space-scope tokens cover pages, live topics include Composition, /llms-full.txt section pages, page agent prompt. Templates are pages (type wiki-template) in a space; the import creates each event's Track page template and the track pages as filled copies (from-template). Deleted: Event page / Track page forms and their response mapping, shared-page proxy rules, scripts/cleanup-connectathon.ts. Production: backup; deploy; `bun scripts/conformance.ts http://localhost:8080/fhir`; `bun scripts/migrate-pages.ts <hapi> --yes --dry-run`, then without `--dry-run`; re-run the import over the tunnel (expect 0 changes; pages published in the app are kept); check /s/CATXLIV, a track page, sign-up choices |
| E4 | co-editing on wiki pages first (shared draft Composition + Publish), then issue descriptions | E3, W | wiki pages built on branch ws-coedit (not merged, not deployed). One Yjs doc per page draft (whole Markdown text + title), CodeMirror bound with y-codemirror.next (named remote cursors), doc messages (`CodeSystem/doc`: join, update, awareness, checkpoint) through `$process-message` with draft-PUT permission checks, stamped names, a separate typing rate limit and an in-memory session per doc; one leader saves (pause 1.5 s, every 10 s while typing, on leave) with If-Match + `X-Stoke-Doc-Lineage`; outside writes merged 3-way; restart-safe (CRDT re-sync), local copy offered back; co-editors in author[] and Provenance; conflict banner and `useDraft` deleted; publish is a snapshot (Dec 12, after Josh's production test: `$publish` keeps the draft, nobody leaves edit mode, other editors only see the status line change to "Published"; Provenance credits who wrote since the last publish); presence `cursor` parameter dropped. Verified: bun tests (merge/leader/checkpoint), test-proxy "Co-editing", three-browser Playwright (docs/realtime-design.md section 5). Production: deploy; `bun scripts/conformance.ts http://localhost:8080/fhir` (CodeSystem/ValueSet doc, co-edit-lineage extension); check the front proxy passes `X-Stoke-Doc-Lineage` and request bodies up to 512 kB on `/fhir/$process-message`. Next: issue descriptions (`Task/<id>#description`, checkpoints as PATCH with a test of the base) |
| Audit | independent adversarial security audit (covers this round) | E4 | after E4 |

Connectathon simplified Dec 11: event page = next date + plain track list; track page = summary, links, roles, scenarios, sign-up; results / report-out / FMM 2 / readiness deleted (code and data). Production cleanup removed 27 result forms, the report-out form, 7 example results and 35 Provenance (backup ~/backups/hapi-20261211-1832.sql.gz).

Decided Dec 11: Connectathon track/event pages become wiki pages (Composition); E4 co-editing targets wiki pages first; kickoff becomes an Appointment in the Calendar round.

# Chrome cleanup (Dec 2026, branch ws-chrome)

Decided Dec 11 (user: header controls are a mess, the agent pivot is unfindable, FHIR traffic / console / Issue|FHIR overlap; less is more).

| Item | Status |
|---|---|
| One header row on every object page (`src/views/kit/PageHeader.tsx`): presence, Edit (wiki, event and track pages; a form's Build tab), Agent ▾, ⋯ (View as FHIR, Copy link, History, Delete). Deleted: robot glyph button, Issue/FHIR toggle and FhirView, console/copy-link/trash icons, "Edit track page"/"Edit event page" links, the space tabs' FHIR pill, the forms list FHIR button | done |
| Agent ▾ one-click onboarding prompt (token of the narrowest scope, 1 year, "Agent (<title>)"); Customize…, Copy token only, Copy curl, Open llms.txt. Prompts gained About Stoke / This page + current state / Access with the token / safety rules / Get told about changes; event and track prompts include their page's draft and publish requests | done |
| `/fhir` page: Query (old console + Validate and field table for known kinds) and Traffic (this tab's requests). Deleted: bottom inspector drawer and its `i` key, `f` key. `/fhir-console` redirects. Server serves the app at `/fhir` for browser page loads only | done |
| Top bar: logo, Inbox, Search, Create, account menu (FHIR, How it works, Agent tokens, Keyboard shortcuts, Live updates). Stream notice only while disconnected. Deleted: live, inspector and keyboard icon buttons; sidebar FHIR console and How it works links | done |
| Connectathon import: page text carries values only (no basis or source-page tags); Links rows labelled by what each link is (`src/connectathon/linkLabels.ts`); Confluence text becomes Markdown with lists recovered (`src/connectathon/text.ts`). Test server re-imported | done |

Production: deploy; then re-run the import over the tunnel (`ssh -N -L 18080:localhost:8080 stoke.exe.xyz &`, `bun scripts/import-connectathon.ts http://localhost:18080/fhir --dry-run`, then without `--dry-run`; expect about 30 Compositions and 6 Groups updated, 0 Questionnaires; pages published in the app are kept and listed). No conformance or migration step.

Open: the SIA decision and proposal Tasks (issue descriptions written by the import) still carry "Basis:/Evidence:" and source page ids; `KeyDate.basis` can go once `scripts/migrate-pages.ts` stops reading it.

# Stoke move (Dec 2026)

JiraFHIR is now Stoke ("A workspace that lives in FHIR."), moving from https://jirafhir.exe.xyz to https://stoke.exe.xyz (old VM deleted after the move, no redirect).

| Item | Status |
|---|---|
| Name, logo (`src/logo.svg`: flame in the FHIR hexagon), copy; `X-Stoke-Acting-As` / `X-Stoke-Restore-From`, cookies `stoke_session` / `stoke_state`, localStorage `stoke.*`, `deploy/stoke.service` (`~/.stoke.env`) | done |
| Query language is "query": `src/query.ts`, `?q=`, saved filters in the `query` extension, llms section `query` | done |
| Agent tokens keep `jft_<id>.<secret>`, so issued tokens stay valid | decided |
| Namespace `https://stoke.exe.xyz/fhir`; `scripts/rename-namespace.ts` rewrites every stored version in Postgres, restarts HAPI, `$reindex`es (about 6 min on production data) | rehearsed on a production dump: queries and saved filters return the same counts, proxy test passes, browser checks pass |
| Production: restore the dump on the new VM, deploy, migrate, `conformance.ts`, verify; then delete the old VM | open |

# Connectathon only (Dec 2026)

Decided Dec 11 (Josh): the site is for Connectathon only. The SIG, IGP and SUSHI spaces go (archived first), SMART Imaging Access becomes a Connectathon 44 track, and code and data that only served the removed spaces are deleted. The earlier rounds above mention SIG, IGP and SUSHI as they were then.

| Item | Status |
|---|---|
| `scripts/narrow-to-connectathon.ts`: archive (current + `_history`, NDJSON per type, manifest), then delete the three spaces with their issues, comments, sprints, filters, forms, responses, Provenance and the imported authors only they used; fold SIAJAN into cat44 (SIA's part-of-event, its page from the cat44 template, "Runs as a virtual session on Jan 21, 2027…" in its summary and description; the event's track count); two saved filters on the SIA issues | rehearsed on the post-move production dump: 820 deleted, 5 changed or created, re-run finds nothing; the import then writes nothing |
| Import: SIA is a cat44 track (no SIAJAN event, page, or template); the demo accounts are created when missing (u-joshbot as jmandel-bot) | done |
| Deleted: `import.ts`, `enrich.ts`, `fetch-sources.sh`, `seed-forms.ts`, `migrate-spaces.ts`, `migrate-links.ts`, `migrate-resolution.ts`, `backfill-mentions.ts`, `data/sig-*.json`; SearchParameters now published by `conformance.ts` | done |
| Examples, fixtures and docs use Connectathon data (query examples, /llms.txt, FHIR page examples, form samples, test-proxy, README) | done |
| Production: deploy; `bun scripts/narrow-to-connectathon.ts http://localhost:8080/fhir --dry-run`, then with `--archive ~/backups/narrow-<date>`; optional `conformance.ts`; re-run the import over the tunnel (expect 1 QuestionnaireResponse updated: the jmandel-bot example sign-up) | open |

# UX pass (Dec 2026)

Josh: "make sure the whole UX looks good" (wide-window dead space, account chooser far top right).

| Item | Status |
|---|---|
| Width system (`src/styles.css` `--frame` 1320, `--w-prose` 680, `--w-list` 920): top bar, sidebar and content share one frame centred on wide screens; `.page.w-prose` (event, track Overview and Participants), `.page.w-list` (Home, Inbox, forms, pages, tokens, How it works); boards, tables, issue/form/response pages and the FHIR page use the whole frame. Header rows, tabs and actions sit inside the page, so they end where the content ends. Footer trimmed, at the bottom of short pages | done |
| Less is more: Home spaces as rows (no tile, counts, tagline); forms list only (gallery deleted); form requests sections only when non-empty; no FHIR bookkeeping text in dialogs; response and form Details without repeats | done |
| Participants: "Testing as" select counting people, "3 people"; track overview: open decisions on the sign-up line; summary that repeats the title hidden | done |
| Theme: every colour is a token in `src/styles.css` (`:root` light, `html[data-theme="dark"]`); brand = flame red-orange for primary actions, logo and active nav; links and selection blue; errors and destructive actions tinted with a ⚠ mark (never a solid red like the brand); Done lozenges dark in light mode and light in dark mode (separated by lightness). Theme choice System / Light / Dark in the account menu (signed out too), `stoke.theme`, applied by an inline script in index.html before first paint. Logo: flame alone (options at ~/hobby/.agent-scratch/ux/logo-options.png) | done; text contrast AA in both themes (`.scratch-ux`-style check in the UX report) |
| Spaces as a hierarchy: sidebar Home / Inbox / Search, then each event with its tracks indented; one space header (`SpaceHead` in `src/views/common.tsx`) with tabs Overview · Participants (tracks) · Issues · Forms · Pages; Issues tab = dense list (`src/views/SpaceIssues.tsx`) with Board / Backlog / Reports as views; crumbs event › track › section | done |
| One Create menu (`src/views/CreateMenu.tsx`): top bar and `c` open New issue / New page / New form, each with a space picker starting in the current space; "Fill out" on forms; FHIR and How it works in the footer only; no "Workspace" label | done |
| Checked at 2560, 1920, 1440, 1280, 412 and 320 px with 130 % text, light and dark | done |
