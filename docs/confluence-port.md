# Confluence conversion reference

Use the [archive and import guide](confluence-history.md) to collect, review and import content. The converter in `src/port/confluence.ts` translates storage XHTML to Markdown, properties and a list of fidelity notes. The importer in `scripts/port-confluence.ts` writes those results to HAPI.

Grades: **exact** (same content, same function), **approximate** (content kept, form or behaviour changes), **lossy** (content or function partly lost), **dropped** (removed, with a note). A page's grade is the worst grade among its notes. Dropped navigation that Stoke provides itself (`pagetreesearch`, `livesearch`, `contributors`, `page-info`, `listlabels`, `anchor`) counts as approximate at page level. Any other drop counts as lossy.

## Structure

| Confluence | Stoke | Grade |
|---|---|---|
| Space shortcuts (the sidebar's links above the page tree) | `space-shortcut` extensions on the Group (title, url, in order), shown in the Pages-mode sidebar under the space, above its page tree. Pinned pages link to the ported page (`/pages/cf-<id>`, the home to `/s/<KEY>`), spaces to the ported space, the rest as written. They are not content: the export reads them from Confluence's space IA plugin (`/rest/ia/1.0/link?spaceKey=`, with `/rest/ia/1.0/space?spaceKey=` as a fallback shape) into `shortcuts/<SPACE>.json`; `shortcutsFromExport` reads either. **The Dec 12 export has none** (the fetch was added afterwards and has not run: confluence.hl7.org answers scripted requests with a WAF page), so ported spaces show no shortcuts until a re-export; without the file a re-port leaves a space's shortcuts as they are. | exact (once exported) |
| Space | Group `cf-<key>`. A tracker and a space can share a key such as FHIR. | exact |
| Page | Composition `cf-<pageId>`, title unchanged, `date` = last edit | exact |
| Space home page | the page with category `home` | exact |
| Page tree (ancestors, position) | `parent-page` = the nearest imported ancestor; `page-order` = Confluence position when set (otherwise sort by title) | exact |
| Template (space templates, blueprints) | wiki template `cf-tpl-<templateId>`; placeholders become hints (`<!-- … -->`); `details` rows with empty values become declared keys | approximate: template variables (`<at:var>`) become hints, and Confluence does not record which template a page came from, so `from-template` stays empty |
| Labels | state labels become properties (`fhir-ig-proposal-approved` → `Status: Approved`); every other label goes into a `Labels: a, b` property that lists can test with `Labels ~ "x"` | approximate |
| Creator, last editor | Practitioners `cf-<username>` (inactive, `import-source` note "Imported Confluence account (no sign-in)"), or an existing account with the same Confluence user key. A reviewed binding can supply the exact account. They are listed in `Composition.author`. The last editor is also the page's attester at the last edit (`Composition.date` = `attester.time` = `version.when`), so the page says "Published by Lloyd McKenzie · Oct 29, 2026" and `pages` lists' `updated` and `updated by` show the Confluence edit, not the import. (The first port wrote the importer at the import date.) A re-port tells a page published in Stoke from a ported one by the attester's time: a ported page's equals its `import-source` last-edited. Profile pictures (`avatars/index.json`, fetched by the export for people who set one; none in the Dec 12 export) become the imported account's photo, `Binary/cf-avatar-<id>`; the image sweeper counts Practitioners' references. | approximate |
| Version history | The Composition records the current import. [Source history](confluence-history.md) adds recovered Markdown snapshots as DocumentReferences for reading and comparison. | Gaps keep the original version numbers. |
| Comments | Communication `cf-c-<id>` on the page with sender, date and Markdown. Replies use `inResponseTo`. Inline selections retain their original quote, source URI and resolution state. | approximate |
| Attachments | images (png, jpeg, gif, webp, ≤ 5 MB, referenced by the page) become Binary `cf-att-<id>`; every other file is a link to its Confluence download URL | approximate (images) / lossy (files: the links die with Confluence) |

## Content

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
| Images and downloads | Approved files use Binary resources. Downloads also have a DocumentReference. Other files retain source links where possible. | approximate |
| Emoticons | the emoji | exact |
| Date chips (`<time>`) | the ISO date as text | approximate |
| `ac:placeholder` | a hint in templates, nothing in pages (Confluence hides them when viewing) | exact |
| ADF panels and decision lists | typed panels (info, note, tip, warning, error, success) callouts, untyped ones their content inline; "**Decision:**" list items | exact / approximate |

## Macros

| Macro | Stoke | Grade |
|---|---|---|
| `jira`, one issue | A mirrored issue (its project is a mirrored tracker, `scripts/mirror-jira.ts`): the bare key `FHIR-52952`, which Stoke shows as a live chip with the summary and status, as the macro does in Confluence. An issue Stoke does not have: `[FHIR-52952](https://jira.hl7.org/browse/FHIR-52952)` (summary and status are not in the storage format). | exact (mirrored) / approximate |
| `jira`, JQL table | An `issues` list, when the JQL translates against the mirrored trackers (`src/port/jql.ts`): project → tracker, issuetype → type, status, resolution (Unresolved → `resolution IS EMPTY`), priority, assignee and reporter (mirrored accounts), key, labels, summary/description ~, dates, and the HL7 custom fields by name or id ("Work Group"/cf[11400] → workgroup, Specification/cf[11302], Grouping/cf[11402], "Related Page(s)"/cf[11301], "Raised in Version"…; a value written "Name [code]" matches its code); `filter = N` when the export has that saved filter's JQL; `ORDER BY` fields Stoke has; `columns` → `show`. Otherwise a link to the Jira search with the reason in italics. | exact / approximate (a Jira-only sort or column dropped) / lossy (not translated) |
| `details` | `## Properties` lines (keys cleaned: whitespace, colons, at most 60 characters; duplicates numbered). A row too rich for one line (several paragraphs, a table) stays in the page as the key in bold followed by its blocks. `hidden=true` properties now show in the header. | exact (4) / approximate (26) |
| `detailssummary` | a `pages` list: `parent = currentContent()` → `under this page`, `space = currentSpace()` → `in this space`, `label = "x"` → `Labels ~ "x"`, `headings` → the `show` columns, `sortBy` → `ORDER BY` | exact |
| `children` | ` ```pages under this page / under "Title"``` `; `sort` → `ORDER BY` | exact; approximate with `all`/`depth` (direct children only) |
| `pagetree` | a `pages` list of the root's children (the sidebar has the tree) | approximate |
| `contentbylabel` | a `pages` list with `Labels ~` clauses | exact / approximate (CQL date clauses dropped) |
| `recently-updated` | ` ```pages in this space AND updated > -30d ORDER BY updated DESC show title, updated by, updated limit <max>``` `: the pages edited in the last 30 days, newest first (sorted by the server on `Composition.date`), each with its last editor and when, `max` rows at a time (default 10) with "Show 10 more". Confluence's macro has no time parameter, so the 30-day window is Stoke's (Josh: the whole space's history was too much). `spaces` and `labels` carried over. Comments, blog posts and the space description in `types`, and `author`, are not (pages only). | exact / approximate |
| `tasks-report-macro` | an `actions` list (`in this space`, `done = false`); its label filter cannot apply to action items | approximate |
| `include` | `![[Title]]` | exact; lossy when the target is not ported (a link) |
| `excerpt-include` / `excerpt` | `![[Title]]` (the whole page, not just its excerpt); `excerpt` unwraps | approximate / exact |
| `info`, `tip`, `note`, `warning` | `> [!NOTE]`, `[!TIP]`, `[!WARNING]`, `[!CAUTION]` (title in bold) | exact |
| `panel` | its title as a bold line, then its content, inline: a panel only groups, so it is not a quote (nested panels made nested quote bars); the box is not drawn | approximate |
| `toc` | dropped: the automatic outline | approximate |
| task lists (`ac:task-list`) | checklist lines and action items | exact |
| mentions (`ri:user`) | `@handle`, shown as the person's avatar and name | exact |
| `profile` (a person card, e.g. a work group's co-chairs) | `@handle` on its own line, shown as avatar and name; text after it ("(interim)") stays | approximate |
| `status`, `status-handy` | the text in bold (a property value when inside `details`) | approximate |
| `expand`, `cloak` | shown open, title in bold | approximate |
| Layouts, `section`/`column` | Stoke's side column (`## Title {aside}`, docs/page-blocks.md): the wider column stays in the page (the right of `two_left_sidebar`, the widest `column` by its width, else the first), the other becomes `{aside}` sections, written after the rest of the page so later text never falls into them. An aside column without a leading section heading gets one: its first bold line or panel title, else "More". Three columns: the first stays, the others go aside. Linear: equal columns holding only buttons, links, images or panels (decoration), a single filled column, a layout in a table cell or inside another. In the 1,753-page export: 28 pages exact (two columns), 7 approximate (three columns), 6 decorative (linear), 32 pages with `{aside}` sections. | exact (two columns) / approximate |
| `html`, `iframe`, `widget`, `style` | dropped with a note (a CSS-only `html` block is approximate; a widget keeps its URL as text) | dropped |
| `view-file` (PDF, PPTX, XLSX, TXT) | "Attachment: [name](Confluence download URL)" | approximate |
| `attachments`, `gallery` | a list of the page's files with sizes; images | approximate |
| `drawio`, `gliffy` | the preview PNG as an image (47); without a preview, a link (14) | approximate / lossy |
| `vote` (survey plugin) | Results are not in the storage format, but the rendered view (`body.view`, one request per vote page) has counts, voters' usernames and comments. A vote becomes a results table, or one line per choice inside a table cell (e-vote pages put each vote in a cell): "affirmative: 10 (David Pyke, …)". Emails in the plugin's mailto links are not read. | approximate (a snapshot; voting is closed) |
| `create-from-template` | direct same-space template IDs become links under the source page. Repeated targets share one action. The Connectathon 44 and IG directories provide their own controls | exact for direct links, approximate for repeats, lossy for unresolved targets |
| HL7 request forms (`stu-publication-request`, `out-of-cycle-ballot-request`, `stu-extension-request`, `errata-request`, …) and ConfiForms (`confiform*`) | dropped, with "*(Form … was not ported: it needs a Stoke form.)*". Their bodies are field definitions, rules and email templates that Confluence never shows, so keeping them (the first version did) printed the plumbing. | dropped |
| `table-filter`, `table-plus`, `div`, `roundrect`, `auibutton`, sliders, tabs | contents kept, controls and styling dropped; buttons become links | approximate |
| `contributors`, `page-info`, `listlabels`, `livesearch`, `pagetreesearch`, `blog-posts`, `calendar`, `chart`, `sql`, … | dropped, each with the reason | dropped |
| Any other macro | its body kept, or dropped if it has none | lossy / dropped |

## Links

A link in ported content points inside Stoke whenever Stoke holds its target; otherwise it stays an ordinary link out. One set of rules (`src/port/links.ts`) serves the converter (`<a href>`, `ri:url`, `ac:link`), the Jira mirror's text (`src/port/jira.ts`) and the in-place migrations.

| Link | Becomes |
|---|---|
| A Confluence page: `/display/<SPACE>/<Title>`, `/pages/viewpage.action?pageId=N` (or `spaceKey=&title=`), `/spaces/<KEY>/pages/<id>/<slug>`, `/x/<tinyid>` (the id's bytes, little-endian, URL-safe base64), `ri:page` | `[[Title]]` when the page is ported here and `[[Title]]` reaches it (the same space, or a title no other page has), else `[label](/pages/cf-<id>)`. A Confluence anchor (`Title-SectionHeading`) becomes `[[Title#Section]]` when it matches one of the page's `##` sections. |
| A Jira issue: `/browse/KEY`, `/projects/<P>/issues/KEY` | The key, a live chip, when the issue is mirrored; a link with its own words keeps them: "this one (FHIR-123)". |
| A Jira project or tracker | Opens the corresponding Stoke tracker when it exists. |
| A direct Jira search or a saved filter from the public export | Opens a bookmarkable Stoke issue search. The importer expands the filter at import time and resolves work groups against their official homes. If a sort field is unavailable the results explain why ordering can differ. |
| Missing or restricted filters, unsupported search criteria, external tools and other unresolved links | Keep the original URL. |

The browser marks off-site HTTP and HTTPS links with an arrow and names the destination host on hover and in the accessible description. This applies to both rendered Markdown and application links. See [the import step](engine-preview-reset.md#jira-search-links).

## Creating child pages from templates

In the editor, **Insert → Template link** lets an author choose the space, template and parent page, then set a label and optional title suggestion. The result is an ordinary Markdown link to `/pages/new`. Opening it expands `@currentDate`, `@spaceKey` and `@spaceName`. The title stays editable. Creating the draft records a reference to the parent and the version of the template used.
