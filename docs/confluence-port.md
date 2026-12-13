# Porting HL7 Confluence into Stoke

Status: prototype (Dec 12, 2026). A 552-page slice of confluence.hl7.org was exported, converted and imported into **stoke-port.exe.xyz**, a disposable, private clone of production behind exe.dev sign-in. This document gives the mapping, the fidelity found, how re-runs and a cut-over would work, the scale of a full port, and what Stoke still lacks. The macro survey behind it is [macros-proposal.md](macros-proposal.md); the page language is [page-blocks.md](page-blocks.md).

Code: `src/port/confluence.ts` (the converter, pure, with tests in `confluence.test.ts`) and `scripts/port-confluence.ts` (the importer).

## 1. What was ported

**Source access.** confluence.hl7.org answers anonymous requests, the REST API included, with an AWS WAF "Human Verification" page. The export therefore ran in a new tab of Josh's signed-in Chromium over raw CDP, with GET requests only, at most one per 1.1 s and everything cached. It took about 720 REST requests: 480 JSON and 240 attachment downloads. Searches with `expand=body.storage,version,ancestors,metadata.labels,space,children.attachment,children.comment,history` return 25 pages per request, so the pages themselves cost about 30 requests.

**Dec 12: the whole FHIR-I space, in bulk.** The export now calls the REST API directly, as the Jira scripts do: the session cookie is read from Josh's Chromium over CDP (browser-level `Storage.getCookies`, no tab) and kept in memory only; GET only, two requests in flight, backoff on 429/5xx, a stop at the first non-JSON (WAF) answer, and a cache keyed by path so a re-run fetches only pages whose `version.number` changed. Pages come from `/rest/api/content?spaceKey=FHIRI&type=page&status=current&limit=200&expand=…` (the server honours 200), attachments and comments for the whole space from two CQL searches (`space=FHIRI and type=attachment` / `type=comment`, inline comments skipped), then the referenced images. **All 1,439 FHIR-I pages, 142 comments, 231 attachment records and 78 images: 93 requests in 62 s**, no WAF page. Merged with the first slice (other spaces), the port has 1,753 pages in 9 spaces.

**The sample.**

| Slice | Pages |
|---|---|
| FHIR Infrastructure (FHIRI): every page changed in 2026 (minutes, agendas, decisions, projects), home | 223 |
| FMG: every page changed in 2026 (decisions, e-votes, minutes, agendas), home | 100 |
| HL7 Processes (HL7P): the 80 most recently changed pages, home | 80 |
| FHIR IG proposals: the index and the 30 most recently changed proposals | 31 |
| Connectathon 44: the event page and its 26 tracks | 27 |
| FHIR space: home and the home page's 15 direct children | 16 |
| A TSC e-vote page (7 votes); 4 pages that use `include` / `excerpt-include` (none in the slices above) and their targets | 12 |
| Ancestors of the above, so every page hangs from its space home | 63 |
| **Total** | **552 pages in 9 spaces**, 22 space templates, 96 comments on 56 pages, 820 attachments (154 images imported) |

**Target.** The importer writes straight to stoke-port's HAPI over an SSH tunnel (`ssh -L 18081:localhost:8080 stoke-port.exe.xyz`), with the same stamping the proxy does (properties, action items, references, mentions, narrative) and a Provenance by `u-importer` for every write, as `scripts/import-connectathon.ts` does. The app is then restarted, because its read cache did not see those writes.

```
bun scripts/port-confluence.ts http://localhost:18081/fhir --export <dir> [--dry-run] [--report r.json] [--dump md/] [--overwrite-edits]
```

## 2. Mapping

Grades: **exact** (same content, same function), **approximate** (content kept, form or behaviour changes), **lossy** (content or function partly lost), **dropped** (removed, with a note). A page's grade is the worst grade among its notes. Dropped navigation that Stoke provides itself (`pagetreesearch`, `livesearch`, `contributors`, `page-info`, `listlabels`, `anchor`) counts as approximate at page level. Any other drop counts as lossy.

### 2.1 Structure

| Confluence | Stoke | Grade |
|---|---|---|
| Space shortcuts (the sidebar's links above the page tree) | `space-shortcut` extensions on the Group (title, url, in order), shown in the Pages-mode sidebar under the space, above its page tree. Pinned pages link to the ported page (`/pages/cf-<id>`, the home to `/s/<KEY>`), spaces to the ported space, the rest as written. They are not content: the export reads them from Confluence's space IA plugin (`/rest/ia/1.0/link?spaceKey=`, with `/rest/ia/1.0/space?spaceKey=` as a fallback shape) into `shortcuts/<SPACE>.json`; `shortcutsFromExport` reads either. **The Dec 12 export has none** (the fetch was added afterwards and has not run: confluence.hl7.org answers scripted requests with a WAF page), so ported spaces show no shortcuts until a re-export; without the file a re-port leaves a space's shortcuts as they are. | exact (once exported) |
| Space | Group `cf-<key>`, space key = the Confluence key (FHIRI, FMG, FHIR). Since Dec 12 space keys and issue-key prefixes are separate namespaces (prefixes belong to trackers), so space FHIR and the mirrored Jira tracker FHIR coexist; the first prototype had to port every space as `CF<KEY>`. A key a Stoke space already holds must be given up explicitly: `--yield-key FHIRI=FHIRITEST` moved stoke-port's Connectathon "FHIR Infrastructure Testing" track. | exact |
| Page | Composition `cf-<pageId>`, title unchanged, `date` = last edit | exact |
| Space home page | the page with category `home` | exact |
| Page tree (ancestors, position) | `parent-page` = the nearest imported ancestor; `page-order` = Confluence position when set (338 of 552 pages have none, so they sort by title) | exact |
| Template (space templates, blueprints) | wiki template `cf-tpl-<templateId>`; placeholders become hints (`<!-- … -->`); `details` rows with empty values become declared keys | approximate: template variables (`<at:var>`) become hints, and Confluence does not record which template a page came from, so `from-template` stays empty |
| Labels | state labels become properties (`fhir-ig-proposal-approved` → `Status: Approved`, on 28 pages); every other label goes into a `Labels: a, b` property that lists can test with `Labels ~ "x"` | approximate |
| Creator, last editor | Practitioners `cf-<username>` (inactive, `import-source` note "Imported Confluence account (no sign-in)"), or an existing account with the same name (38 reused); listed in `Composition.author`. The last editor is also the page's attester at the last edit (`Composition.date` = `attester.time` = `version.when`), so the page says "Published by Lloyd McKenzie · Oct 29, 2026" and `pages` lists' `updated` and `updated by` show the Confluence edit, not the import. (The first port wrote the importer at the import date.) A re-port tells a page published in Stoke from a ported one by the attester's time: a ported page's equals its `import-source` last-edited. Profile pictures (`avatars/index.json`, fetched by the export for people who set one; none in the Dec 12 export) become the imported account's photo, `Binary/cf-avatar-<id>`; the image sweeper counts Practitioners' references. | approximate |
| Version history | latest version only; `import-source` keeps the Confluence URL, page id, last edit and import date, the attester is the last editor at the last edit, and a hint at the top of the page gives the version number and editor | lossy (history stays in Confluence) |
| Comments | Communication `cf-c-<id>` on the page with sender, date and Markdown. Replies use `inResponseTo`. Inline selections retain their original quote, source URI and resolution state. | approximate |
| Attachments | images (png, jpeg, gif, webp, ≤ 5 MB, referenced by the page) become Binary `cf-att-<id>`; every other file is a link to its Confluence download URL | approximate (images) / lossy (files: the links die with Confluence) |

### 2.2 Content

The parser is htmlparser2 in XML mode, because storage format is XHTML with `ac:`, `ri:` and `at:` elements, self-closing tags and CDATA bodies. HTML entities (`&nbsp;`, `&rsquo;`) are decoded afterwards, since XML mode decodes only the five XML ones.

| Element | Stoke | Grade |
|---|---|---|
| Headings | the shallowest level used becomes `##` (a Stoke section), the rest follow. One or two top-level headings above many of the next level (minutes templates end with a lone "h1 Action Items") are treated as peers of the next level. A heading named "Properties" is renamed. Links in headings keep only their label (a section title is plain text). | exact / approximate |
| Paragraphs, `<br>`, bold, italic, strike, code, sup, sub | Markdown (`<sup>`/`<sub>` as HTML) | exact |
| Underline, text colour, alignment | dropped | approximate |
| Lists, nested lists, paragraphs in items | Markdown lists | exact |
| `pre`, `code` macro, `noformat` | fenced code with the language (inline code inside a table cell) | exact |
| Tables with a header row | GFM pipe tables | exact |
| Tables without a header row | the first row becomes the header (GFM needs one) | approximate |
| Merged cells (colspan, rowspan) | expanded: the content goes in the first cell, the cells it covered stay empty | approximate |
| Lists, paragraphs or code in a cell | flattened onto one line (`a<br>• b<br>• c`) | approximate |
| A table inside a cell | a numbered reference in the cell and a separate editable table after the outer table, in reading order | approximate |
| Task lists | `- [ ]` / `- [x]` lines; with a mention they become action items (`- [ ] @cf-lmckenzie … by 2027-01-07`, the due date from `<time>`) | in cells, editable checkboxes retain their row and can carry an owner and due date |
| Mentions (`ri:user`) | `@<handle>` of the account (an existing account's login, else the imported account's id) | exact |
| Links to pages (`ac:link`/`ri:page`, or Confluence URLs in `<a href>`: `/spaces/X/pages/<id>`, `/display/X/Title`, `viewpage.action?pageId=`) | `[[Title]]` when the page is imported, else a link to Confluence | exact; approximate when the link text differed from the title (`[[Page]]` has no label) or the page is not imported |
| Anchors, links to anchors | dropped; `[[Page#Anchor]]` when the anchor names a heading | approximate |
| Images (`ac:image`) | `![alt](/fhir/Binary/cf-att-<id>)`; external images keep their URL | exact (width and height are dropped) |
| Emoticons | the emoji | exact |
| Date chips (`<time>`) | the ISO date as text | approximate |
| `ac:placeholder` | a hint in templates, nothing in pages (Confluence hides them when viewing) | exact |
| ADF panels and decision lists | typed panels (info, note, tip, warning, error, success) callouts, untyped ones their content inline; "**Decision:**" list items | exact / approximate |

### 2.3 Macros

Site-wide = pages using the macro across all 165 spaces (CQL counts from the survey). Sample = occurrences / pages in the 552.

| Macro | Site-wide | Sample | Stoke | Grade |
|---|---|---|---|---|
| `jira`, one issue | 9,022 (both forms) | see §4 | A mirrored issue (its project is a mirrored tracker, `scripts/mirror-jira.ts`): the bare key `FHIR-52952`, which Stoke shows as a live chip with the summary and status, as the macro does in Confluence. An issue Stoke does not have: `[FHIR-52952](https://jira.hl7.org/browse/FHIR-52952)` (summary and status are not in the storage format). | exact (mirrored) / approximate |
| `jira`, JQL table | (above) | see §4 | An `issues` list, when the JQL translates against the mirrored trackers (`src/port/jql.ts`): project → tracker, issuetype → type, status, resolution (Unresolved → `resolution IS EMPTY`), priority, assignee and reporter (mirrored accounts), key, labels, summary/description ~, dates, and the HL7 custom fields by name or id ("Work Group"/cf[11400] → workgroup, Specification/cf[11302], Grouping/cf[11402], "Related Page(s)"/cf[11301], "Raised in Version"…; a value written "Name [code]" matches its code); `filter = N` when the export has that saved filter's JQL; `ORDER BY` fields Stoke has; `columns` → `show`. Otherwise a link to the Jira search with the reason in italics. | exact / approximate (a Jira-only sort or column dropped) / lossy (not translated) |
| `details` | 3,748 | 30 / 30 | `## Properties` lines (keys cleaned: whitespace, colons, at most 60 characters; duplicates numbered). A row too rich for one line (several paragraphs, a table) stays in the page as the key in bold followed by its blocks. `hidden=true` properties now show in the header. | exact (4) / approximate (26) |
| `detailssummary` | 169 | 6 / 6 | a `pages` list: `parent = currentContent()` → `under this page`, `space = currentSpace()` → `in this space`, `label = "x"` → `Labels ~ "x"`, `headings` → the `show` columns, `sortBy` → `ORDER BY` | exact |
| `children` | 1,423 | 75 / 60 | ` ```pages under this page / under "Title"``` `; `sort` → `ORDER BY` | exact; approximate with `all`/`depth` (direct children only) |
| `pagetree` | 72 | 4 / 4 | a `pages` list of the root's children (the sidebar has the tree) | approximate |
| `contentbylabel` | 493 | 6 / 4 | a `pages` list with `Labels ~` clauses | exact / approximate (CQL date clauses dropped) |
| `recently-updated` | 143 | 4 / 4 | ` ```pages in this space AND updated > -30d ORDER BY updated DESC show title, updated by, updated limit <max>``` `: the pages edited in the last 30 days, newest first (sorted by the server on `Composition.date`), each with its last editor and when, `max` rows at a time (default 10) with "Show 10 more". Confluence's macro has no time parameter, so the 30-day window is Stoke's (Josh: the whole space's history was too much). `spaces` and `labels` carried over. Comments, blog posts and the space description in `types`, and `author`, are not (pages only). | exact / approximate |
| `tasks-report-macro` | 360 | 9 / 6 | an `actions` list (`in this space`, `done = false`); its label filter cannot apply to action items | approximate |
| `include` | 300 | 8 / 8 | `![[Title]]` | exact; lossy when the target is not ported (a link) |
| `excerpt-include` / `excerpt` | 28 / 256 | 2 / 2, 5 / 5 | `![[Title]]` (the whole page, not just its excerpt); `excerpt` unwraps | approximate / exact |
| `info`, `tip`, `note`, `warning` | 5,859 / 80 / 99 / 56 | 17 / 13 | `> [!NOTE]`, `[!TIP]`, `[!WARNING]`, `[!CAUTION]` (title in bold) | exact |
| `panel` | 222 | 83 / 11 | its title as a bold line, then its content, inline: a panel only groups, so it is not a quote (nested panels made nested quote bars); the box is not drawn | approximate |
| `toc` | 3,017 | 56 / 56 | dropped: the automatic outline | approximate |
| task lists (`ac:task-list`) | 13,332 pages labelled meeting-notes | 269 items (121 with an owner) | checklist lines and action items | exact |
| mentions (`ri:user`) | | 487 / 145 | `@handle`, shown as the person's avatar and name | exact |
| `profile` (a person card, e.g. a work group's co-chairs) | | 31 / 4 | `@handle` on its own line, shown as avatar and name; text after it ("(interim)") stays | approximate |
| `status`, `status-handy` | 515 + 2,304 | 7 / 6 | the text in bold (a property value when inside `details`) | approximate |
| `expand`, `cloak` | 450 / 122 | 10 / 5 | shown open, title in bold | approximate |
| Layouts, `section`/`column` | 749 / 695 | 45 pages | Stoke's side column (`## Title {aside}`, docs/page-blocks.md): the wider column stays in the page (the right of `two_left_sidebar`, the widest `column` by its width, else the first), the other becomes `{aside}` sections, written after the rest of the page so later text never falls into them. An aside column without a leading section heading gets one: its first bold line or panel title, else "More". Three columns: the first stays, the others go aside. Linear: equal columns holding only buttons, links, images or panels (decoration), a single filled column, a layout in a table cell or inside another. In the 1,753-page export: 28 pages exact (two columns), 7 approximate (three columns), 6 decorative (linear), 32 pages with `{aside}` sections. | exact (two columns) / approximate |
| `html`, `iframe`, `widget`, `style` | 185 / 3 / 755 | 14 / 10 | dropped with a note (a CSS-only `html` block is approximate; a widget keeps its URL as text) | dropped |
| `view-file` (PDF, PPTX, XLSX, TXT) | 3,959 | 35 / 30 | "Attachment: [name](Confluence download URL)" | approximate |
| `attachments`, `gallery` | 408 / 2 | 7 / 7 | a list of the page's files with sizes; images | approximate |
| `drawio`, `gliffy` | 224 | 61 / 57 | the preview PNG as an image (47); without a preview, a link (14) | approximate / lossy |
| `vote` (survey plugin) | 764 | 13 / 3 | Results are not in the storage format, but the rendered view (`body.view`, one request per vote page) has counts, voters' usernames and comments. A vote becomes a results table, or one line per choice inside a table cell (e-vote pages put each vote in a cell): "affirmative: 10 (David Pyke, …)". Emails in the plugin's mailto links are not read. | approximate (a snapshot; voting is closed) |
| `create-from-template` | 2,651 | 10 / 8 | direct same-space template IDs become links under the source page. Repeated targets share one action. The Connectathon 44 and IG directories provide their own controls | exact for direct links, approximate for repeats, lossy for unresolved targets |
| HL7 request forms (`stu-publication-request`, `out-of-cycle-ballot-request`, `stu-extension-request`, `errata-request`, …) and ConfiForms (`confiform*`) | 38 and more | 16 / 16 and 5 / 4 | dropped, with "*(Form … was not ported: it needs a Stoke form.)*". Their bodies are field definitions, rules and email templates that Confluence never shows, so keeping them (the first version did) printed the plumbing. | dropped |
| `table-filter`, `table-plus`, `div`, `roundrect`, `auibutton`, sliders, tabs | 1,675 / 735 / … | 45 / 12 | contents kept, controls and styling dropped; buttons become links | approximate |
| `contributors`, `page-info`, `listlabels`, `livesearch`, `pagetreesearch`, `blog-posts`, `calendar`, `chart`, `sql`, … | | 9 / 9 | dropped, each with the reason | dropped |
| Any other macro | | 21 / 13 | its body kept, or dropped if it has none | lossy / dropped |

### 2.4 Links

A link in ported content points inside Stoke whenever Stoke holds its target; otherwise it stays an ordinary link out. One set of rules (`src/port/links.ts`) serves the converter (`<a href>`, `ri:url`, `ac:link`), the Jira mirror's text (`src/port/jira.ts`) and the in-place migrations.

| Link | Becomes |
|---|---|
| A Confluence page: `/display/<SPACE>/<Title>`, `/pages/viewpage.action?pageId=N` (or `spaceKey=&title=`), `/spaces/<KEY>/pages/<id>/<slug>`, `/x/<tinyid>` (the id's bytes, little-endian, URL-safe base64), `ri:page` | `[[Title]]` when the page is ported here and `[[Title]]` reaches it (the same space, or a title no other page has), else `[label](/pages/cf-<id>)`. A Confluence anchor (`Title-SectionHeading`) becomes `[[Title#Section]]` when it matches one of the page's `##` sections. |
| A Jira issue: `/browse/KEY`, `/projects/<P>/issues/KEY` | The key, a live chip, when the issue is mirrored; a link with its own words keeps them: "this one (FHIR-123)". |
| A Jira search: `/issues/?jql=`, `IssueNavigator.jspa?jqlQuery=` | A Stoke issue search (`/issues?q=…`) when the JQL translates (`src/port/jql.ts`). |
| Anything else: a page exported but not ported here, an attachment (`/download/…`, files are not ported), a saved filter (`?filter=N`), wiki.hl7.org, other sites | Kept as written. |

**How a link out looks** (`src/markdown.tsx`): every off-site link has a small arrow icon after its text; a link into confluence.hl7.org, wiki.hl7.org or jira.hl7.org also shows that host in a small box, so readers know it leaves the ported copy for the original (shape and text, not colour). The help page says what "external" means (`/help/pages#prose-links`).

**In place.** `scripts/migrate-ported-pages.ts` re-converts ported pages with these rules and prints the counts (to pages, to issues, to searches, left external by host, and a sample of legacy links that did not resolve, with why); `scripts/migrate-links.ts` applies them to mirrored issues' descriptions, Markdown fields and comments. Both are idempotent, write to HAPI with If-Match and an import Provenance, and leave `Task.lastModified` alone.

**On stoke-port (Dec 12; 1,753 ported pages, 55,308 mirrored issues).**

| | Ported pages | Mirrored issue text (descriptions, Markdown fields, 103,729 comments) |
|---|---|---|
| Rewritten to a Stoke page | 2,329 | 177 |
| Rewritten to a mirrored issue (chip) | 1,098 | 3,973 |
| Rewritten to a Stoke issue search | 6 | 3 |
| Resources changed | 1,753 pages re-converted (also the panel and recently-updated changes) | 1,421 issues, 2,097 comments |
| Left external | 10,516: hl7.org 1,507, github.com 1,470, confluence.hl7.org 1,444, build.fhir.org 1,288, wiki.hl7.org 1,149, gforge.hl7.org 1,132, jira.hl7.org 996, chat.fhir.org 325, … | 73,395: hl7.org 21,336, build.fhir.org 15,775, github.com 11,428, confluence.hl7.org 5,761, chat.fhir.org 2,876, … |

The legacy links left as written, checked against the full Confluence export (47,307 pages in fhir-community-search's `data.db`): in ported pages, 872 Confluence links go to pages that exist but are not ported here, 111 to pages not in the export (deleted or renamed, or a stray character such as a trailing non-breaking space), 332 to files, 129 to non-page URLs (drafts, `resumedraft.action`, SharePoint forms, a space's summary); 1,149 to wiki.hl7.org; 997 to Jira (659 saved filters, 160 JQL that does not translate, 17 issues not mirrored, the rest profiles and other Jira pages). In issue text: 5,193 to existing pages not ported, 254 not in the export, 193 files, 121 non-page URLs, 203 wiki.hl7.org, 129 Jira. One link is a known gap: a JQL URL written as plain text with an unencoded `(` is cut at the parenthesis. A second run of either migration changes nothing.

## 3. Fidelity reporting

- **On each page**, a hint at the top (not shown to readers) says where it came from and what changed: `<!-- Ported from Confluence https://confluence.hl7.org/spaces/FHIRI/pages/513542178 (version 3, last edited by Corey Spears on 2026-12-07). Port: lossy: macro:jira ×19 (approximate); macro:jira-query (lossy); … -->`.
- **A `Port` property** (`exact`, `approximate` or `lossy`) on every page, so a `pages` list can find the lossy ones (` ```pages\nPort = lossy\nshow title, space``` `). It is an evaluation aid; a real cut-over would drop it.
- **`import-source`** on each page, space and account: the Confluence URL, page id, last editor, last edit, import date, and the grade with its notes.
- **The site report** (`--report r.json`): pages by grade, every note code with its count, pages and most common details, the 25 worst pages, the grade of every template, and one row per page.

## 4. Results

### Pages

| | Pages | Share |
|---|---|---|
| exact | 132 | 24% |
| approximate | 313 | 57% |
| lossy | 107 | 19% |

Why the 107 lossy pages are lossy (a page can have several causes):

| Cause | Pages | Only cause |
|---|---|---|
| Jira JQL table (FHIR-I minutes: "PSS Review" `filter=23033`) | 46 | 46 |
| Form plugins (HL7 request forms, ConfiForms) | 19 | 17 |
| draw.io diagram without a preview image | 12 | 11 |
| Widget or HTML embed | 10 | 3 |
| Table nested in a cell, or task items in cells | 8 | 6 |
| Image missing or over 5 MB | 6 | 3 |
| `children` / `include` of a page outside the sample (these resolve once whole spaces are ported) | 5 | 3 |
| Unknown macros (sliders, tabs, PlantUML, reminders, …) | 13 | 6 |

So 43% of the lossy pages would be approximate with a Jira integration.

### The most common approximations

| Note | Pages |
|---|---|
| labels kept as a `Labels` property | 227 (41%) |
| table without a header row (first row shown as the header) | 142 (26%) |
| Jira issue as a plain link (no summary or status) | 123 (22%) |
| block content flattened in a table cell | 119 (22%) |
| text colour dropped | 106 |
| link to a page not in the sample (kept as a Confluence link) | 98 |
| underline dropped | 88 |
| link text replaced by the page title | 58 |
| merged cells expanded | 57 |
| draw.io as a preview image | 45 |
| `toc` replaced by the outline | 56 |
| non-image attachment linked to Confluence | 51 |
| multi-column layout made linear | 38 |

### What porting fixed

The Connectathon 44 event page's track report (`detailssummary`) has 10 columns. In Confluence, 5 of them are empty in all 25 rows, because of the key typos described in macros-proposal.md. Ported as a `pages` list, "Track Lead Email(s)" fills 23 of 25 rows and "Track Kick Off Call" fills 14 of 25, because Stoke's property keys ignore case and trailing spaces. The other three columns name keys that no track page has. The list still shows 25 tracks, not 26: the ported `Labels ~ "connectathon"` clause reproduces the Gravity SDOH omission exactly. A cut-over should drop label clauses in favour of `under this page`.

### Side-by-side screenshots

Confluence (a read-only page view, at Josh's browser zoom) on the left, Stoke on the right, in `.scratch-port/shots/` (`<n>-side.png`, plus the full-size halves). The Stoke side was taken from stoke-port's own server through an SSH tunnel (`-L 18000:localhost:8000`), because the browser had no exe.dev session. For 07–10 only the Stoke side exists, because Confluence answered with a human-verification page (section 6).

| Shot | Page | What it shows |
|---|---|---|
| 01-track | Gravity SDOH track | `details` → header properties, mentions linked to the existing Connectathon accounts, scenario tables, outline instead of `toc` |
| 02-event | Connectathon 44 | linear layout, key-date tables in callouts, the track report as a `pages` list (25 rows) |
| 03-minutes-jira-tasks | FHIR-I minutes 2026-11-30 | Jira chips as links, a 3-column attendance table without a header row, action items |
| 04-ig-proposal | CardX IG proposal | prose template, `Status: Approved` from its label, comments ported |
| 05-tsc-evote | TSC e-Vote 2026-12-08 | 7 votes in table cells, with results and voters |
| 06-hl7-home | HL7 space home | 10 layout sections and 19 buttons made linear; HTML embeds dropped (lossy) |
| 07-fhir-home, 08-merged-tables, 09-include, 10-excerpt-include | | FHIR home; FMG WGM minutes with merged cells; `![[…]]` transclusions |
| 11-ig-index | IG Proposals index | `children` → a `pages` list |
| 12-burden-nested | Da Vinci Burden Reduction track | **worst case**: 8 tables nested in cells and 70 task items inside cells, flattened |
| 13-confiforms | Process Improvement Intake Forms | **worst case**: a ConfiForms form; now a note that it needs a Stoke form |
| 14-drawio | Zoom Account Creation | draw.io preview images |
| 15-attachments, 16-decisions-report | | the `attachments` list; the TSC "Decisions" `detailssummary` (0 rows here: the decision pages are outside the sample) |

### 4b. Dec 12: the whole FHIR-I space, with HL7 Jira mirrored

The 1,753-page port (the whole FHIR-I space plus the first slice's other spaces), graded before and after the Jira mirror:

| | Before the mirror | After the mirror |
|---|---|---|
| exact | 451 | 474 |
| approximate | 1,099 | 1,083 |
| lossy | 203 | 196 |
| Jira keys in pages that are live chips | 0 (links to jira.hl7.org) | 4,428 of 4,701 (the rest are PSS and other projects not mirrored) |

The FHIR-I space alone: 1,439 pages, 426 exact, 870 approximate, 143 lossy.

**JQL tables** (100 on the ported pages): 14 translate exactly and 2 approximately (a Jira-only sort or column dropped), and both are now `issues` lists. The other 84 stay links to the Jira search:

| Not translated | Tables | Why |
|---|---|---|
| `filter = 23033` ("PSS Review") | 71 | a saved filter: its JQL comes only from a signed-in export (`--jira-filters`) |
| `project = PSS` | 3 | PSS is not in the snapshot |
| `filter = 22927`, `24466`, `12640`, `13966`, `14616` | 5 | saved filters, as above |
| `cf[11401]` | 2 | a custom field the mirror does not carry |
| `issueFunction in inBallot(…)` | 1 | a ScriptRunner function |

Of the 46 pages that were lossy only because of Jira, 4 are now approximate and 42 remain lossy, all because of `filter = 23033`. In all, 80 pages are lossy only because of untranslated JQL, so the live export with saved filters is the next gain. Examples of translated lists that show rows: `cf-120755341` (41 rows) and `cf-265096084`, the FHIR-I WGM 202409 minutes (14 rows, with chips for each tracker discussed).

**The mirror** (`scripts/mirror-jira.ts`), from the fhir-community-search `jira-latest` snapshot of 2026-06-08 (the live export needs a signed-in jira.hl7.org session, which the run did not have):

- three read-only trackers: FHIR (50,586 issues), HTA and UP;
- 90,527 comments (87,896, 264 and 2,367) as Communications by 1,592 mirrored accounts;
- 143,700 resources in 1,753 transactions, in 580 s;
- a re-run writes nothing (31 s; since load round 3, 2 s: a refresh reads from HAPI only the issues Jira changed since the newest one mirrored, by key, and the whole tracker only on a first run, after a `MIRROR_VERSION` change, when the counts say an issue left Jira, or with `--full`; a 200-issue refresh takes 9 s on the 2 vCPU clone under load, was 89 s);
- the HAPI database grew from 130 MB to 1,775 MB.

An issue's space comes from its Work Group:

| Work Group | Space | Issues |
|---|---|---|
| fhir-i | FHIRI | 9,450 (930 open) |
| sd | SD | 1,067 |
| fmg | FMG | 115 |
| cdamg | CDA | 2 |
| any other, or none | JIRA ("HL7 Jira: other work groups") | about 40,000 (5,159 open) |

Each tracker's states keep the order of HL7's workflow (Submitted, Triaged, Waiting for Input, Resolved - change required, Applied, Published, …), so board columns read as they do in Jira.

**Scale on stoke-port** (through the app; cold is the first read after a restart, warm the read cache):

| Read | Cold | Warm |
|---|---|---|
| JIRA space's 5,159 open issues, lean elements (32 MB) | 5.1 s | 0.68 s |
| FHIRI space's 930 open issues (6 MB) | 560 ms | 131 ms |
| tracker page: 25 newest and the total | 161 ms | 45 ms |
| search `done = false` | 93 ms | |
| search on a field (`workgroup = …`) | 78 ms | |
| full text | 95 ms | |
| 100 chips by key | 143 ms | |
| all 1,957 accounts | 390 ms | |

A space's page list (sidebar tree, breadcrumbs, the Pages tab, `[[link]]` titles) asks for pages without their sections, one search shared by the list and the titles (FHIR-I: 1,445 pages, was three 8.7 MB requests per page view, too big to cache: 4.9 s cold).

Because of the first row, a space loads its 1,000 most recently changed open issues and 200 done ones, and its Issues tab and board say how many more there are, with a link to Search. Searches page by `_offset` because HAPI's `next` links stop after about 3,000 results.

**Seeding another server**, with the HAPI on `<hapi>` (for example, through `ssh -L 18081:localhost:8080 <host>`):

```
bun scripts/conformance.ts <hapi> && bun scripts/migrate-trackers.ts <hapi> && bun scripts/conformance.ts <hapi>
bun scripts/port-confluence.ts <hapi> --export ~/hobby/fhir-community-search/exports/confluence/port/fhiri --yield-key FHIRI=FHIRITEST --jira-filters ~/hobby/fhir-community-search/exports/jira/jira.db.filters.json
bun scripts/mirror-jira.ts <hapi> --db ~/hobby/fhir-community-search/exports/jira/jira.db
bun scripts/port-confluence.ts <hapi> --export ~/hobby/fhir-community-search/exports/confluence/port/fhiri --yield-key FHIRI=FHIRITEST --jira-filters ~/hobby/fhir-community-search/exports/jira/jira.db.filters.json
```

The exports live in fhir-community-search's git-ignored `exports/` folder (its `exports/README.md` lists them, with sources, dates and refresh commands). `exports/confluence/port/fhiri` is written from the Confluence database by `bun run confluence:export-port -- --space FHIRI` and records read restrictions, which the port requires; it has no `views/` (vote results). The older FHIR-I export with `views/` but without restriction data is `exports/confluence/port/fhiri-2026-12-12` (dry runs only). `exports/jira/jira.db` holds FHIR, HTA, UP and PSS with change histories; the June 2026 snapshot without histories is `exports/jira/jira-data-2026-06-08.db`.

Then restart the app, whose read cache did not see these writes. The second port turns Jira keys into chips and JQL tables into lists once the trackers exist. `--yield-key FHIRI=FHIRITEST` re-keys stoke-port's existing Connectathon track space, which held the key FHIRI. Each step is idempotent.

## 5. Re-runs, edits in Stoke, cut-over and refresh

- **Stable ids** come from Confluence ids: `cf-<pageId>`, `cf-tpl-<templateId>`, `cf-att-<attachmentId>`, `cf-c-<commentId>`, `cf-<space>`, `cf-<username>`. Page titles may change; ids do not.
- **Update in place.** Each resource is compared with the server's copy, ignoring `meta` and `text`, and written only if it differs, in transactions of 50 with a Provenance each. Pages are written parents first. A reference to a page not written yet (a `[[link]]` forward in the tree) is left out of the first write and added in a second pass, because HAPI checks the targets of `parent-page` and `link-target`. Binaries are never rewritten (images are immutable).
- **Measured on stoke-port:** the first run (of 528 pages at the time) wrote 107 accounts, 6 spaces, 550 pages and templates (29 of them twice, for forward links), 134 images and 93 comments in 71 s. On the final 552-page export, **a second run wrote nothing**: 0 of 956 resources changed, in 61 s.
- **Pages edited in Stoke after the port.** A page whose attester is anyone but `u-importer` (someone published it in Stoke), or that has an open draft, is left alone and listed as "kept". `--overwrite-edits` replaces it. Tested by publishing an edit as another account: the re-run kept it, and `--overwrite-edits` restored it.
- **Two-way sync is out of scope.** The importer only writes Stoke.
- **One-time cut-over:** freeze the Confluence spaces (read-only), run the export and the port, check the report (lossy pages, kept pages, broken links), add the redirects (section 7, item 6), and announce. Pages then live in Stoke.
- **Periodic refresh (before a cut-over):** re-export only what changed (`lastmodified > <last export>` in CQL: a few requests a day per space), re-run the port, and read the "kept" list: those pages changed on both sides. Deleted and moved pages need a check against the full id list of each space, which is cheap (`/rest/api/space/<key>/content?expand=` without bodies). Pages that left Confluence are reported, never deleted automatically.

## 6. Scale: all 165 spaces

Site-wide: 48,554 pages, 107 blog posts, 8,033 comments and 222,927 attachments.

| | Estimate | Basis |
|---|---|---|
| Export requests (pages, templates, comments, users, vote views) | about 8,000 JSON requests: about 2.5 h at one per second | 25 pages per search; one comment request per page with comments (10% in the sample); one view per vote page (764) |
| Images the pages show | about 14,000 images, 2.3 GB, about 4 h at one per second | 154 images on 552 pages, mean 160 kB |
| All attachments | about 190 GB (median file 60 kB, mean 864 kB, skewed by decks and documents) | 820 attachments on 552 pages in the sample. These do not belong in HAPI. |
| Converted Markdown | about 300 MB | 6.1 kB per page against 12.6 kB of storage XHTML |
| HAPI storage | about 2–3 GB of Compositions (JSON with the narrative, about 2× the Markdown, plus versions and search indexes), plus about 3 GB of image Binaries | measured: a large minutes page is a 42 kB resource |
| Import time | about 1.5–2 h sequential (0.11–0.13 s per page measured, including the edit checks); faster with parallel transactions | 71 s for the first run (890 resources) |
| Accounts | a few thousand imported Practitioners | 123 new and 38 reused for 552 pages |

The export must be gentle. The WAF served its human-verification page to four of the sixteen page views made for the screenshots (not to the REST API), so a full export should run slower, outside working hours, or with HL7's cooperation (an export from their side, or a service account).

## 7. What more we might want

Ranked by how much real content each gap affects. Sizes are S (days), M (one to two weeks) and L (more).

1. **Jira** (9,022 pages site-wide). Done in Dec 2026 as a mirror rather than a live read: HL7 Jira projects are read-only trackers in Stoke (`scripts/mirror-jira.ts`), so keys are chips with summary and status and JQL tables are `issues` lists (§2.3, §4b). Left: the live export needs Josh signed in to jira.hl7.org (the run used the June 2026 snapshot: FHIR, HTA, UP), PSS is not mirrored yet, and saved filters (`filter = 23033`, the "PSS Review" table on 46 FHIR-I minutes) need their JQL fetched with the export (`--jira-filters`). **S** once signed in.
2. **Attachments and file viewers** (222,927 files, about 190 GB; `view-file` on 3,959 pages; 25% of sampled pages have files). Only images can be Binaries today. PDFs, decks, Word documents and draw.io sources stay links to Confluence, and those links die at cut-over. We want DocumentReference plus object storage, upload, a file list per page, and a PDF and image preview. **L**.
3. **Table fidelity.** Of 8,048 source pages, 322 contained 664 nested tables. A Confluence details macro surrounded 391 of those tables. The converter recorded 289 child grids on 159 pages under `table:nested`. That count measures grids extracted from cells during conversion. A property sheet can disappear first when its scalar fields become properties and a rich field becomes a bold label followed by ordinary blocks. The counts alone cannot establish content fidelity.

   Keep one grid per table in the editor. Use properties for scalar values, a heading and standalone table for a richer section, and checkboxes inside a row for work tied to that row. On import and paste, leave a link in the original cell when a child grid moves below the parent. Preserve enough row and column context in its caption to identify the relationship. Review merged cells, headerless tables and multi-paragraph cells separately.

   For new pages, use rows for repeated items with the same columns. Give a scenario with its own matrix a heading and a separate table. Use a live issue list for changing tracker results. A wide matrix is valid on its own. Splitting it simply because it is wide can obscure comparisons. The graphical editor accepts rectangular tab-separated paste and a single HTML table with child grids. Paste keeps cell text, line breaks and checkboxes. It skips styling and link destinations. Mixed prose and tables use ordinary text paste. Published pages link numbered references to their captions. New imports and pastes append short plain row and column labels when available.
4. **Labels** (41% of sampled pages; reports select by label). They are ported as a text property tested with `~`, which is checked row by row after the search, not by the server. A multi-valued property type (one search token per value, `Labels = meeting-notes` narrowed by the server) would make label reports cheap and exact. Long term, structure (`under this page`, `from template`) should replace them. **S**.
5. **Page-tree and list performance for large spaces.** The space page list fetches whole Compositions: 238 pages are 5.6 MB in 1.9 s (0.5 s and 0.76 MB with `_elements=id,title,extension`). The FHIR space's 1,731 pages would be about 41 MB and 14 s. The sidebar would list 165 or more spaces. We want `_elements` for trees, lazy subtrees, and grouping or search in the space list. Search itself is fine: `_text` over the port takes 0.6 s. **S**.
6. **Old URLs and link mapping** (397 Confluence links rewritten to `[[…]]` on 109 pages in the sample; 353 links to pages outside it). After a cut-over, people and documents (IGs, Zulip, Jira) still link to `/spaces/X/pages/<id>`, `/display/X/Title` and `/x/<tiny>`. We want a redirect route (`/confluence/...` → `/pages/cf-<id>`, by id and by space plus title) and DNS or redirects from HL7's side. **S**.
7. **Accounts and mentions** (487 mentions on 145 pages; every page has a creator and an editor). Imported accounts can't sign in, and mentions render as `@cf-username`, not the name. We want names in mention chips, and a claim flow that links an imported account to a sign-in (by email or HL7 SSO), so history and action items carry over. **M**. (This change already makes `@<account id>` mentions render as links, as the proxy's stamper already accepted them.)
8. **Read restrictions.** The export read pages as Josh, an HL7 Board member, whose session sees restricted pages. Rule (Josh, Dec 12): nothing Board-only may stay in a test environment. `port-confluence.ts` now never ports a page with a read restriction of its own or inherited from an ancestor, records only the excluded ids and their count (`restricted-pages.json`), deletes such pages an earlier port wrote, and refuses an export that lacks `restrictions.read` for pages and ancestors. The Dec 12 FHIR-I export has no restriction data, and confluence.hl7.org answers scripted requests with a human-verification page, so the re-port of stoke-port waits for a re-export from Josh's browser with `expand=restrictions.read.restrictions.user,restrictions.read.restrictions.group,ancestors.restrictions.read.restrictions.user,ancestors.restrictions.read.restrictions.group`. Until then stoke-port's 1,753 ported pages may include restricted ones.
9. **Link labels** (123 links on 58 pages). `[[Page]]` shows the title, so "the minutes from last week" becomes the page title. A `[[Page|label]]` form. **S**.
10. **Templates** (22 converted; FMG alone has 10, and copies drift). Confluence keeps no record of which template made a page, so ported pages have no `from-template`, and template property types don't apply to them. Infer the template by title pattern, labels or parent (minutes, track pages), and merge the copies. **S–M**.
11. **Form plugins** (HL7 publication, ballot, errata and STU requests: 38 or more pages site-wide; ConfiForms is installed, contrary to the survey's finding). These become notes; each needs a Stoke form (the Phase 3 proposal). **M** per process.
12. **Votes** (764 pages). The results are ported as a snapshot; live voting needs the Vote form on a Decision (Phase 3). **M**.
13. **Comments.** The workspace import now keeps discussion threads and inline selections. When supplied with `--raw-db`, the importer matches the marker ID of an already included comment to its allowed page. This recovers nearby text and the selected passage at export. It does not retrieve missing historical versions. `--comments-only` refreshes Communications and their Provenance on a seeded server. The workspace reader keeps a thread in **Unplaced** when the export identifies it as detached or when its passage is missing or ambiguous.
14. **Blog posts** (107 site-wide), not ported: pages under a "Blog" parent, ordered by date, would do. **S**.
15. **draw.io sources** (224 pages). The preview PNG ports when it exists (47 of 61); the diagram is no longer editable. Keep the `.drawio` file as an attachment once item 2 exists. **S** after item 2.
16. **History.** Only the latest version ports. Importing earlier versions as Composition versions is possible but multiplies storage (Confluence history is often 10–50 versions per page). Keep it in Confluence's read-only archive, or import only the last few. **M**.
17. **Layout-heavy home pages.** Done in Dec 2026 for the common case: two-column layouts become a side column (`{aside}`), so the FHIR-I home reads as in Confluence (mission and calls on the left; co-chairs, forums and recently updated on the right; stacked on phones). Left: three-column layouts keep only one side column, decorative button grids stay linear, and column widths are not kept.

### Bringing stoke-port's ported pages up to date (layouts, recently updated, who and when)

`port-confluence.ts` refuses the Dec 12 export (no read-restriction data, §7 item 8), and that rule stays. Until a re-export, `scripts/migrate-ported-pages.ts` re-converts **only the pages already on the server** from the cached export with the current converter and updates them in place (same ids, each PUT guarded by its version, a Provenance per transaction): Markdown, `date` and attester = the last edit and editor. It writes no new pages, accounts, comments or spaces (only an image a page now shows that the server lacks); skips pages the export marks read-restricted (own or ancestor) and pages published in Stoke or with an open draft (`--overwrite-edits` replaces them). On a test copy its output equals a fresh port's (0 differences on 42 of 43 pages, the 43rd being the one made old on purpose), and a second run writes nothing.

```
ssh -L 18081:localhost:8080 stoke-port.exe.xyz            # HAPI on localhost:18081
bun scripts/conformance.ts http://localhost:18081/fhir     # section-display, space-shortcut
bun scripts/migrate-ported-pages.ts http://localhost:18081/fhir --export ~/hobby/.agent-scratch/trackers/cf-export --dry-run --dump ~/hobby/.agent-scratch/trackers/migrate-md
bun scripts/migrate-ported-pages.ts http://localhost:18081/fhir --export ~/hobby/.agent-scratch/trackers/cf-export
```

Then restart the app on stoke-port (read cache and outlines). After a re-export with restriction data, shortcuts and avatars, the ordinary port does all of this and more.

## 8. Files

- `src/port/confluence.ts`: `convertStorage(xhtml, ctx)` → `{ markdown, properties, notes }`; `labelsToProperties`; `votesFromView`; `pageGrade`.
- `src/port/confluence.test.ts`: one or more tests per element and macro type, on storage snippets.
- `scripts/port-confluence.ts`: the importer. `scripts/migrate-ported-pages.ts`: the in-place re-conversion above.
- `src/port/confluence.ts` also has `portedPageMarkdown` (the hint, body and properties both scripts write) and `shortcutsFromExport`.
- `src/port/jql.ts` (JQL → the query language) and `src/port/jira.ts` (Jira markup → Markdown), with tests in `jira.test.ts`; `scripts/mirror-jira.ts` (the Jira mirror).
- The export tooling is not in the repo (it drives a signed-in browser): `~/hobby/.agent-scratch/trackers/bin/cf-export.ts` (Confluence, bulk REST with the session cookie read over CDP into memory) and `jira-export.ts` (raw Jira REST). The importer reads the same directory layout either way: `pages/<id>.json`, `templates/<SPACE>.json`, `users/`, `comments/`, `views/`, `binaries/index.json`, `spaces.json`, `meta.json`. The exports used for seeding other servers are in `~/hobby/fhir-community-search/exports/` (see its README): the Confluence database and its `export-port` output, and the Jira history export (`jira/export-history.ts`, `jira/merge-exports.ts` in that repo).

## Creating child pages from templates

In the editor, **Insert → Template link** lets an author choose the space, template and parent page, then set a label and optional title suggestion. The result is an ordinary Markdown link to `/pages/new`. Opening it expands `@currentDate`, `@spaceKey` and `@spaceName`. The title stays editable. Creating the draft records a reference to the parent and the version of the template used.

In the seven-space rehearsal export, 42 of 184 creation buttons named a template ID present in their own space. These yielded 28 links on 27 pages after collapsing 11 repeats and deferring three buttons to existing directory controls. The other 142 need more information. The converter records a loss for those, including blueprints without a direct match. Global labels on templates become Properties so new pages can appear in label-based lists.

To upgrade an existing local seed, pass `--refresh-template-links --dry-run` with the original export arguments. Review the counts before omitting `--dry-run`. This mode only updates previously imported pages and templates. It skips open drafts, local edits and content that differs from the previous conversion. Run `node scripts/check-template-links.cjs --imported` only against the disposable rehearsal instance on port 18879. It creates pages.

### Recovering inline images from a separate backup

The community SQLite export contains metadata. The public porter uses a separate reviewed image index. Without one, keep the existing link fallback. Keep all files in a private directory outside the web root.

```sh
work="$HOME/hobby/.agent-scratch/stoke-images"
mkdir -m 700 "$work"
db="$HOME/hobby/fhir-community-search/exports/confluence/data.db"
bun scripts/history-scope.ts "$db" "$work/public-page-ids.txt" > "$work/pages.json"
bun scripts/stage-confluence-images.ts "$db" "$work/pages.json" "$work/inventory"
# Copy matching backup files into $work/files under the exact keys in wanted.json
bun scripts/stage-confluence-images.ts "$db" "$work/pages.json" "$work/checked" "$work/files"
```

Supply one numeric Confluence ID per line in public-page-ids.txt from the reviewed demo inventory. The inventory pass checks space, page version, parent chain and withheld trees. It targets same-page inline images, including draw.io PNG previews, with an unambiguous filename and supported metadata. Other attachments and cross-page references are outside this inventory. No network calls are made.

Match the attachment and version in the backup to the key, for example `cf-att-56-v3` without an extension. Check the images visually for private content and metadata before copying approved entries from checked/pending-review.json into a separate reviewed.json array. The computed SHA-256 pins those local bytes. It cannot establish their original provenance. Set `STOKE_IMAGE_INDEX="$work/reviewed.json"` for the normal porter dry run and subsequent import. Inspect the import report. Each image becomes a version-specific Binary linked to its owner via securityContext. Both import paths validate the digest again at emission and batch up to five images at once. For non-public local fixtures only, the old binaries/index.json remains a fallback.

### Stage files from Confluence

Use the reviewed inventory above. The reader needs Node 24 or later, playwright-core and a signed-in Chrome session on the local debugging endpoint. It makes read-only requests for versioned Confluence attachments. Keep this workspace private.

```sh
umask 077
node scripts/fetch-confluence-files.cjs "$db" "$work/inventory" "$work/files"
bun scripts/stage-confluence-images.ts "$db" "$work/pages.json" "$work/checked-live" \
  "$work/files/wanted" "$work/files/sample"
```

The first command resumes from its file journal. It checks attachment ID, owner, version, size, type and download location against the snapshot. It stops on sign-in failures, rate limits and server challenges. Resolve the cause before resuming. The second command requires a new output directory. It verifies the image signatures and prepares two separate review queues.

- **Images** cover eligible same-page inline references. Review pending-review.json and the corresponding images before selecting entries for STOKE_IMAGE_INDEX.
- **Other files** sample up to eight owners per format for PDF, Word, Excel, PowerPoint and CSV. Review pending-downloads.json and the documents, including metadata, before selecting entries for STOKE_DOWNLOAD_INDEX. A file can contain sensitive information even when the parent page is public.

Pass only approved JSON arrays to the importer. The normal seed records each supplied index digest. Reviewed downloads become an inert Binary with a page security context and a DocumentReference in the page’s attachment list. The import verifies the content digest again before writing. Unsampled files and images without reviewed bytes retain their Confluence links when the export supplies an attachment. Staging never publishes files.
