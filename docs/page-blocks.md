# Page building blocks

Status: built Dec 2026 (Phases 1 and 2 of [macros-proposal.md](macros-proposal.md), adjusted after Josh's review: general primitives, page properties instead of "facts", lightweight action items). Users read the same rules at `/help/pages`; agents at `/llms-full.txt?section=pages-syntax`. Both are generated from `src/blocks/syntax.ts`.

## The model

- **The Markdown is the only source.** Everything is plain text in a page's sections. It round-trips through the editor and co-editing unchanged, and reads as ordinary Markdown anywhere else.
- **Resolution happens when a page is shown**, by one resolver (`src/blocks/resolve.ts`, `src/blocks/render.ts`) that the browser and the proxy's `$render` both run.
- **Derived, never typed:** on every page or draft write the proxy rebuilds four things from the Markdown and stamps them on the Composition (`src/blocks/stamp.ts`, called from the Composition rule in `server.ts`). A client that sends them gets them replaced.

| Extension | From | Search |
|---|---|---|
| `page-property` (key, label, type, text, value, index, problem) | `- Key: value` lines of `## Properties` | `property=<base>/property/<key>\|<value>` |
| `action-item` (id, text, owner, due, done, index) | checklist lines naming a person | `action-owner-done=<base>/Practitioner/<id>\|false`, `action-owner`, `action-done` |
| `issue-link` (type transcludes, links to or names; target; text) | `![[…]]`, `[[…]]`, templates and forms a list names | `link-target=Composition/<id>` |
| `page-mention` | `@login` in prose | `mentioned=Practitioner/<id>` |

`<base>` is the canonical base `https://stoke.exe.xyz/fhir`: the index tokens use absolute systems (`<base>/property/<key>`, the owner's `<base>/Practitioner/<id>`) because `$validate` rejects a relative `Coding.system`.

Plus `parent-page` and `from-template` (`from-template:below=Composition/<id>/_history/`) for scopes. All are in `scripts/search-params.ts`.

## Embedded form responses

In the page editor, open **Insert → Add a form**. Choose where the answers should go.

| Goal | Steps | What gets saved |
|---|---|---|
| Start a shared document | **Use a form → choose a template → Save and insert** | One editable response on this page. You can leave questions blank. |
| Keep a list of editable entries | **Use a form → choose a template → Collect responses → Shared register** | A collection on a published public page. Each entry is a separate shared document. |
| Collect individual submissions | **Use a form → choose a template → Collect responses → Individual submissions** | A collection with its own audience, dates and amendment policy. |
| Add to an existing collection | **Fill out a collection**, choose the destination | Save an entry in the register or submit an individual response. The draft embeds the answer if shared, or links to the collection if private. |
| Display an existing set of answers or invite submissions | **Show an existing collection** | A button, inline form, table, list or history on this page. |
| Show an existing shared answer | **Show a response**, choose its collection, then preview the answer | A reference to the original response. Subsequent amendments appear here too. |

**Use a form** ranks eligible versions by the number of submitted responses visible to you. Search by title, space, publisher or description. **New form** opens the builder in a separate tab. Publish there to select the new version in this picker. Ballots, attendance, dedicated event registration and issue workflows use their own tools.

You can start a shared document on a new public page before its first publication. To start a register or collect individual submissions, choose a published page. To manage collections owned by a page, open **Forms** on the published page. Reusing the same questions in two new collections keeps their answers separate.

**Access follows the collection’s home page.** A placement can reference a home in the same space or a public home. **Save and insert shares answers immediately**, even before publishing the draft. Anyone can read a saved form on a public page. Signed-in editors of the original page can use **Edit form** in the page view. Each save updates the same record wherever it appears. Concurrent changes require review before saving again. Private answers are visible only to the author and collection managers. For these the picker inserts only `[Open form collection](/forms/collections/<id>)`. Keep the answer ID and contents out of the page source. If the audience changes during entry, review the new settings before retrying. If the questions changed, copy your answers before opening the new version.

Discarding the draft or removing a placement leaves the response intact. If insertion fails after saving, use the saved response link or copy the block into the draft without creating a duplicate. For individual submissions the author can use **Edit response** while amendments are enabled and the collection and original template allow it. Imported historical submissions are read-only.

### Placement and FHIR

Store a single line of JSON in each `page-form` fence. Use relative FHIR references. The first example shows a specific shared response. The second displays a collection table with question link IDs as columns.

```page-form
{"response":"QuestionnaireResponse/r1","view":"answer"}
```

```page-form
{"collection":"Basic/fc-workshop","view":"table","columns":["topic","track"]}
```

The [loader](../src/wiki/pageForm.ts) reads the collection and follows all pages of `QuestionnaireResponse?collection=Basic/fc-workshop` using `status=in-progress` for shared records or `status=completed,amended` for individual submissions. Each answer renders against its own exact Questionnaire version. A historical request can identify a specific answer with `preferred`. Never infer the intended answer from row order. See [historical replay](confiforms-replay.md).

For page forms, use the participant UI. Agent tokens may help prepare a draft but cannot save collection responses. The browser sends a QuestionnaireResponse with a unique identifier and matching `If-None-Exist`. For an existing collection, send the `form-collection` extension, omit `subject` and include `X-Stoke-Collection-Version` from the Basic version reviewed. For a single document, send the public page as `subject` for launch. The server creates the collection and replaces the launch subject with the collection reference. Amendments use the response ETag in `If-Match`. See the [FHIR contract](form-collections.md#fhir-contract) for payloads.

## Live lists

````markdown
```pages
from template "Track page"
show title, Leads, Kickoff
```
````

- A fence whose info string is a list kind: `issues`, `pages`, `actions`, `responses`, `forms`, `people`. The body is the query language (`src/query.ts`): one clause per line or joined with AND/OR/NOT; lines are ANDed; an `ORDER BY` line; a `show` line of columns; a `limit N` line (the page size, below).
- **Inline pages.** A list shows its first 10 rows (`PAGE_SIZE`), then "Show 10 more · N more" and, once opened, "Show fewer" (`MoreRows` in `src/ui.tsx`); `limit N` sets the page size. The rows are read once (up to `MAX_ROWS`), so the pager, the filter, sorting and CSV cover them all and the header gives the whole count; no block draws hundreds of rows unless the reader asks for them. An `issues` block pages through the server instead (the compact `IssueList` appends its next page). `$render` returns every row read and `pageSize`.
- **Time windows.** Date fields take a window as well as a date: `updated > -30d`, `created > -7d`, `due < 14d` (h, d, w, m = 30 days, y = 365 days; minus is the past; `today`). One function (`relDate`, `src/query.ts`) turns it into a day for both the issue compiler and the other kinds (search prefix and the per-row check). Date fields: issues created, updated, resolved, due; pages updated (and date properties); actions due; responses submitted; forms updated (`_lastUpdated`). The editor offers the windows (`DATE_WINDOWS`) after a date field and an operator.
- **`updated` on pages is the page's last edit** (`Composition.date`: the last publish, or for a ported Confluence page its last edit there), searched with `date` and, when a list is ordered by it, sorted by the server (`_sort=-date`), so `in this space ORDER BY updated DESC` shows the newest of a 1,445-page space, not the newest of the first 200 read. The column `updated by` is the attester (for a ported page, its last editor at the source). A recently-updated list is `in this space AND updated > -30d`, `ORDER BY updated DESC`, `show title, updated by, updated`, `limit 10`.
- Page-relative scopes are clauses: `under this page`, `in this space` (also `space = this space`), `from template "Name"`. `me` is the viewer.
- **Issues lists and trackers.** `in this space` / `space = X` is the space that owns an issue; `tracker = FHIR` its tracker; the fields of a tracker's field set are fields (`workgroup = "FHIR Infrastructure"`) and columns (`show key, summary, status, Work Group`; any name of a field). The `tracker` column shows the key prefix. A ported Confluence JQL table is such a list (docs/confluence-port.md).
- **What transitions record is queryable.** A transition writes its answers into the issue's fields (docs/workflows.md), so dispositions, impacts and votes are ordinary fields: `resolution = "Persuasive with Modification" AND changeimpact = Non-compatible`, columns `show key, resolution, Change Impact, Resolution Vote, Vote Date`, and counts `count(issues where space = row.space AND resolution = "Not Persuasive")`. `status` and `resolution` take any workflow's names; `done = true` is the category.
- **One mechanism.** A kind is data in `LIST_KINDS` (`src/blocks/resolve.ts`): fields (how a value resolves: space, person, page, template, form; which search parameter it narrows with), columns, and what other names mean (a page property for `pages`, a question's text for `responses`). The engine parses, resolves names, narrows the search with the top-level AND clauses that have a parameter, then checks the whole query on each row, so OR, NOT and comparisons work on every kind. Issues keep the issue compiler (server-sorted).
- Rendering (`src/blocks/PageBody.tsx`): the header shows the count, CSV, a filter box when there are more than 12 rows, and the compiled FHIR search only with "Show FHIR details" on. Columns sort on click. Below 560 px a list shows as rows (the first column, then the rest joined with ·), not a table.
- **Names stay stable.** Templates and forms are named by title; the proxy stores the id it resolved (issue-link type `names`), and the resolver uses the stored id first.
- **Bounds (cost):** at most 12 lists and 20 transclusions per page, at most 200 rows read per list (10 shown at first) (`truncated` says when cut), `people` reads at most 2,000 accounts, a `responses` list must name a form, an author or a space. Lists run as the viewer through the normal read path (the proxy's read cache), so they expose nothing a reader could not search for.
- **Count columns.** A `show` column `count(<kind> where <query>)`, optionally `as Name`, counts for each row the things of that kind matching the query, where `row` is the row itself and `row.<field>` something it names (`KindDef.row` in `resolve.ts`: a space, a person, a page, a form; on pages any people property, `row.Leads`). The field compared with it must take the same type (`joinFields`): `count(responses where space = row.space) as Sign-ups` (a sign-up's subject is its track's Group), `count(issues where space = row.space AND status != Done)`, `count(responses where form = row)` on a forms list, `count(pages where links = row)` (the new `links` field: pages that link to or show a page, `link-target`). Comments are not a list kind, so `count(comments …)` is refused with that reason. Default name: the kind ("Responses"). Counts are cells of kind `count` (sortable, in the CSV and `$render`).
  - **Batched:** one search per count column for the whole list, after the rows: the `row` clause gets every row's values at once (`QuestionnaireResponse?subject=Group/a,Group/b,…&_elements=questionnaire,subject,author,status,authored`; issues: `Task?space=Group/a,Group/b&…&_elements=extension,owner,requester`, an issue's space being its `issue-space` extension), then the rest of the query is checked once and the items are indexed by the joined field and counted per row. At most 4 count columns per list (`MAX_COUNTS`) and 1,000 items per column (`MAX_COUNTED`, with a note when cut). A mistake in one count is a note on the list; the other columns still show. `planCount` checks a count for both the resolver and the editor (underline with the reason; completion offers `count(`, kinds, `where`, fields, and `row…` values of the right type).
- **Live:** every list on a tab shares one stored Subscription (`site-activity` with `kind=` the kinds shown, count columns' kinds included; `watchKind` in `src/live/client.ts`); changes refetch after 500 ms; draft changes are ignored.
- **Cost measured** (Dec 11 UX dump, 8095, dev mode): the demo page with six lists and a transclusion resolves in one round after the page arrives (17 FHIR requests in parallel, no waterfall when the page is stamped). `$render` of it: 167 ms cold, 10 ms warm (read cache). The event page: 47 ms cold, 5 ms warm; with its Sign-ups count column (Dec 11, test HAPI on 8090, 26 tracks): 141–149 ms cold (fresh proxy, three restarts), 3–4 ms warm; the count search itself is 16 ms at HAPI. In the browser, every list was shown 0.5–0.7 s after navigation, of which about 0.37 s is the unbundled dev app shell. A `pages` list asks only for `_elements=id,title,subject,category,extension,attester` (27 full track pages were 1.3 MB and too big for the read cache).

## Page properties

- Any page can have `## Properties` with `- Key: value` lines, any keys, no template needed. They show as labelled rows at the top of the page and are columns and fields in `pages` lists.
- A template may declare keys and types in the hint after each key: `- Kickoff: <!-- date-time; within 2026-12-08 – 2026-12-18 -->`. Types: text, choice, status, date, date-time, people, link, number (`PROP_TYPES`). Pages made from it are typed against the template's current declarations; a page may give a key's type in its own hint. A value that does not fit is kept as text and flagged (`problem`); a date outside the window and a time without a zone are soft warnings.
- Date-times are stored with their offset (`ET` resolved through the IANA zone for that date) and shown with the time as written ("Dec 9, 2026, 11:00 ET"), not converted to the reader's zone. No date chips (dropped after review).
- `POST Composition/<template>/$rename {property, to}` renames a declared key on the template and on every page and draft made from it, in one transaction.

## Reuse

- `![[Page]]` / `![[Page#Section]]` on its own line: the source's published text, inline, with a "From …" link and a left rule, never collapsed. `[[Page]]` links. Missing pages or sections show as "Missing: …" (in the editor as an error underline, in the page as text).
- The id the proxy stored wins over the title, so a renamed page still resolves. `POST Composition/<page>/$rename {title: <old title>}` rewrites references to the current title on every page that refers to it (found by `link-target`).
- Re-render on publish: transclusions refetch on page change events like lists.
- There is no space-wide broken reference list or live check while typing.

## Action items

In a table, choose **Checkbox** on the table toolbar. Shift+Enter continues in the same cell. In source, start the cell or a line after `<br>` with `[ ] ` or `[x] `. Mention a person to assign the item. Use distinct descriptions if you want to tick actions in the published view. Identical labels can be edited directly in the grid.

| Topic | Follow-up |
| --- | --- |
| Minutes | [ ] @anne Post the notes by 2027-01-07<br>[x] Book room |

- `- [ ] @anne Draft the charter by 2027-01-07`: the first @person with an account is the owner, `by <date>` the due date. Lines without a person stay plain checkboxes. Not issues: no key, no workflow, no board.
- Derived `action-item` extensions, rebuilt on every write. The `id` is stable across edits: each write matches items to those stored on the version it replaces (same text, else the same owner and at least 60 % of the words), and a new draft starts from its page's ids.
- **Ticking.** In the editor, edit the box. From the reader view, the box is a button: `POST Composition/<id>/$tick {item, done}` sets that one line's box in the published page (a new version by the ticker, under the Composition rule; the Provenance `reason` says what was ticked) and the box of the same item in the draft, found by id (the draft's ids are re-derived from its current Markdown against the ones stored on it), in one transaction. Only the box changes: an editor's rewording of the line is kept, and the tick survives the next publish. The draft write is an ordinary draft PUT without a co-editing lineage, so open editors merge it as an outside change (3-way). If the item was deleted from the draft, the draft is left alone and the Provenance says so. The `x-stoke-tick-draft` response header says what happened to the draft: `ticked`, `unchanged`, `missing` or `none`. With an agent token the version is the token owner's and the Provenance names the agent's Device (shown as "via agent").
- **Tracking:** the Inbox "Action items" tab (open items for you, grouped by page, oldest due first, tickable); an `actions` list on any page (`owner = me AND done = false`, `in this space AND done = false`).
- **Why a token index and not a FHIR composite:** HAPI refuses reference components in composites, and a string-owner + done composite did not keep the parts of one repeating extension together (owner A open + owner B done matched "A done"). Each item carries `index` = Coding(system `Practitioner/<owner>`, code `true|false`), and `action-owner-done` is a token on it.

## Prose

- GitHub alerts: `> [!NOTE]` (also TIP, IMPORTANT) plain; `> [!WARNING]` (also CAUTION) marked ⚠ and tinted. The label and mark carry the meaning, not the hue.
- Outline: pages with three or more `##` sections get "On this page" in the right margin at ≥ 1240 px; nothing on narrower screens, and nothing on a page with a side column.
- Mentions: shown as the person's avatar (text height) and name, linking to their page; `page-mention` on published pages reach the Inbox's Mentions tab next to comment mentions.
- **The side column (`## Title {aside}`).** The one layout construct. `{aside}` at the end of a `##` heading puts that section in the page's side column; unmarked sections and the text before the first `##` are the main column; both keep source order. Desktop: the side column sits right of the main column when the page body is at least 760 px wide (a container query: the editor's half-width preview stacks); phones: the aside sections follow all the main ones, in order. Other Markdown viewers show sections in order. Limits: whole `##` sections only; no widths, grids, more columns, columns inside a section or nesting. FHIR: a normal `Composition.section`, title without the marker, with `section-display` valueCode `aside` (`scripts/conformance.ts`); `markdownToSections` / `sectionsToMarkdown` round-trip it. Rendering: `splitAsides` (`src/blocks/model.ts`) splits the page's Markdown, `PageBody` lays out the two columns and resolves blocks in the order shown (main, then aside). A transclusion drops the marker (`stripAside`). Editor: ` {` at the end of a `##` heading offers `{aside}`; the editor's **Side column** button (Ctrl+Alt+A / ⌘⌥A) toggles it on the section at the cursor (`toggleAsideAt`). The worked example in the help is the ported FHIR-I home.

## The editor

[Studio](../client/wiki/Studio.tsx) supplies the current editing modes. [The block editor helpers](../src/blocks/editor.ts) have tests for CodeMirror diagnostics and completions. Studio does not load those helpers or supply their vocabulary of accessible pages, sections, templates and forms. Users cannot rely on live validation of block syntax or references while typing.

## Connectathon

- The track template declares Type, Work group, Kickoff (date-time within the event's kickoff-call window) and Leads (people). Track pages carry them as properties; the kickoff no longer lives in the Links line (the join link stays there as "Join the kickoff call").
- The event page's track list is an ordinary `pages` list in its Markdown (`## Tracks`, `TRACK_LIST` in `src/connectathon/pages.ts`). The dedicated track-list code, its search box and the per-event sign-up loading are gone (EventView, `useEvent`, `kickoffOf`). Sign-ups are a count column: `show title, Leads, Kickoff, count(responses where space = row.space) as Sign-ups` (responses, one per system signed up, not people; example sign-ups count too). `scripts/migrate-page-blocks.ts` gives an event page that still has the first list (without Sign-ups) the new one, only if untouched.
- `scripts/import-connectathon.ts` writes the properties and stamps pages as the proxy would; `scripts/migrate-page-blocks.ts` moves an existing server.

## Agents

`GET|POST Composition/<id>/$render[?draft=true]` returns a Parameters: one `embed` per list (kind, query, each FHIR search, total, truncated, columns, rows with cells and problems) and one `transclusion` per `![[…]]` (ref, target, markdown or missing). `$tick` and `$rename` as above. Writes go through the normal draft and publish rules.
