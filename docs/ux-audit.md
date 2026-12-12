# Collections in Stoke: audit and proposal (Dec 2026)

Status: built Dec 12, 2026, after Josh approved the direction, with his adjustment: one core list, embedded only where it helps, each place keeping its own surroundings (a space's introduction, a tracker's description, an Inbox of your work). Deployed to stoke-port only. What was built is under "Built" at the end; the proposal below is kept as it was written.

Screenshots: `~/hobby/.agent-scratch/nav/audit/` (every view below at 1440 and 412 px, stoke-port data) and `nav/before/` (1440, 412 and large-text 320 px, light and dark). Mockups with real FHIR-I data: http://woodear.angler-snares.ts.net:8796/ (the four `stoke-*` entries), with screenshots in `nav/shot-*.png`.

## What Josh asked

1. `/s/FHIRI/pages` (1,445 ported pages) is slow and cannot be filtered.
2. Boards and backlogs are not needed; one issue list is. Every way of reaching a list should give you search, scoped to the context explicitly and automatically.
3. There are too many subtly different contexts showing the same kind of thing.

## How it was measured

- Data: stoke-port.exe.xyz (FHIR tracker 50,686 issues; FHIRI space 1,445 pages, 940 open and 8,510 done FHIR issues; JIRA fallback space 5,159 open). Reached through an SSH tunnel to its port 8000, so every request also pays the tunnel's round trip.
- Browser timings: one fresh browser context per URL (empty store and HTTP cache), at 1440 px. "Shown" is when no spinner or "Loading" text is left; "settled" is when no FHIR request (live stream excluded) has been in flight for 400 ms.
  - Cold: right after restarting the app, so the proxy's read cache is empty. A query already run by an earlier URL in the same pass (the shell's own loads, a space's pages) is warm by then. Where that hides a cost, the table says so.
  - Warm: a second pass straight after.
- Query timings: `curl` with the proxy's `Server-Timing` header (cache hit or miss, HAPI time).
- Raw numbers: `nav/audit/timings-cold.json`, `timings-warm.json`; the outline probe in `.scratch-nav/outline-probe.log`.

**The floor.** Every page shows after about 650 to 800 ms even warm. That time goes on the app bundle plus the shell's start-up loads (people, spaces, trackers, sprints), and the tunnel adds to it. No view below can show sooner than this floor until the start-up loads change.

## Inventory

Times are shown/settled in ms, cold then warm. "Store" means the issues the app loaded for a space: the 1,000 most recently changed open issues and the 200 most recently changed done ones (`loadSpace`), with no `_elements` paging.

### Issues

| View | Route, component | What it loads | Filters, sort, paging, search | Scope is… | Cold | Warm |
|---|---|---|---|---|---|---|
| Space Issues tab | `/s/KEY/issues`, SpaceIssues | the store | none; rank order; 300 rows, then "show all loaded"; done ones behind a toggle; no search, links out to Search | the URL's space, invisible | SIA 941; FHIRI 2,289; JIRA 2,859 | 798 to 951 |
| Tracker page | `/t/KEY`, TrackerPage | 25 newest, whole Tasks | none; newest first; 25 rows; "Search" link | the URL's tracker | 1,399 | 671 |
| Board | `/s/KEY/issues/board?tracker=`, Board | the store | text (summary or key, in the browser), assignee toggles, mine, last 7 days, type, group by; rank; 100 cards a column, then "N more in Search" | space + `?tracker` + the active sprint, partly invisible | SIA 837; JIRA·FHIR 966 | 757 to 841 |
| Backlog | `/s/KEY/issues/backlog`, Backlog | the store | text (in the browser), epic panel; rank; sprints and backlog sections; bulk edit | space, but only the trackers it *uses* (Board also shows the trackers it only *holds*) | SIA 840; FHIRI 1,283 | 699 to 1,142 |
| Reports | `/s/KEY/reports`, Reports | the store, plus `Task/_history` for the burndown (site-wide, not the space's) | none | space; counts silently cover at most 1,200 issues | 836 to 926 | 771 |
| Search | `/issues?q=`, SearchView | the query language, 50 a page from the server | the full query language, or Basic pickers that write it; header sort; columns; CSV and Bundle export; bulk edit; saved filters; example searches | written in the query | default 1,094; FHIR+FHIRI 1,604; `text ~` 844/1,701 | 794 to 916 |
| ⌘K palette | Palette, useSiteSearch | `_text` over Task, Composition and Questionnaire, `_content` over Communication, `name:contains` over people, 5 to 8 of each, whole resources | key jump; also matches loaded issues in the browser | none (the whole site) | 940 after typing | 969 |
| Home / Inbox | `/`, `/inbox`, YourWork | five hard-coded searches (assigned to me, forms to fill, recently updated, action items, mentions) | tabs only; 20 rows; no search | "me", invisible | Home 2,397 (start-up); Inbox 935 | 741 to 858 |
| `issues` page block | ` ```issues ` in a page, EmbedList | the query language, first 200 rows | header sort and a substring filter in the browser, CSV | written in the block, plus "in this space" | minutes page: 1,008 shown, then 11,343 settled (see Pages) | 852 / 1,407 |
| count() columns | in `pages` blocks (the event's track list) | one search per column, 8 row values each | none | written in the block | event 1,106 | 1,005 |
| Issue children, links | issue page | children from the store; links by `link-target` | none | the issue | | |
| Form requests | form page side list, SpaceForms | the store, filtered in the browser | none | form or space | | |
| Track open decisions | track overview | the store, counted in the browser | link to Search | space | | |

### Pages

| View | Route, component | What it loads | Filters, sort, search | Cold | Warm |
|---|---|---|---|---|---|
| A space's Pages | `/s/KEY/pages`, SpacePages | **every page of the space, whole** (`Composition?subject=…&_count=500`, all pages followed) | none; a nested list, every level open | see the next row: in this pass the minutes page had already warmed it, so 1,703. Measured on its own, one page of 500 is 10.8 MB and 4.4 s, so FHIRI is about 31 MB and 13 s | 1,524, with 3.2 MB transferred |
| A page | `/pages/ID`, PageView | the page, plus **the whole space again** (useSpacePages) only to find its children and ancestors | | FHIR-I minutes page: shown at 1,008 ms but **settled at 11,343 ms** (the slowest call took 4.3 s, and 2.8 MB was transferred) | 1,407 |
| "Pages under this one" | PageView | the same whole-space load | none | | |
| `pages` blocks | resolve.ts | lean (`_elements`), 200 rows | header sort, substring filter, CSV | FHIR-I home 1,943 | 1,027 |
| Search hits | ⌘K, Search "other matches" | `_text`, whole Compositions, 6 | | | |
| Templates | inside SpacePages | the same whole-space load | | | |

### Forms, responses, people

| View | Route, component | What it loads | Notes |
|---|---|---|---|
| A space's Forms | `/s/KEY/forms`, SpaceForms | **every form on the server, every version** (`Questionnaire?_count=200`, all pages), filtered by space in the browser; then one count request per form | the FHIR link in its header shows a `context=` search that is not the one it runs. 868 cold, 758 warm today; this grows with every form anywhere |
| Responses | `/forms/ID`, FormResponses | every response and version (`_count=200`, all pages) | Summary and Table tabs, drafts toggle, CSV; no sort, paging or search |
| Participants | `/s/KEY/participants` | all responses to the track's form | role filter, grouped by organisation; 837 cold, 698 warm |
| People | `people` blocks; members on the space overview; the account chooser | the people block: up to 2,000; the chooser: everyone at start-up | the chooser searches in the browser |

## Critique

**The same thing is shown in too many slightly different ways.**
- There are 13 different markups for an issue row: `issue-row` (twice on main, plus two more in the WIP), three `work-row` variants, three `child-row` variants, the board card, the backlog row, the Search table, the block table and HitRow.
- There are 11 different issue-filtering mechanisms:
  - the board's own filters;
  - the backlog's own filters;
  - none at all on the Issues tab;
  - the query language;
  - Basic mode;
  - block queries, plus a block's own in-browser filter;
  - count() rewrites;
  - the palette's mix of server and in-browser search;
  - six hard-coded searches;
  - in-browser store filters with no UI.
- The scope differs subtly between views:
  - the Board includes trackers a space only holds, but the Backlog does not;
  - the Issues tab shows epics, but the Board and Reports do not;
  - the Board hides everything outside the active sprint without saying so;
  - Reports present their statistics as if they were complete, but they cover at most 1,200 issues.
- Space rows are drawn three ways (Home, sidebar, palette), and people rows four ways.

**Search is missing exactly where people land.** The space Issues tab, the tracker page and Inbox have no search box. The board and backlog boxes match only summary and key, only over what is loaded. To search, you go to `/issues` and retype the scope as a query. Block lists filter only the 200 rows they fetched.

**Slow paths, all from loading whole collections to show a little.**
- Any wiki page in a big space (11.3 s on the FHIR-I minutes page) loads the whole space to work out its children and breadcrumbs.
- `/s/KEY/pages` loads every page's full content to draw titles.
- `/s/KEY/forms` loads every form on the server.
- Big spaces' Issues, Board and Backlog wait for 1,000 lean Tasks (FHIRI 2.3 s cold, JIRA 2.9 s).
- Reports count only what was loaded.
- The tracker page fetches whole Tasks for 25 rows.

**Even the lean page reads are heavy.** `_elements=title,extension` still returns 1.6 to 1.75 MB per 500 pages: any extension selection brings every extension. Across FHIR-I, the extensions are:
- page-property: 0.90 MB (a `port` grade on 1,437 pages and labels on 853);
- import-source: 0.78 MB;
- issue-link: 0.33 MB;
- page-mention: 0.22 MB;
- parent-page: 0.18 MB;
- action-item: 0.04 MB;
- page-order: 0.01 MB.

**Dead ends and clutter.**
- The `/s/KEY/pages` tree has no filter and opens every level, so FHIR-I is about 1,400 rows of minutes.
- Sprints and boards exist on stoke-port with no data: 0 sprints and 0 issues in a sprint. None of the 3 saved filters mention sprint or rank.
- In ported spaces, the "home page" is the root of everything (FHIR-I WorkGroup Home holds 1,438 of the 1,445 pages). Any tree that hides home pages hides the whole space. The WIP sidebar tree does exactly that, which is one more reason to replace it.
- Every ported page carries the same "last updated" date (2026-12-12), so "recently changed" is meaningless for ported content until the port keeps Confluence's dates.

## Page index: how 1,445 pages stay fast

Measured on FHIR-I:

| Option | What it costs | Measured |
|---|---|---|
| Today: whole Compositions | about 31 MB and 13 s per space, then Markdown parsing in the browser | 10.8 MB and 4.4 s per 500 |
| Lean scan (`_elements=title,type,extension`), whole space | 3 pages, about 5 MB | 2.1 + 1.2 + 0.7 s cold |
| **(a) Lazy by parent** (the `parent-page` SearchParameter already exists), titles only | one request per level you open | top level: 7 rows in 0.26 s. A 42-child folder: 80 to 180 ms, 24 KB with `_elements=title`, 155 KB if extensions come too |
| **(b) Proxy outline**: id, title, parent, order, updated, template and labels for every page of a space, kept in memory and served by something like `GET Group/<id>/$outline` | 1,445 rows are 172 KB of JSON, **19 KB gzipped**. Filtering them in the browser takes **0.38 ms** | built once from the lean scan (about 4 s cold, or done at start-up), then kept current from the proxy's own write path, which already sees and stamps every Composition write |
| **(c) Slim the Composition** | drop `port` from page-property (keep it in a port report), cut import-source down to its URL, move mentions and action items into small resources of their own | about 1.5 MB less per lean scan of FHIR-I; `_text` is unaffected (it indexes the narrative and sections) |

Recommendation: **(b)**, plus the cheap half of (c), which is dropping `port` and shrinking import-source.
- (b) makes the tree, the quick filter, title search-as-you-type and "pages under this one" instant, and it removes every whole-space load from the page view.
- (a) alone still needs a request per level and cannot filter titles it has not loaded.
- The rest of (c), moving mentions and action items out, is a bigger model change that (b) makes unnecessary for speed. Revisit it only if HAPI's own Composition writes get heavy.
- Expected times:
  - the outline from memory: under 20 ms in the proxy, so the Pages view shows at the app's floor;
  - a cold rebuild after a restart: about 4 s for FHIR-I, once, in the background;
  - while a rebuild runs, the tree falls back to (a), which is already in place.

## Proposal: one model per kind of thing

### Issues: one list, everywhere

One component, **IssueList**: the Search view, generalised.
- **The query bar always shows the scope**, as chips at the front: `tracker = FHIR` `space = FHIRI` `done = false`. Each chip can be removed or edited like any term. You type your own terms after them: words, `status = Triaged`, `assignee = me`, `specification = FHIR-core`.
  - The chips are the query language; there is no second filter system.
  - The URL is `?q=` plus the scope, so a link reproduces the list.
- Below the bar:
  - **status counts** for the scope (one `_summary=count` per state; they load after the rows);
  - the **table**, 50 rows a page from the server, with header sort, a column chooser, CSV, bulk edit and Save search.
- **Every list uses it.** Only the pre-filled scope differs:

| Where you come from | Pre-filled scope |
|---|---|
| a tracker in the Issues sidebar | `tracker = FHIR AND done = false` |
| "Open in Issues →" on a space's home | `tracker = FHIR AND space = FHIRI AND done = false` |
| Inbox, "Assigned to me" | `assignee = me AND done = false` |
| a saved search | its query |
| an `issues` block in a page | the block's query (the block shows the same table, not editable, with "Open as a list →") |
| ⌘K "Search issues for …" | `text ~ "…"` plus the scope of the page you are on |

**What goes:**
- Board.tsx (347 lines), Backlog.tsx (305), Reports.tsx (193), SpaceIssues and TrackerPage (main), and the WIP TrackerList and SpaceIssuesSummary rows.
- Sprints, completely:
  - the `sprint` Basic kind and the sprint extension on Task;
  - sprint pickers in Create, the issue page and bulk edit;
  - `sprint` in the query language and its SearchParameter;
  - CompleteSprint, the burndown, and sprint wording in llms.txt and the agent prompts.
- Ranking UI: drag and drop, "top of column", and Shift+arrow moves.
- The board's quick-create.

**What replaces any real need:**
- Ordering is `ORDER BY` (priority, updated, created, key, or any field).
- "What is in progress" is a status count chip.
- Epics and sub-tasks stay as parent links, shown on the issue page.
- Reports become the status, type and assignee counts on the list itself. Do we need a chart? See decision 3.

**Migration:**
- stoke-port has 0 sprints, 0 issues in a sprint, and no saved filter that mentions sprint or rank. Production must be checked before the same holds there.
- A one-off script removes sprint Basics and the Task sprint and rank extensions: `--dry-run` first, archiving first.
- Old URLs redirect into the list with the matching scope:
  - `/s/KEY/issues…` and `/s/KEY/reports`;
  - `/p/KEY/…`;
  - `/t/KEY` (unchanged path, new content).
- A query that names `sprint` gets a plain error ("sprints were removed").

**Expected load:**
- 50 rows of FHIR in FHIRI: 333 ms cold (measured, in Search), about 100 ms when cached.
- No list ever loads 1,000 issues into memory again, so the 2.3 to 2.9 s waits on big spaces go away.
- Status counts: 0.1 to 1.1 s cold each (9 in parallel took 1.1 s on stoke-port's 2 vCPU), cached after that. They draw after the rows and never hold up the page.

**Size:** about 1,000 lines deleted. IssueList is Search.tsx reshaped (scope chips, counts, pre-fill), so it is medium. The store's issue cache shrinks to what the open issue page and the live list need.

### Pages: the outline, in the main area

**Data:** the proxy outline from option (b) above.

**Layouts compared:**
- **(a) Main-area tree** (mockup `stoke-pages-finder`):
  - dense rows, open and close a branch, "Level 1 / 2 / All";
  - a quick filter that keeps matches with their ancestors and highlights the match;
  - a count of pages under each branch;
  - sort in tree order or by recently updated, which flattens the tree to a list with each page's path;
  - keyboard: ↑↓ to move, → to open, ← to close, ↵ to go.

  It is easy to scan and filter, and on a phone it is the only layout with room to read titles.
- **(b) Sidebar tree:**
  - it is always visible while reading;
  - it is cramped: long minutes titles are cut off at 230 px, and it has no room for a filter, counts or dates;
  - on a phone it lives in the drawer.
- **(c) Both:** the main-area tree as the way to browse, plus, while reading a page, a slim trail in the sidebar: the page's ancestors and its siblings, from the same outline.

**Recommendation: (c).**
- The main-area tree is the space's Pages view.
- The sidebar shows only the trail of the page you are reading, never the whole tree.
- `/s/KEY/pages` stops loading content.
- "Pages under this one" and the breadcrumbs read the outline.

**Two ideas beyond a tree, grounded in how FHIR-I uses its space.** In FHIR-I, 814 of the 1,445 pages are meeting notes, 48 are agendas, 27 are publication requests, 5 are scope statements and 1 is decisions; all of these come from labels the port already keeps.
1. **Pages by kind** (mockup `stoke-pages-by-kind`):
   - minutes as one line per meeting series, with a month-by-month grid for each year: FHIR Infrastructure 279, SDC 273, Workflow 209, FAST Exchange 25, …;
   - next to them: publication requests and scope statements, decisions and the work group's own pages, and recently changed pages.

   This answers "the minutes of the last Workflow call" or "which publication requests are open" without knowing where Confluence filed them. It is built from the outline (it needs the labels and the Confluence dates in it), with no new data.
2. **One Find box for the current scope** (mockup `stoke-find`):
   - one input with a removable scope chip ("in FHIR Infrastructure");
   - page titles match instantly from the outline, each with its breadcrumb;
   - page text and issues come from `_text` as they arrive;
   - "All matching issues →" opens the IssueList with the same scope.

   ⌘K becomes this box, opened with the scope of the page you are on. Removing the chip searches the whole site.

Both ideas are views over the same outline and the same IssueList, not new systems.

**Expected load:**
- Pages view, Find titles and a page's trail: at the app's floor (the outline is 19 KB, filtered in under 1 ms).
- Find's `_text` hits: 0.2 to 0.9 s cold (measured: `Task?_text=subscription` 861 ms cold); they draw as they come.
- A page view no longer waits 11 s on its space.

**What goes:**
- `useSpacePages`'s whole-space load and SpacePages' nested list.
- The WIP sidebar PageTree (it hides the home page, which holds everything).
- The separate `loadTitles` request in PageBody, which reads the outline instead.

**Migration:** none for the outline. The port needs a re-run to keep Confluence's dates and to drop the `port` property, if decided.

### Forms and responses

- A space's Forms: `Questionnaire?context=Group/<id>`, latest versions, lean. It stops loading every form on the server and makes the header's FHIR link true.
- Responses get the same list pattern as issues: a scope chip (`form = …`), a text filter, server paging (50), header sort and CSV. The Summary tab stays.
- Participants stays as it is (grouped by organisation, filtered by role); it is a roster, not a list to search.
- Size: small.

### People

- The account chooser and `people` blocks already search. Leave them.
- Members on a space's overview become a count with a link to a `people` list scoped `space = KEY`.
- Size: small.

### The Pages · Issues switch

**Keep it, but each mode becomes one thing:**
- **Pages:**
  - the sidebar lists spaces;
  - under the current space: Overview, Pages, Forms, Participants (tracks), and the reading trail;
  - the space's home summarises its open issues by tracker, with "Open in Issues →".
- **Issues:**
  - the sidebar lists the trackers, then saved searches;
  - the main area is always the IssueList with its scope chips;
  - there are no Board, Backlog or Reports links, so the list *is* Issues mode;
  - the workflow is a link on the list's header.

Mode follows the URL as already built: issues, `/t/`, `/issues` and workflows are Issues; spaces, pages and forms are Pages.

**What survives from the WIP commit:**
- the switch itself;
- mode-follows-URL with the remembered last place in each mode;
- Create defaulting to the mode and context;
- the issue page's tracker-first breadcrumbs and its "in FHIRI · Move" line;
- the space-home issue summary;
- the live updates over several spaces.

**What is dropped from it:** the tracker-scoped board, backlog and reports, the progressive 100-then-1,000 loading (paging replaces it) and the sidebar page tree.

## Changes, in order

| # | Change | Size | Deleted | Migration | Expected |
|---|---|---|---|---|---|
| 1 | Proxy outline (`$outline`) and the main-area Pages tree with quick filter; the page view uses the outline for children and breadcrumbs | M | whole-space page loads, SpacePages list, `loadTitles` | none | Pages view and page view at the floor (about 0.7 s through the tunnel); 11.3 s becomes under 1 s |
| 2 | IssueList with scope chips, status counts and server paging; Issues mode is the list | M | SpaceIssues, TrackerPage, the WIP TrackerList | URL redirects | 50 rows in 0.33 s cold |
| 3 | Remove boards, backlogs, sprints, ranking UI and Reports | M (mostly deletion, about 1,000 lines) | Board, Backlog, Reports, sprint code and data, `sprint` in queries | archive, then delete sprint Basics and the Task sprint and rank extensions (0 on stoke-port; check production) | no 1,000-issue loads |
| 4 | Find (⌘K) with the scope chip | S to M | the palette's in-browser issue match and its per-space Board and Backlog items | none | titles under 1 ms, text 0.2 to 0.9 s |
| 5 | Pages by kind (minutes timeline, publication requests, recent) | S, after 1 | none | the port keeps Confluence dates | at the floor |
| 6 | Forms list by `context=`, responses as a paged list | S | the all-forms scan | none | about 0.2 s |
| 7 | One row component per kind (issue, page, form, person), used by every list and block | S to M | 13 issue-row markups become 1 | none | |
| 8 | Slim the Composition: drop the `port` property, shrink import-source | S | | re-port or a one-off patch | lean scans about 30% smaller |

## Decisions for Josh

1. **Remove boards, backlogs and sprints entirely, including the sprint data and the `sprint` query term?**
   - Recommend yes. The alternative is to hide them but keep the data; that leaves dead code and a query term that does nothing.
   - stoke-port has no sprint data. Production needs a check first.
2. **Remove ranking (drag to order) too?**
   - Recommend yes. Order by priority or any field instead.
   - The rank extension on existing issues is deleted by the same migration, rather than left as unused data.
3. **Reports: drop them, or keep one small "counts" panel on the list (status, type, assignee)?**
   - Recommend the counts on the list and no separate Reports page.
   - The burndown goes with sprints.
   - Created-vs-resolved over 12 weeks could return later as an option on the list, if anyone misses it.
4. **The page outline: build the proxy outline endpoint (b), or rely on lazy per-level searches (a)?**
   - Recommend (b). It is the only option that makes filtering 1,445 titles instant. It is about 19 KB per space and kept current from writes the proxy already sees.
5. **The Pages layout: main-area tree plus a reading trail in the sidebar (c), main-area only (a), or sidebar only (b)?**
   - Recommend (c).
6. **"Pages by kind" as the default view of a space's Pages, or as a second tab next to the tree?**
   - Recommend the tree as the default, with "By kind" as a second view of the same outline. Only ported work-group spaces have the labels that make kinds meaningful.
7. **Should ⌘K become the scoped Find box (pages and issues in the current space, with a chip to widen it)?**
   - Recommend yes. It replaces the palette's mix of searches.
8. **Slim the ported Compositions (drop the `port` grade property, keep only the source URL)?**
   - Recommend yes. The grade belongs in the port report, not on 1,437 pages.
9. **Keep the Pages · Issues switch as described (Issues mode = the scoped list plus the trackers and saved searches)?**
   - Recommend yes.

## Built (Dec 12, 2026)

Every row of "Changes, in order" is built, with Josh's adjustments, and deployed to stoke-port (not production).

| # | Change | Where | Status |
|---|---|---|---|
| 1 | Page outline and the Pages view | `Group/<id>/$outline` (src/wiki/outlineServer.ts, kept from the proxy's writes, quietly refreshed for writes around it); `/s/<KEY>/pages` is a filterable tree with By kind (src/wiki/PagesView.tsx); a page's trail in the sidebar; the page view, New page, [[link]] titles and Find read the outline | done |
| 2 | One issue list | src/views/IssueList.tsx on the tracker page, Search, Inbox and Home sections, person pages, sub-tasks and `issues` blocks | done |
| 3 | Boards, backlogs, sprints, ranking, Reports removed | code deleted; the proxy refuses new sprints; `scripts/migrate-lists.ts` (stoke-port: 0 sprints; rank left inert on 51,574 issues; production read-only check: 0 sprints, 16 issues with rank, no saved filter uses either) | done |
| 4 | Find | src/views/Find.tsx, a removable "in <space>" chip | done |
| 5 | Pages by kind | the "By kind" view (minutes by series and month from titles and labels) | done; Confluence's last-edited date is the page's `date`, so "last edited" sorts work for ported pages |
| 6 | Forms by space | Questionnaire `space` SearchParameter; responses filterable and paged (50) | done |
| 7 | One row per kind | the issue list's table everywhere for issues; the outline row for pages | done for issues and pages; people and form rows unchanged |
| 8 | Slimmer ported pages | no `Port` property; import-source keeps url, page id, last edit and import date (the port script and `migrate-lists.ts`); 1,804 pages on stoke-port | done |
| + | Start-up | spaces and trackers gate the page; names from `Practitioner/$directory` (proxy memory) beside it | done |
| + | OR queries | `Task/$or` (src/orSearch.ts): lean branch heads merged and paged in the proxy, pages read by id in chunks of 100; fixes HAPI-3069 | done |
| + | `involves` | Task (assignee, reporter, stamped `issue-involved`: writers, commenters, mentioned) and Composition; `updated` is Task.lastModified so stamping never reorders; backfilled on stoke-port (42,252 issues) | done |
| + | Person pages | `/people/<id>`; mentions and names link there | done |

Follow-up (Josh): a space opens on its pages: its home page if it has one, else the tree; the embedded list on a space's home is gone, replaced by a quiet "Issues in this space" link to the list scoped to `space = KEY`; issues on a home page are an `issues` block, never inserted automatically.

Measured on stoke-port through an SSH tunnel (scripts in `~/hobby/.agent-scratch/nav/`), in ms. Cold: first visit right after an app restart, empty browser cache (the 650 KB app bundle comes over the tunnel). Warm: the same page again, median of 3.

| Page | Cold | Warm | Target |
|---|---|---|---|
| FHIRI space home with its issue list | 1,411 | 382 | < 500 warm |
| FHIRI Pages tree (1,439 pages) | 918 | 296 | < 300 |
| A FHIR-I minutes page | 1,070 | 316 | < 500 (was 11,343 settled) |
| FHIR tracker list (51k issues) | 1,061 | 328 | < 500 |
| Lloyd's `assignee OR reporter` (3,320 issues) | 2,070 | 305 | < 500 warm (was HAPI-3069) |
| A person page | 961 | 293 | |
| Find as you type (page titles, 4 letters) | | 19 to 37 | < 150 |

Requests alone: `Task?involves=Practitioner/gh-lmckenzi` (7,311 issues) 465 ms cold, 72 ms warm; `Task/$or` for Lloyd 1,859 ms cold, 80 ms warm; `Group/cf-fhiri/$outline` from memory, 19 KB gzipped.
