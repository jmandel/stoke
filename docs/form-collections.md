# One model for forms on Stoke pages

See [Finding imported collections](imported-collections.md) for historical sign-ups, catalogs, meeting topics and other read-only forms.

**Preview behavior and acceptance criteria · December 17, 2026**

**When the entire page is a document**, use a [structured page](structured-pages.md). A publication request, project scope statement or Connectathon track gets a page URL, shared draft, version history and structured answers. Open **Forms → Structured pages** to find these documents. The steps below cover forms placed inside ordinary pages.

**Start an embedded shared document** with **Insert → Add a form → Use a form**. Pick a template, answer as much as you know and choose **Save and insert**. The next person can use **Edit form** in page view. Each save updates the same record across all placements. Editors review conflicting changes before retrying. Other readers see saved versions, with no live typing or cursors inside form fields.

**Saving shares answers immediately.** Public page forms are readable by anyone, even before first publication. Discarding a wiki draft removes its placement and leaves the response intact. The original page determines editing access. Shared editing in the preview is available to signed-in editors on public pages.

Choose **Shared register** for a list of editable documents, such as agenda topics. Choose **Individual submissions** when the organizer needs a formal handoff, required answers or private responses.

This model covers ordinary wiki forms, including imported ConfiForms. Ballots, attendance, issue transitions, issue creation and dedicated event registration keep their existing rules. A generic form embed must never bypass those rules. See [current page behavior](page-blocks.md#embedded-form-responses) and [historical replay](confiforms-replay.md).

## What belongs to what

| Concept | Representation | Relationships |
|---|---|---|
| Form template | Versioned R4 `Questionnaire` | One version can be used by 0..* collections. |
| Collection | Stoke profile of R4 `Basic` | Exactly 1 collection page in the owning space and 1 current template version. Owns 0..* responses. |
| Response | R4 `QuestionnaireResponse` | Each page response belongs to exactly 1 collection and identifies exactly 1 template version. |
| Placement | A block in a wiki `Composition` | References exactly 1 collection **or** 1 particular response. A page contains 0..* blocks. |

The **owning space** determines who can read the collection by default. Choose one published **collection page** in that space, for example the instructions page. Internally this is the `collection-home` reference. The access boundary comes from the space through that page. No special landing page or form placement is required there. Each request can have its own project page and URL elsewhere. Readers of the project page gain no additional access to a collection by following a link.

A page may own many collections and display collections owned elsewhere. A collection may appear on many pages, several times on one page, or temporarily nowhere. After the last placement is removed, the collection remains available in **Forms → Collections**. A placement has no independent permissions or response storage.

For example, January and May Connectathons can use the same Session Proposal template. Each event starts a separate collection. January's registration button, homepage list and planning table all point to January's collection. A proposal submitted through the registration page appears in both views. Closing January leaves May open. This is also how [ConfiForms supports multiple controls and views](https://wiki.vertuna.com/spaces/CONFIFORMS/pages/1212419/Basic%2Bconcepts).

For a project scope statement, the author fills out one response and embeds it directly. Editing that statement amends the existing response. A separate historical log imported from the source remains a collection of records. Timestamps alone cannot establish that they were revisions of one FHIR resource.

### Individual submissions with or without a wiki page

By default, any signed-in reader of an open collection can submit. No project, leadership role or permission to edit a wiki page is required. The organizer chooses the collection page once. People submitting answers can go straight to **Fill out**.

- **Connectathon track proposal.** Share a link to the event's open collection. Each proposer fills it out and gets a response URL.
- **Project scope statement.** A volunteer can submit to the work group's open collection before a project exists and share the response link with the co-chairs. If amendments are enabled, the original submitter can amend the response while the collection is open.
- **Publication request.** Keep one collection open with no end date. Anyone editing a wiki page can choose **Insert → Add a form → Fill out a collection**, select that collection, review the audience and submit. For an answer visible to space readers, the editor inserts that specific response alongside background, links or decisions. Publishing gives the request and its context a wiki URL. The team sees the same answer in the collection and can find published placements through **Where used**.

A restricted response leaves a collection link on the page. The page source contains neither the private response ID nor its answers. Submission saves independently of wiki publication. If someone discards the draft, the request still exists in the queue. For a new round with a separate audience or response pool, use **Start another**. An open-ended period requires no annual reset.

## FHIR contract

Persist every collection, response, page and template through the native FHIR engine in PostgreSQL. Keep the import ledger offline. Both imported and newly authored pages use the same FHIR queries, renderer and permission checks. There is no runtime lookup in an export, manifest or collection side table.

### Collection

Use a [Basic](https://hl7.org/fhir/R4/basic.html) profile with `Basic.code` fixed to Stoke's `form-collection` coding, following the existing tracker and saved-search pattern. Publish the profile, extensions, value sets and search parameters with Stoke's FHIR definitions. These elements are Stoke-specific.

| Element | Cardinality | Meaning |
|---|---|---|
| `Basic.identifier` | 0..* | Stable external identifiers, including reviewed source aliases. |
| `Basic.author`, `Basic.created` | 0..1 each | Creator and creation date when known. |
| `collection-title` | 1 | Human-readable title, such as “January 2027 session proposals”. |
| `collection-home` | 1 | `valueReference` to the original wiki Composition. This can be a new public page for a single shared document. |
| `collection-questionnaire` | 1 | `valueCanonical` with an explicit `url|version` for new submissions. |
| `collection-status` | 1 | `open`, `closed` or `archived`. |
| `collection-period` | 0..1 | Optional `valuePeriod` for automatic opening and closing. Use time zones and display the effective dates locally. |
| `collection-submit` | 1 | Start with `signed-in-readers` or `disabled`. |
| `collection-visibility` | 1 | `readers` for home page readers or `private` for the author and collection managers. |
| `collection-amend` | 1 | `editors` for shared documents or registers with reader visibility. Individual submissions use `author` or `disabled`. The mode locks on first save. |

A signed-in reader can create a collection on an accessible published wiki page. Archived homes block creation and responses. Derive readers and managers from the home page's live permissions. Do not copy membership lists into collections. Resolve the versioned canonical to exactly one Questionnaire. A missing or ambiguous definition makes the form unavailable and generates a repair item.

### Response

Require a single `form-collection` reference extension on the **page response profile only**. Keep `questionnaire` pinned to the version actually answered. Reserve `identifier` for the submission identity and retry protection. Use `subject` for the person, organization, project or other thing the answers describe, when known. Omit it when there is no meaningful subject. R4's [QuestionnaireResponse definitions](https://hl7.org/fhir/R4/questionnaireresponse-definitions.html) restrict `basedOn` and `partOf` to other resource types.

```json
{
  "resourceType": "QuestionnaireResponse",
  "id": "proposal-123",
  "questionnaire": "https://stoke.exe.xyz/fhir/Questionnaire/session-proposal|2",
  "status": "completed",
  "identifier": {
    "system": "https://stoke.exe.xyz/fhir/identifier/page-form-submission",
    "value": "eac94948-a673-43f9-b421-15b5f0cde326"
  },
  "author": { "reference": "Practitioner/example-author" },
  "extension": [{
    "url": "https://stoke.exe.xyz/fhir/StructureDefinition/form-collection",
    "valueReference": { "reference": "Basic/jan-2027-proposals" }
  }],
  "item": [{ "linkId": "title", "answer": [{ "valueString": "Testing subscriptions" }] }]
}
```

The server derives the recording actor and Provenance from the authenticated request. Use `source` when the respondent is known and distinct from the recorder. The page where someone clicked **Fill out** is optional launch context. Record it in Provenance only when useful and safe to disclose. The same collection owns the response from every entry point. Never invent a launch page for imported records.

Shared documents use `status=in-progress` for both creation and updates. A single document starts with the public page as `subject` and no collection extension. The same transaction creates a collection with `collection-amend=editors` and new entries disabled, then stores its reference in place of the launch subject. A register uses an explicit collection with new entries enabled. Missing answers are allowed. Entered values still undergo validation. Updates require the response ETag and keep the original template version, even after retirement.

For an explicit collection, read its Basic and review the current questions and response visibility before submitting. Send the literal `Basic.meta.versionId` in `X-Stoke-Collection-Version`. Match the response identifier in `If-None-Exist` and reuse it when retrying the same submission. Omit the server-assigned response ID from a create request.

```http
POST /fhir/QuestionnaireResponse
Content-Type: application/fhir+json
X-Stoke-Collection-Version: 3
If-None-Exist: identifier=https%3A%2F%2Fstoke.exe.xyz%2Ffhir%2Fidentifier%2Fpage-form-submission%7Ceac94948-a673-43f9-b421-15b5f0cde326
```

A stale collection version returns HTTP 412. Keep the answers, reload the collection and let the respondent review the changes before resubmitting. An amendment uses `PUT /fhir/QuestionnaireResponse/{id}` with the response's current ETag in `If-Match`.

### Queries and placements

Register and index a reference SearchParameter `collection` on QuestionnaireResponse, plus `collection-home` and `collection-questionnaire` on Basic. Support these reads through ordinary FHIR search and advertise them in the CapabilityStatement.

```http
GET /fhir/Basic?code=form-collection&collection-home=Composition/january
GET /fhir/QuestionnaireResponse?collection=Basic/shared-register&status=in-progress
GET /fhir/QuestionnaireResponse?collection=Basic/jan-2027-proposals&status=completed,amended
GET /fhir/QuestionnaireResponse/proposal-123
```

Follow Bundle pagination. Count and filter only authorized records. Collection membership comes from the response reference. Never maintain a second list of response IDs on Basic. Support version-specific analysis with the standard `questionnaire` parameter. A collection's ordinary results include older versions.

Each of these examples is the proposed payload of one `page-form` block.

```json
{"collection":"Basic/jan-2027-proposals","view":"register"}
```

```json
{"collection":"Basic/jan-2027-proposals","view":"table","columns":["title","track"]}
```

```json
{"response":"QuestionnaireResponse/proposal-123","view":"answer"}
```

The renderer resolves the template through the referenced resource. Blocks store presentation choices only. Columns use stable question link IDs. Render each answer using its own version and distinguish a question absent from that version from an unanswered question. If a field changed meaning, require a reviewed column mapping or display separate versions. Never silently substitute the latest template.

## Who can do what

| Action | Proposed default |
|---|---|
| Read a collection | Readers of its owning space. |
| Read a submitted response | New collections default to everyone who can read the owning space. A creator can restrict each answer to its author and the collection managers. They must still have access to the space. The setting locks when the first answer arrives. One-off documents use home-page readers. |
| Add a placement | Editors of the destination page who can read the target. |
| Submit | Signed-in home-page readers while submissions are enabled, the collection is open and in period, and the template version is active and eligible. |
| Edit a shared record | Signed-in editors of the original public page while the collection is open and the page is active. |
| Amend an individual submission | The verified original author of a completed or amended response while amendments are enabled and the collection is open and in period. Require current home access and an eligible original template version. |
| Change settings, close, reopen or archive | The collection creator, space managers and workspace administrators with home access. This alone gives no right to rewrite someone else's answers. |
| Change template or publish a version | Template managers under the existing form builder permissions. |

**Closed** preserves access and stops submissions and amendments. **Archived** also removes the collection from ordinary pickers. Reopening requires a usable template and a valid period. A manager can select a newer version of the same template for future submissions. Existing responses stay on their original versions. Retired versions remain readable. If a historical answer needs a successor, explicitly create a new response and preserve the original.

Evaluate these rules once on the server for both the action menu and writes. Return the effective actions and explanations to the UI and agents, for example through a FHIR `$allowed-actions` operation. Check them again in the write transaction. Enforce the same restrictions for generic CRUD and transaction Bundles. Use conditional create for retries and `If-Match` for amendments and settings changes. Concurrent closure, access changes and stale edits must give an actionable OperationOutcome and preserve unsaved input.

Copying a block never broadens access. A public page embedding a restricted collection must reveal no private title, answers, counts or subject details to an unauthorized reader. Check the destination audience before storing sensitive references in public page source. Offer a safe link or prevent that placement when the reference itself would disclose private information. Restrict read, search, history, includes, exports, analytics and agent access consistently. Recompute scope and indexes together on permission changes. Before deleting a home page or moving it across access boundaries, identify affected collections and require an explicit transfer or removal decision. Never reassign ownership based on the last remaining embed.

## Product experience and collection lifecycle

### Where forms live

Open **Forms** from global navigation, a space's navigation or **Create**. All three lead to the same Forms area. Global Forms shows everything the reader can access. A space link opens the same area with that space selected. Show the filter and let people clear it. Keep the active tab, space, search, sort and filters in the URL. Replace history while refining a query so Back from a detail page restores the list in one step.

| Tab | What people see | Primary action |
|---|---|---|
| **Structured pages** | The default tab lists current pages by template and space. Each row opens the wiki page. | **New page** opens the template picker. |
| **Templates** | Reusable questions, publisher, version, status and last change. In a space, show templates used by its home collections. Keep **Browse all templates** available for the first collection. | **New template** opens the existing form builder. |
| **Collections** | Named sets of responses, each with its home page and space, template version, effective status, dates and readable response count. Scope by the home page, even if several other spaces display the collection. | **New collection** starts setup. |

Keep existing template and response links working. Give every collection a stable detail URL and each detail tab a shareable URL. On an ordinary page, a single collection opens directly and multiple collections open a filtered list, even after the last block is removed. Imported document archives stay under the template’s **Imported responses**. A template links to its accessible collections. A response links back to its collection, home and exact template version.

Create and preview questions under **Templates → New template**. Save drafts there. **Publish version** makes an eligible template available in the picker. Publishing alone creates no collection and opens no submissions. A template manager can edit a draft, publish a new version or retire a version. A collection manager can use an available template without acquiring the right to change its questions. When launched from the wiki picker, preserve the page draft and insertion point and return to setup with the published version selected.

### Start a collection

Use the same setup from **Collections → New collection**, a template's **Collect responses** action or **Insert → Add a form → Collect responses**. Prefill what is known.

1. **Questions.** Select an eligible version or create a template. Preview the exact questions. Offer **Use existing collection** if the intent is to show the same answers elsewhere.
2. **Name, owning space and collection page.** Give the collection a distinct title and select one published page the creator can access. Default to the current page when eligible. If the page is new, retain setup in the draft and explain that it needs a published home before accepting submissions. Show who can read the answers, including an explicit warning for a public home.
3. **Participation.** Confirm the default audience of space readers or restrict each response to its author and the collection managers. The first submission locks this choice. Use **Start another** to change the audience for future requests. Choose whether signed-in readers may submit and whether authors may amend their own submissions. Explain both independently. Show who manages settings and where access comes from. The first release has no separate respondent ACL.
4. **Timing.** Choose **Open now**, **Schedule** or **Keep closed** for preparation. Offer an optional closing time. Display the selected time zone and local preview. Reject an end at or before the start. Show an explicit confirmation with the title, home, audience, dates and chosen version.
5. **Finish.** Create the collection once, including on a retried request. From Forms, land on its **Responses** tab with actions to share the link or insert it on a page. From the wiki, return to the chosen block and preview it before publishing. Explain that opening a collection takes effect independently of publishing the placement. Cancelling setup creates nothing. Discarding a page draft after creation leaves the collection reachable from its home.

**Save and insert** creates a single shared document. Show the audience before saving. Insert a direct response block. A failed save preserves the entered answers and leaves no orphan collection.

### Manage a collection

Keep the title, home link, effective status, next change and version visible above the tabs. Readers see permitted actions and reasons for any timing restrictions. Collection managers get management actions. Opening a collection from a placement preserves the route back to that placement.

| Tab | Behavior |
|---|---|
| **Responses** | Search and filter by date, status, author and version. Open a response, fill out the form when eligible or amend your own answer. Show an empty state with the next available action. Managers can export the filtered set across all authorized pages of results. |
| **Summary** | Show totals and question-level summaries from the same authorized result set. Separate incompatible versions. Show missing questions separately from blank answers. |
| **Settings** | Managers change title, submission and amendment rules, dates, lifecycle and the version for future responses. Show the home and inherited audience with a link to manage page access. A home transfer requires separate review of the affected data. |
| **Where used** | List readable published pages with links to each placement and its view type. Include direct response embeds and views of the whole collection. Derive usage from Composition references. Never leak inaccessible pages through names, counts or previews. Distinguish the home from placements and show the home even with zero placements. |

### Open, close and reuse

Store the manager's intent as `open`, `closed` or `archived`. Compute the effective state from that intent and the optional period using the server clock. A future opening is **Scheduled**. The start is inclusive and the end exclusive. A missing bound is unrestricted. Show **Closed** with the reason when the end passes. There is no scheduled write or second status to synchronize. A missing or ineligible template blocks writes and explains what the manager must fix.

| Manager action | Effect on this collection |
|---|---|
| **Close now** | Immediately stop new submissions and amendments on every placement. Override any scheduled opening. Keep results, links, permissions and history. |
| **Reopen** | Confirm the current template and permissions. Choose now or a future start. Explicitly clear or replace expired dates. Preserve all existing responses. |
| **Archive** | Stop writes and hide the collection from default lists and insertion pickers. Keep readable links, existing placements and history. Find it using the Archived filter. **Restore** returns it to Closed for review. |
| **Start another** | Prefill setup with the template and participation rules. Confirm a new name, home and timing. Create a new collection ID with zero responses. Leave the original collection, dates, links and placements alone. |

Show managers how many visible placements will be affected and state that the change applies everywhere. Closing a collection does not revoke read access. If closure, version change or revocation wins a race with a save, preserve the user's unsent work in the editor, explain what happened and recheck permitted actions. Never silently retry against a different version or collection. Reopening must not replay an earlier failed submission automatically.

### Publish and upgrade a template

On publication, show **Update available** to managers of collections pinned to an earlier version. Each manager chooses whether and when to upgrade each collection. Show a comparison of added, removed and renamed questions, required flags, answer types, choices and validation changes. Identify affected columns and summaries. Require explicit mapping or separate reporting when meanings differ.

**Use new version** changes only the version for future submissions. Keep the collection's schedule, access and status. Existing responses remain readable against their original version. Author amendments use the original version only while it remains eligible. For a retired version offer **Start a new response** when allowed. Never copy answers into a different schema without review.

### Acceptance checks for Forms

- Create a template from global Forms and from an unfinished wiki draft. Verify the draft survives and publication alone receives no answers. Reach the same template from a space and clear the space filter.
- Use one template for January and May. Embed January on two pages and submit from each. Confirm both views share the same records and May stays empty. Remove every January placement and manage it from its home.
- Check the instant before opening, the exact start and end, manual closure before a scheduled opening, reopening after expiry and archive → restore. Verify a late save stays in the editor and creates no response.
- Test the four tabs as an author, another reader and a manager. Compare counts and exports with paginated FHIR results. Confirm a manager cannot amend another author's individual submission. Confirm two editors can update the same shared record. Confirm a private placement is absent from another reader's **Where used** results and counts.
- Upgrade only May. Confirm January, existing responses and historical summaries stay pinned. Retry creation after a lost reply and verify a single collection and response. Test Back and shared links at mobile and desktop widths.


### In the page editor

Keep **Insert → Add a form**. Offer four choices in the same picker.

1. **Use a form** searches eligible templates by name, publisher and space, ranked by accessible usage. Offer **Save and insert** for a single document and **Collect responses** for a new set. Default the home to this page and suggest an editable title. The first path creates the collection implicitly and inserts a specific response. The second inserts a submission button or inline form. Retain the route to create a new template.
2. **Fill out a collection** adds to an existing register or submits an individual response and inserts the specific answer or a collection link, as in [individual submissions](#individual-submissions-with-or-without-a-wiki-page).
3. **Show an existing collection** searches accessible collections. Show title, home page, status and permitted response count so users can distinguish January from May. Explain that submissions and closure are shared. Choose a button, inline form, table, list or history view.
4. **Show a response** selects an accessible response and inserts its stable reference. A copied placement continues showing the same response. Offer an explicit fresh-start choice when copying a page for another event.

Show the audience before saving. A shared document may use the public page record created when a new draft starts. Saving makes the response visible immediately, even if the draft is discarded. A new register or collection for individual submissions requires a published page.

### In page view mode

- Show **Fill out** on an eligible collection. Use **Edit form** for a shared record. Show **Edit response** beside a specific editable answer or row. Open the response editor directly without entering wiki edit mode. Keep **View response** available for readable history, including closed and imported records.
- Show the home page, effective status and a concise reason when editing is unavailable. Avoid implying that viewers can change the template. Limit management actions to managers of that collection.
- Saving an amendment updates the same response and refreshes all placements. Preserve the wiki revision and return to the originating placement, scroll position and filters. Removing a block changes page layout only.
- Let users reach collections from Forms, their home page and a specific response. Keep links and filtered views bookmarkable. Give agents the same examples and permission explanations as the UI.

## Import and reconciliation

Keep retrieval in the sibling repository, documented in `fhir-community-search/confluence/forms/README.md`. Stoke consumes the completed archive and wiki export through [ingestion settings](../deploy/ingestion.json). Use the existing [refresh and diff](../scripts/confiforms/refresh.ts) and [replay](../scripts/confiforms/replay.ts) paths. Keep actual decisions in the ignored `reconciliation/confiforms/` directory and ship only authorized FHIR resources and placements.

| Source | Conversion |
|---|---|
| Reconciled family and version | Reuse the existing Questionnaire canonical, version and resource ID. Identical questions alone do not merge collections. |
| Storage page ID + exact local form name | Resolve approved aliases before deriving IDs. Keep this key for each source grant and as the Basic ID for independent collections. The storage page remains their collection page. |
| Reviewed document wrapper | Group public request instances by exact template version using the configured collection page. Keep the original Composition in the response subject and place a direct reference to each completed response in its original page. |
| Source entry | Keep the existing response ID and business identifier. Add the Basic reference. Remove a synthetic page subject used solely for ownership. Preserve genuinely meaningful subjects. |
| Repeated registration controls or views on other pages | Point all to the same Basic. Preserve view type, columns, order and source macro anchors. Never duplicate submissions for display pages. |
| Reviewed single-answer choice | Resolve the preferred entry to its stable response ID. Preserve all other responses. For document pairs, place the preferred response first and show both. Without a preference, preserve the original order and show both. |
| Historical audit trail | Keep a separate history collection and its placement alongside the current response. Preserve source timestamps and provenance. |
| Empty, denied or missing source | Keep known definitions and distinguish empty from inaccessible. A missing storage page cannot confer access through another page. Render an unavailable view and record the reason in review output. |
| Existing Stoke page submissions | Derive a stable implicit collection per original standalone submission, unless there is evidence of a shared collection. Use the original owning Composition and preserve the response ID, author and permissions. Rewrite copied blocks to the same target. |

For the simulation sites, regenerate imported state from reviewed exports. Do not make preservation of disposable demo edits a release dependency. For persistent installations, provide a one-time conversion of existing page submissions and blocks with a dry run, counts and explicit exceptions. Avoid a permanent dual reader for legacy and new blocks.

### Review loop for each refresh

1. Compare the new inventory against the approved baseline by collection, placement, response, page version and access outcome. Join with the eligible wiki page inventory. Include unchanged pages because answers can change independently of page revisions.
2. Reapply stable decisions. Extend the existing versioned overlay with reviewed aliases for renamed or moved collections, template mappings and any approved reactivation decisions. Keep evidence, reviewer, rationale and affected source keys. A source rename or move can change response IDs derived from source keys, so resolve aliases **before** generating collection and response IDs. Flag collisions and audience changes for review.
3. List new or changed ambiguities in `review.json`. Review changed duplicate candidates against the actual answers. A preferred-entry fingerprint only governs that presentation choice. It must never suppress a submission. Preserve the last approved ledger when source access disappears. Withhold inaccessible data from the new release.
4. Generate the two site packages using configured page eligibility, answer visibility and redaction. Preserve the current public restriction on registration-only answers pending a deliberate policy change. Do not infer public visibility from a public button. Store import decisions offline and effective collection settings in FHIR.
5. Keep imported collections closed and the original retired versions readable. The preview does not allow reopening an imported archive. To collect new answers, create an active template and a new collection after reviewing questions, access, validation and unsupported source automation. Publish an eligible active version for new answers. Historical author identifiers alone never grant amendment rights.
6. Validate references and site permissions, install through the engine, rerun the dry check and record changes. Advance the baseline only after review. The same inputs and decisions should produce the same IDs and zero changes on a second pass.

### Reference counts for the current snapshot

The December 16 replay found 1,125 non-attendance pages, 1,275 collections and 4,456 readable responses. Intersecting those placements with the 31,233 eligible wiki pages gives the following comparison. Check IDs and relationships as well as totals. These are fixtures for this snapshot, not quotas for later exports.

| Check | Expected result |
|---|---:|
| Eligible pages with reconciled placements | 1,049 |
| Eligible page-to-collection links | 1,204 |
| Eligible home collections | 1,197 |
| Woodear responses | 3,952 |
| Public Stoke responses | 3,480 |
| Registration-only responses withheld publicly | 472 |

Keep the seven unresolved source bindings visible in the review report. Four affected pages had no recovered placement. Six eligible non-attendance collections denied answer access. Successful replay of the reconciled set does not resolve those gaps. Attendance has its own inventory and workflow.

## Implementation sequence and acceptance

1. **FHIR model and enforcement.** Define profiles, reference search and effective actions. Replace page ownership inferred from identifier or subject in [the form model](../src/forms/model.ts) and [page response service](../src/engine/service/pageResponse.ts). Test create, retry, amend, closure, version change, revocation and cross-page reads with two identities. Verify the same outcomes through direct FHIR writes.
2. **One importer and one reader.** Update [preparation](../scripts/confiforms/prepare.ts), [package validation](../scripts/confiforms/package.ts), [installation](../scripts/confiforms/install.ts) and [block resolution](../src/wiki/pageForm.ts) together. Validate every response's collection, canonical and owner scope. Compare all eligible source IDs with both installations. Verify that unauthorized records and source account details cannot enter the public package.
3. **Authoring and management.** Implement the [Forms area and lifecycle](#product-experience-and-collection-lifecycle) and run its [acceptance checks](#acceptance-checks-for-forms). Update the [picker](../client/wiki/FormInsert.tsx), [wiki view](../client/wiki/PageForm.tsx) and [response editor](../client/forms/Forms.tsx). Exercise a single statement, two collections from one template, a shared list and registration button, one direct response shown on two pages, and an archived form. Check keyboard, mobile, dark mode, loading and errors.
4. **Release.** Test the actual historical examples on Woodear first. Page `51218242` should show a current project statement and 29 history records. Page `281282863` should show 111 tooling entries through pagination. Verify the controls on pages `40737665`, `58656235` and `66920675` share the home on `48237064` wherever eligible. Repeat on the public site with its own expected redactions and exclusions. Update the page-block, FHIR and agent documentation before removing the old format.

The end state is one FHIR model for imported and newly created wiki forms. A user can reuse the questions, share a set of responses, or display one answer, and each action has a predictable effect on ownership, permissions and history.
