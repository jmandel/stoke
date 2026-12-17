// The page language, documented once (docs/page-blocks.md): the in-app help page (/help/pages,
// src/blocks/HelpPage.tsx) and the agents' /llms-full.txt?section=pages-syntax are both generated
// from this registry, and the list kinds, fields, columns and property types come from the code
// that parses and runs them (LIST_KINDS, PROP_TYPES), so the docs cannot drift from the parser.
// syntax.test.ts checks that every list kind and property type appears in both.
import { LIST_KINDS, joinFields } from "./resolve";
import { PROP_TYPES, type PropType } from "./properties";
import { EMBED_KINDS, MAX_COUNTED, MAX_COUNTS, MAX_EMBEDS, MAX_ROWS, MAX_TRANSCLUSIONS, PAGE_SIZE, type EmbedKind } from "./model";
import { FIELDS as ISSUE_FIELDS } from "../querySuggest";
import { DATE_WINDOWS } from "../query";

export interface SyntaxItem {
  /** Anchor on the help page (also the editor hints' link target). */
  id: string;
  title: string;
  /** Plain-language explanation (readers and writers). */
  text: string;
  /** "You type": Markdown, rendered by the real renderer as "readers see". */
  example?: string;
  /** How it is stored and searched in FHIR (shown with FHIR details on, and always to agents). */
  fhir?: string;
}
export interface SyntaxSection { id: string; title: string; items: SyntaxItem[] }

export const PROP_TYPE_TEXT: Record<PropType, string> = {
  text: "any text (the default: a key without a declaration is text)",
  choice: "one of the listed options: `choice: A | B | C`",
  status: "like choice, shown as a status label: `status: Proposed | Scheduled`",
  date: "a day: 2027-01-05 (or Jan 5, 2027)",
  "date-time": "a day and a time with its zone: 2027-01-05 11:00 ET; `; within 2026-12-08 – 2026-12-18` adds a window",
  people: "@logins or names of accounts, separated by commas",
  link: "a URL, or [label](URL)",
  number: "a number",
};

export const KIND_TEXT: Record<EmbedKind, string> = {
  issues: "issues (the issue query language, as in Search: tracker, responsible, status… and each tracker's own fields, such as specification; their names are also columns)",
  pages: "published wiki pages; any other field or column is a page property",
  actions: "action items: the checklist lines that name a person, on published pages",
  responses: "form responses; any other field or column is a question's text",
  forms: "forms",
  people: "accounts",
};

const fieldList = (k: EmbedKind) => (k === "issues" ? ISSUE_FIELDS.map((f) => f.name) : LIST_KINDS[k].fields.map((f) => f.name)).join(", ");
const columnList = (k: EmbedKind) => LIST_KINDS[k].columns.map((c) => c.id).join(", ");
/** The date fields of a kind: the ones compared with >= (they take time windows). */
export const dateFields = (k: EmbedKind) => (k === "issues" ? ISSUE_FIELDS : LIST_KINDS[k].fields).filter((f) => f.ops.includes(">=")).map((f) => f.name);

export const SYNTAX: SyntaxSection[] = [
  {
    id: "lists", title: "Live lists",
    items: [
      {
        id: "lists-block", title: "A list block",
        text: `A code block named after a kind shows a live list. The body is a query: clauses joined with AND, OR and NOT, one per line or on one line (lines are joined with AND), an optional ORDER BY line, an optional \`show\` line naming the columns, and an optional \`limit N\` line. A list shows its first ${PAGE_SIZE} rows, then "Show ${PAGE_SIZE} more" and how many more there are; \`limit N\` makes that page N rows (\`limit 5\` for a short side list). Every list can be sorted by clicking a column, filtered when it has many rows, and exported as CSV (all its rows). It updates when what it shows changes. A page shows at most ${MAX_EMBEDS} lists, each reading at most ${MAX_ROWS} rows.`,
        example: "```issues\ntracker = FHIR AND space = FHIRI AND done = false\nORDER BY key\nshow key, summary, assignee, status\n```",
        fhir: "Each list is compiled to one FHIR search (the header shows it): clauses joined by AND at the top level that have a search parameter narrow the search; the whole query is then checked on each row. Issues compile to Task searches as in Search.",
      },
      {
        id: "lists-saved", title: "Following a saved issue view",
        text: "In an issues block, use one line `follow Basic/<id>` to use the owner's latest query and columns. Extra conditions narrow the results. A local `show` or `ORDER BY` overrides that part of the view. Copy the expression into the page for independent live results. Both evaluate currentUser() for the reader. To capture the exact versions discussed, select issues in the workbench and paste Copy snapshot into the page.",
        fhir: "Use the Basic id from /issues?view=<id>. $render returns the versioned view reference and effectiveQuery. A retired or missing view yields an error. A fixed Markdown table can link to /browse/<key>?revision=Task/<id>/_history/<version>.",
      },
      {
        id: "lists-action-reports", title: "Action reports",
        text: "Use pageid with the exact page ID to follow the original checklist even if the page moves. Use branch with a page ID to include the page and its descendants. A label matches an entire value in the source page’s comma-separated Labels property. Use IN to match any listed label. An action needs an owner or the explicit Unassigned marker.",
        example: "```actions\nbranch = \"cf-66921404\"\nlabel IN (\"meeting-notes\", \"weekly\")\ndone = false\nORDER BY due ASC\nlimit 20\n```",
        fhir: "Composition searches follow parent-page, then use _id for branch membership. Branches over 100 pages or 12 levels need a smaller selection.",
      },
      {
        id: "lists-windows", title: "Time windows",
        text: [
          `A date field compared with a window keeps a list to recent (or coming) things: \`updated > -30d\` is changed in the last 30 days, \`created > -7d\` made in the last week, \`due < 14d\` due within two weeks. A window is a number and a unit: h (hours), d (days), w (weeks), m (months of 30 days), y (years of 365 days); a minus sign is the past, none the future. \`today\` and a date (2026-01-31) work too, compared by day. Windows: ${DATE_WINDOWS.map(([w, h]) => `\`${w}\` (${h})`).join(", ")}.`,
          `Date fields: ${EMBED_KINDS.map((k) => `${k}: ${dateFields(k).join(", ")}`).filter((x) => !x.endsWith(": ")).join("; ")}; on pages, any date property too (\`Kickoff > -7d\`).`,
        ].join("\n"),
        example: "```pages\nin this space AND updated > -30d\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 10\n```",
        fhir: "The window becomes a day when the list runs and a date search with a prefix: pages updated > -30d is Composition?date=gt<day 30 days ago>; issues: modified (updated), authored-on (created), period (resolved), due; responses: authored; forms: _lastUpdated.",
      },
      {
        id: "lists-kinds", title: "Kinds, fields and columns",
        text: EMBED_KINDS.map((k) => `\`${k}\`: ${KIND_TEXT[k]}. Fields: ${fieldList(k)}. Columns: ${columnList(k)}.`).join("\n"),
      },
      {
        id: "lists-counts", title: "Counting what points at each row",
        text: [
          `A column \`count(<kind> where <query>)\` on the \`show\` line shows, for each row, how many of that kind match the query. In the query, \`row\` is the row itself and \`row.<field>\` something the row names: its space, its parent page, a person. \`as Name\` names the column; without it the column is named after the kind (Responses). Counts sort like any column and are in the CSV. At most ${MAX_COUNTS} count columns per list, each counting at most ${MAX_COUNTED}.`,
          `What a row names: ${EMBED_KINDS.map((k) => `${k}: \`row\` (the ${LIST_KINDS[k].noun}), ${LIST_KINDS[k].row.refs.map((r) => `\`row.${r.name}\` (${r.type})`).join(", ")}`).join("; ")}.`,
          `What a count can compare with the row (field = row…, or !=): ${EMBED_KINDS.map((k) => `${k}: ${joinFields(k).map((f) => `${f.name} (${f.type})`).join(", ")}`).join("; ")}. The two sides must be the same type: \`space = row.space\`, \`author = row.Leads\`, \`form = row\` on a forms list, \`links = row\` (pages that link to or show the row's page). Comments are not a list kind, so they cannot be counted.`,
        ].join("\n"),
        example: "```pages\nfrom template \"Track page\"\nshow title, Leads, count(responses where space = row.space) as Sign-ups\n```",
        fhir: "One search per count column for the whole list, never one per row: the row clause is given every row's values at once, only the elements the check needs are read, and the results are grouped by row. Sign-ups per track page: QuestionnaireResponse?subject=Composition/<a>,Composition/<b>,…&_elements=questionnaire,subject,author,status,authored (a sign-up's subject is its track page). Open issues per space: Task?space=Group/<a>,Group/<b>&…&_elements=extension,owner,requester (an issue's space is its issue-space extension). Pages linking to each row: Composition?link-target=Composition/<a>,Composition/<b>.",
      },
      {
        id: "lists-scopes", title: "Page-relative scopes",
        text: "`under this page` (its child pages), `in this space` (the page's space), `from template \"Name\"` (pages made from a template). Forms and templates are named by title; the page remembers which one you meant, so a rename does not break the list. `me` is whoever is looking.",
        example: "```pages\nfrom template \"Track page\"\nshow title, Leads, Kickoff\n```",
        fhir: "pages: Composition?type=…|wiki-page&status=final,amended plus subject=Group/<space>, parent-page=Composition/<id>, from-template:below=Composition/<template>/_history/, property=<base>/property/<key>|<value>.",
      },
      {
        id: "lists-actions", title: "Action items across pages",
        text: "An `actions` list gathers checklist lines that name a person, from every published page it selects: open items for someone, everything in a space, or what is still open from earlier minutes.",
        example: "```actions\nowner = me AND done = false\nORDER BY due\n```",
        fhir: "Composition?action-owner-done=<base>/Practitioner/<id>|false (owner and state of the same item), action-owner, action-done; rows are the matching action-item extensions of each page.",
      },
    ],
  },
  {
    id: "properties", title: "Page properties",
    items: [
      {
        id: "properties-lines", title: "Key: value lines",
        text: "Any page can have a `## Properties` section of `- Key: value` lines, with any keys. They show as labelled rows at the top of the page, and any `pages` list can use them as columns or in its query (`Status = Scheduled`). Without a declaration a property is plain text.",
        example: "## Properties\n\n- Status: Scheduled\n- Kickoff: 2027-01-05 11:00 ET\n- Leads: @jmandel",
        fhir: "Each line is stamped by the proxy as a page-property extension on the Composition (key, label, type, text, typed value, index); Composition?property=<base>/property/status|scheduled finds pages by one (values lower case, words joined by hyphens; people by Practitioner id; dates as YYYY-MM-DD).",
      },
      {
        id: "properties-declare", title: "Declaring keys in a template",
        text: `A template may declare the keys its pages should have, with a type in the hint after each key. The editor then completes the keys and their values on pages made from it, says "did you mean Kickoff?" for a misspelt key, and marks a value that does not fit (it is kept as written, never dropped). Types: ${PROP_TYPES.join(", ")}.\n${PROP_TYPES.map((t) => `\`${t}\`: ${PROP_TYPE_TEXT[t]}`).join("\n")}`,
        example: "## Properties\n\n- Type: <!-- choice: Test an IG | Education -->\n- Kickoff: <!-- date-time; within 2026-12-08 – 2026-12-18 -->\n- Leads: <!-- people -->",
      },
    ],
  },
  {
    id: "reuse", title: "Reusing text",
    items: [
      {
        id: "reuse-transclude", title: "Show a section of another page",
        text: `\`![[Page]]\` or \`![[Page#Section]]\` on a line of its own shows that page's published text (or one of its \`##\` sections) inline, with a "From …" link; it changes when that page is published. \`[[Page]]\` is a link. Typing \`[[\` suggests page titles, and \`#\` their sections. A missing page or section shows as "Missing: …". Renaming a page offers to rewrite the references to it. At most ${MAX_TRANSCLUSIONS} per page.`,
        example: "![[Antitrust statement]]\n\nSee [[Antitrust statement#Scope]].",
        fhir: "On write the proxy records each reference as an issue-link extension (type transcludes or links to, target Composition/<id>, text = the reference as written), so the id wins over the title after a rename; Composition?link-target=Composition/<id> finds the pages that refer to a page.",
      },
    ],
  },
  {
    id: "examples", title: "Pasting into a page",
    items: [
      {
        id: "examples-code", title: "JSON and Markdown",
        text: "In Write, paste a JSON object or array to create a code block. Paste Markdown headings, lists or tables to edit them directly. Choose Insert → Code, JSON or Markdown to validate and format JSON, or to show literal Markdown examples. In Source, paste inserts plain text. Use a longer outer fence when a sample contains its own backticks.",
        example: '```json\n{"value": 1.00, "unit": "mg"}\n```',
      },
      {
        id: "examples-table", title: "Spreadsheet ranges",
        text: "Paste a rectangle into a cell to fill the table. Confirm before replacing existing content. Tab moves across a row and creates a row at the end. Enter moves down. Escape returns to the page. Pasting nested tables produces linked tables below the parent.",
      },
    ],
  },
  {
    id: "actions", title: "Action items",
    items: [
      {
        id: "actions-cells", title: "Checkboxes in a table",
        text: "Select a cell and choose Checkbox. Shift+Enter starts another line in the cell. Use [ ] for open and [x] for done at the start of a cell or after <br>. Mention a person to assign the item. The same action appears in their Inbox. Give each assignment distinct text so it can be ticked from the published page.",
        example: "| Topic | Follow-up |\n| --- | --- |\n| Minutes | [ ] @anne Post the notes by 2027-01-07<br>[x] Book room |",
      },
      {
        id: "actions-lines", title: "Checklist lines that name a person",
        text: "A checklist line that names someone is an action item: the first @person is the owner, \"by <date>\" the due date. It shows in that person's Inbox (\"Action items\", grouped by page, oldest due first) and in `actions` lists. The line in the page is the only record: tick the box in the editor, or in the page itself (one click: it edits that line of the page, in its history). Lines without a person stay plain checkboxes.",
        example: "- [ ] @anne Draft the new charter by 2027-01-07\n- [x] @bob Book the room\n- [ ] Bring snacks",
        fhir: "The proxy derives an action-item extension per line on every write (id, text, owner, due, done; the id stays the same when the line is edited). Search: Composition?action-owner-done=<base>/Practitioner/<id>|false. To change one, change the line: POST Composition/<id>/$tick {item, done} edits it for you.",
      },
    ],
  },
  {
    id: "prose", title: "Prose",
    items: [
      { id: "prose-callouts", title: "Callouts", text: "A quote starting with [!NOTE] or [!WARNING] is a callout. NOTE, TIP and IMPORTANT look plain; WARNING and CAUTION are marked ⚠.", example: "> [!NOTE]\n> Track leads: post your kickoff call here.\n\n> [!WARNING]\n> Never put credentials on a page." },
      {
        id: "prose-aside", title: "A side column: {aside}",
        text: [
          "Type `{aside}` at the end of a `##` heading (`## Co-Chairs {aside}`) to put that section in the page's side column. Sections without it, and the text before the first `##`, are the main column. Both keep the order you wrote them in.",
          "Readers see, on a wide screen, the main column with the side column beside it on the right (a page with a side column has no outline); on a phone, the side column's sections after all the main ones, in their order. Another Markdown viewer shows the sections one after another, with `{aside}` as part of the heading.",
          "Limits: it is one marker on whole `##` sections. There are no grids, widths or more columns, no columns inside a section, and nothing nests; a `###` heading belongs to its `##` section. The section's name (for `[[Page#Co-Chairs]]` and the outline) is the heading without `{aside}`.",
          "In the editor, typing ` {` at the end of a `##` heading offers `{aside}`, and the Side column button (Ctrl+Alt+A, ⌘⌥A on a Mac) puts the section the cursor is in into the side column or back.",
          "Worked example: the FHIR-I work group's home page, ported from Confluence, where the co-chairs, forums and recently updated pages sit beside the mission and call information.",
        ].join("\n"),
        example: "This is the space for the FHIR Infrastructure work group.\n\n## Mission\n\nThe FHIR Core Work Group is responsible for the core components of the FHIR specification.\n\n## Call Info\n\nZoom meeting id: 8583747934\n\n## Co-Chairs {aside}\n\n@jmandel\n\n## Recently updated {aside}\n\n```pages\nin this space AND updated > -30d\nORDER BY updated DESC\nshow title, updated by, updated\nlimit 10\n```",
        fhir: "A normal Composition.section whose title is the heading without the marker, with the extension <base>/StructureDefinition/section-display valueCode `aside`; the Markdown is in section-markdown as for any section. Markdown and sections round-trip it. Clients that do not know it show the section in order.",
      },
      {
        id: "prose-links", title: "Links, and what \"external\" means",
        text: [
          "`[text](https://…)` is a link; a bare URL is one too. A link that leaves Stoke shows a small arrow after its text (external). A link into the HL7 sites pages and issues were copied from (confluence.hl7.org, wiki.hl7.org, jira.hl7.org) also shows that site's name in a small box: it goes to the original, not to the copy here, because what it points at was not brought over (a page outside the port, a saved Jira filter, an attachment, the old wiki).",
          "Links to pages and issues that are here point here: when pages are ported from Confluence or issues mirrored from Jira, a link to a ported page becomes `[[Page]]` and a link to a mirrored issue its key (FHIR-123).",
        ].join("\n"),
        example: "See [the FHIR wiki](https://wiki.hl7.org/FHIR) and [the FHIR specification](https://hl7.org/fhir).",
      },
      { id: "prose-outline", title: "Outline", text: "A page with three or more `##` sections gets an outline in the right margin on wide screens. Nothing to type." },
      { id: "prose-motion", title: "Motion",
        text: "Give each motion a unique id and one or more text lines. Record the outcome explicitly (Proposed, Carried, Failed, Deferred or Withdrawn). Optional tally counts are for, against and abstaining. Keep withdrawn keys out of issues. Recording a motion leaves issues unchanged.",
        example: "```motion\nid example-1\noutcome Proposed\ntext Motion wording\n```",
      },
      { id: "prose-attendance", title: "Attendance",
        text: "Insert Attendance on any page. In an attendance fence, the first row holds quorum, decision (unrecorded, met or unmet), rule and note. Each later row holds role (chair, cochair, member, exofficio or guest), name, attendance (unmarked, present, partial, regrets or absent) and notes. Use a backslash to escape a pipe or another backslash. Quorum is recorded manually.",
        example: "```attendance\nquorum | unrecorded | |\nmember | Participant name | unmarked |\n```",
        fhir: "Stored as Markdown in the versioned Composition. Names are snapshots. These rows never assign tasks. Standard minutes reuse a single prior roster without guests and reset marks, notes and the quorum decision." },
      { id:"prose-form", title:"Embedded form response",
        text:"Choose Insert → Add a form → Fill out a collection to submit to an existing collection from this page. For one document on a published page, choose Use a form → Fill out now. Submissions save immediately, even if you discard the page draft. Home page readers can see shared answers. Only the author and collection managers can see private answers, so the picker inserts a collection link for those. Choose Show a response to reuse an existing shared answer.",
        example:'```page-form\n{"response":"QuestionnaireResponse/response-id","view":"answer"}\n```',
        fhir:"The Composition embeds a Basic collection or a QuestionnaireResponse. Access follows the collection’s home page. Each response keeps the exact template version it used." },
      { id:"prose-collection", title:"Form collections",
        text:"Choose Insert → Add a form → Show an existing collection to display a button, inline form, table, list or history from another page. Use a form → Collect responses starts a separate collection on this published page. Reusing a template alone does not share submissions.",
        example:'```page-form\n{"collection":"Basic/collection-id","view":"table","columns":["topic"]}\n```',
        fhir:"Read Basic/<id> and follow QuestionnaireResponse?collection=Basic/<id>&status=completed,amended through all pages. Columns use question linkIds. For submission and visibility rules see /llms-full.txt?section=forms." },
      { id:"prose-quarters",title:"Working group meeting attendance",
        text:"Insert → Attendance → Working group meeting lets you select the group’s schedule or create one. Show the whole meeting by giving the Questionnaire ID alone. Add a session ID to show one quarter. The view stays live after publication.",
        example:"```quarters\nwgm-example 2028-01-11-q2\n```",
        fhir:"A group schedule is a Questionnaire. Each attendee has an independent QuestionnaireResponse with a Practitioner subject. Split attendance can be marked partial on several groups’ rolls." },
      { id: "prose-mentions", title: "Mentions", text: "@login names a person, shown with their avatar and name; a published page that mentions someone shows in their Inbox under Mentions.", example: "Thanks @jmandel for the notes.", fhir: "Stamped as page-mention extensions; Composition?mentioned=Practitioner/<id>&status=final,amended." },
      { id: "prose-templates", title: "Templates and hints", text: "A template is a page that new pages start from (a copy). `<!-- … -->` is a hint: kept in the text, never shown to readers. In a template's Properties section the hint after a key is its type." },
    ],
  },
];

/** The agents' section (/llms-full.txt?section=pages-syntax): the same registry, in agent terms. */
export function llmsPagesSyntax(f: string): string {
  const items = SYNTAX.flatMap((s) => [`## ${s.title}`, ...s.items.flatMap((i) => [
    `### ${i.title}`, i.text, ...(i.example ? ["Markdown:", i.example.split("\n").map((l) => `    ${l}`).join("\n")] : []), ...(i.fhir ? [`FHIR: ${i.fhir}`] : []),
  ])]);
  return [
    "Wiki pages are Markdown (one text per page, sections at ##). Everything below is plain text in a section's Markdown; the proxy derives what is searchable on each write. Never write the derived extensions yourself: they are replaced on every write. Below, <base> is the canonical base https://stoke.exe.xyz/fhir (search tokens use absolute systems, as Coding.system must be absolute).",
    ...items,
    "## Rendering and editing as an agent",
    `- Resolved content without reimplementing the language: GET or POST ${f}/Composition/<id>/$render (add ?draft=true for the draft). Answers a Parameters: one \`embed\` per list (kind, query, each FHIR search run, total, truncated, pageSize (the rows readers see before "Show more"), columns, and every row read with its cells) and one \`transclusion\` per ![[…]] (ref, target, markdown, or missing).`,
    `- Properties, action items and mentions are also on the Composition as extensions (page-property, action-item, page-mention) and searchable: Composition?property=<base>/property/<key>|<value>, Composition?action-owner-done=<base>/Practitioner/<id>|false, Composition?mentioned=Practitioner/<id>.`,
    `- To change a page, edit its draft (Composition/<page id>-draft) with a JSON Patch that tests the old text, or a PUT with If-Match, then publish after the person confirms (section pages). To tick one action item without touching anything else: POST ${f}/Composition/<id>/$tick with {"resourceType":"Parameters","parameter":[{"name":"item","valueString":"<action-item id>"},{"name":"done","valueBoolean":true}]}.`,
    `- Renames: POST ${f}/Composition/<template id>/$rename with property and to renames a declared key on the template and every page made from it; POST ${f}/Composition/<page id>/$rename with title (the old title) rewrites [[…]] references to the page's current title. One transaction each.`,
    "## Worked example",
    "A minutes page that rolls up open decisions, carries forward open action items and reuses the antitrust statement:",
    ["## Properties", "", "- Date: 2027-01-12", "- Chair: @jmandel", "", "![[Antitrust statement]]", "", "## Triaged issues", "", "```issues", "tracker = FHIR AND space = FHIRI AND status = Triaged", "show key, summary, assignee", "```", "", "## Carried forward", "", "```actions", "space = this space AND done = false", "ORDER BY due", "```", "", "## Actions", "", "- [ ] @lloydbot Post the test data by 2027-01-15"].map((l) => `    ${l}`).join("\n"),
    `Then GET ${f}/Composition/<id>/$render shows each list's rows; the new action item is on the page as an action-item extension and in lloydbot's Inbox.`,
  ].join("\n");
}
