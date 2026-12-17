# Bringing ConfiForms into Stoke

The [shared ingestion command](ingestion.md) restores historical non-attendance forms on hosted wiki pages. The [converter](../scripts/confiforms/replay.ts) handles direct controls and HL7 wrappers. Attendance uses its own import.

## What we recovered

The December 16, 2026 snapshot is collector run 1. The collector examined 2,249 pages selected by known macros. These counts cover the non-attendance forms it found and the answers the collecting account could read. Unknown wrappers, excluded spaces and inaccessible submissions can still be absent.

| Source or result | Count |
|---|---:|
| Distinct source definitions | 60 |
| Questionnaire families, each with a canonical URL | 37 |
| Versioned R4 Questionnaire resources | 54 |
| Source collections, keyed by storage page and form name | 1,275 |
| Collections with records / empty / denied | 1,211 / 48 / 16 |
| QuestionnaireResponse resources | 4,456 |
| Answered fields / individual answers | 98,442 / 113,736 |
| Page-to-collection links, including 12 cross-page links | 1,287 |
| Distinct pages displaying or defining forms | 1,125 |

The collector stores the original JSON and XML. The converter produces standard [R4 Questionnaires](https://hl7.org/fhir/R4/questionnaire.html) and [QuestionnaireResponses](https://hl7.org/fhir/R4/questionnaireresponse.html) without plugin-specific extensions. No live writes, emails, SQL lookups or ConfiForms scripts run during replay. The output contains private answers and account identifiers. Keep the database, packets, review logs and any copies out of source control and public builds.

## Reproduce the conversion

From the Stoke checkout, with the private decisions restored, choose a new name.

```sh
umask 077
name=forms-review-01
bun run ingest forms "$name" 1
python3 scripts/confiforms/check-replay.py ../fhir-community-search/exports/confluence/confiforms.db "reconciliation/runs/$name/packet"
bash scripts/engine-check.sh --focus scripts/confiforms/*.test.ts
```

Omit 1 to read the latest capture. Standalone replay.ts without an injected decision pool is a diagnostic conversion. Only the shared entry point reapplies presentation decisions and creates the two site packages.

For a refresh, update the Confluence mirror in the sibling `fhir-community-search` checkout first, then use its collector instructions in `confluence/forms/README.md`. Run `bun run confluence:forms --fresh --form-delay-ms 1000` there to create a new snapshot. To resume that snapshot, omit `--fresh`. Confirm completion with `bun run confluence:forms:report`. A submission can change without a wiki revision, so refresh responses even for unchanged pages. Reconvert into a new folder and compare the two inventories by source collection and entry ID. Never treat an unavailable or denied collection as a deletion.

For the reviewed snapshot two full replays produced byte-identical output. Every resource passed Stoke's wire validator. The independent check joins entries back to the original SQLite indexes, checks identifiers, question links, answer types and multiplicities, and verifies placement links. It does not certify semantic equivalence, live workflow behavior or page permissions.

## How the conversion works

- [families.ts](../scripts/confiforms/families.ts) groups known form names and disambiguates generic names by their field sets. New unrecognized forms get separate provisional families and a review entry. Keep the canonical slugs stable when editing labels.
- [archive-r4.ts](../scripts/confiforms/archive-r4.ts) derives a version from the mapped questions and lookup configuration. Equivalent versions within a family share one Questionnaire. New answer choices, layout, types or required flags can create another version. A response references the exact `url|version`. These versions describe reconstructed snapshots. They are not a claim about the exact schema in effect on the day of submission.
- Each source instance has a stable identifier system derived from the **storage** page ID and local form name. Before site redaction a response uses the source entry UUID as its identifier value. Its resource ID is derived from the collection and UUID, so changing answers or a title does not create another response. A source rename or move requires a reviewed alias. Preserve old Questionnaire versions if responses still refer to them.
- [placement.ts](../scripts/confiforms/placement.ts) associates custom wrappers and direct controls with the original XML. The four reviewed legacy publication-request pairs remain eight responses. Three pairs have a suggested richer record. The checkbox-only pair has no preferred record. Changed records invalidate the suggestion and trigger review. No generic latest-record-wins rule is applied.

Across the whole export, 607 legacy publication request pages share one Questionnaire and contain 598 readable submissions. Normative and informative publication requests share a question set, as do STU and informative extensions. Keep the original name and macro to distinguish the request type. Six Connectathon session definitions retain six versions for their different track options. The 148 current project scope statements and 1,073 audit records stay separate. Show the audit records as history alongside the current form. Don't infer a chain of FHIR revisions from timestamps alone.

## Integration plan for the main thread

Collector run 1 produced 1,049 hosted pages with 1,197 source instances. They map to 192 Stoke collections. The remaining 76 pages are outside the current wiki selection. Both deployments use the same application and import 37 versioned definitions. Woodear imports 3,952 responses. The public build imports 3,480. Registration and definition controls alone do not publish the other 472 responses. A cross-page table whose storage page is absent renders as unavailable and never queries its answers.

The [projector](../scripts/confiforms/prepare.ts) checks both storage and display pages, then inserts the original controls at their versioned anchors. The [public archive policy](../scripts/confiforms/site.ts) masks contacts, hidden fields, login and entry identifiers, meeting credentials and attachment metadata before serialization. Woodear retains the original author identifiers. An external identifier does not authorize a Stoke user to edit the archive.

### Connectathon session schedules

The [reviewed event and track pages](../scripts/confiforms/session-pages.json) are keyed by session capture page ID. Several capture pages live under Previous Connectathons or Track Lead Resources. For a new event, check its capture instructions for the time zone, identify its overview page, and match track labels and aliases to pages under that event. Option numbers are reused across events. The [importer](../scripts/confiforms/sessions.ts) resolves them within each approved collection and leaves conflicting or unfamiliar labels unlinked. It preserves the original answers. The collection Basic keeps the translation from old answer codes to page IDs for reading historical responses. The event and capture pages reference the schedule. Each track references its event.

Both `documents-03` packages yield the same six schedules, with all 1,168 proposals linked to an event. Of these, 1,157 have a link to at least one track, covering 156 track pages. For Connectathon 27, four proposals have blank track fields and seven have ambiguous or unrelated text. Three proposals from Connectathon 30 have additional choices without a clear page. In total, 1,235 of 1,247 track selections have links.

The [track review](track-reconciliation.md) covers 181 descendant pages. There are 167 active tracks, one cancelled track and 13 supporting pages. Twelve active tracks have no imported sessions. Page IDs determine membership independently of whether a session mentions the track. The importer normalizes historical property labels while keeping their values. It removes the exact old generated track list and preserves authored sections.

The [site policy](../deploy/ingestion.json) selects events accepting new proposals by Composition ID in `content.forms.sessionProposals`. For each selected event, [the installer](../scripts/confiforms/proposals.ts) derives an active Questionnaire from the source version and pins the existing collection Basic to it. The source Questionnaire and the original QuestionnaireResponses retain their original identities and version references. Signed-in readers can propose sessions, and authors can amend their own new proposals. A single response records all chosen tracks. A session without a slot stays visible until scheduled and is omitted from calendar downloads.

Version 2 of the session Questionnaire uses a repeating reference question. The directory and form read published Compositions through `track-event=Composition/<event-id>`. New responses link directly to each track page. The server checks track membership, visibility and cancellation while holding the selected page rows through commit. Existing imported answers retain their original values. See [the user flow](imported-collections.md#connectathon-tracks-and-sessions).

### Document collections

The [site policy](../deploy/ingestion.json) maps ten document families to published collection pages under `content.forms.documentHomes`. Publishing owns the request archives and Project Services owns the scope statement archive. These are organizational choices for the preview. Only public, page-local request wrappers qualify. A table, registration, event round or audit log keeps its own pool even when it uses the same questions. An unfamiliar family stays separate until reviewed.

Each eligible Questionnaire URL and version gets one closed Basic. Its ID is independent of source order and the number of pages. The offline grant ledger still tracks every storage page and local form name. Each QuestionnaireResponse keeps its original ID and business identifier, references the shared Basic and identifies the original Composition in its subject. The wiki retains a reference to that exact response. A reviewed primary goes first, and both completed records in a pair remain visible. A page with no completed record displays an unavailable block and never queries the whole pool.

For example, the [legacy publication template](https://stoke.exe.xyz/forms/cfm-33f667da338672165e3ac72882446491) lists 573 completed requests from 582 hosted instances. Of these instances, 567 have one answer, three have two, and 12 have no readable answer. The response title links directly to its answers and the source page link opens the wiki context. In total, 1,018 document instances now map to 13 versioned collections with 992 completed answers and three in-progress records. The remaining source instances include 152 page histories and 27 [ordinary collections](imported-collections.md), including six session schedules.

### Structured documents

The installer restores the approved placements before converting public pages with one document answer into structured wiki pages. The approved grant must cover one submitted record and match the page, versioned Questionnaire and source identifier. Any other controls on that page must be history blocks. Preserve surrounding content and source attribution. Convert PSS history blocks into prior page versions.

The Composition links to the original QuestionnaireResponse through `structured-source`. The editable answers live in the Composition as a contained QuestionnaireResponse with ID `page-answers`. The archived response stays unchanged. Subsequent runs recognize the source reference and leave the page's working copy alone. A draft or changed provenance on a page still awaiting conversion stops the import for review.

In `documents-03` both sites have 980 eligible pages. Of these, 145 arrived with a separate PSS history block and 34 include surrounding text. Six pages have two completed answers apiece. They keep both references even when one answer has a preferred display order. Pages with no completed answer retain their unavailable state.

### Project scope statement history

The [history importer](../scripts/confiforms/history.ts) pairs the two reviewed questionnaires by storage page and scope. A project may change its name or number. Its history stays with its page. It orders the original rows by `modifydate` and retains repeated saves. The 152 source histories include 16 with no saves. The 1,050 dated saves on the other 136 pages include two pages that have no current answer. Those pages retain their unavailable current state.

Every save is a native version in `Composition/{id}/_history` with one contained `QuestionnaireResponse#page-answers` using the pinned PSS template. The importer matches fields by link ID, type and repetition and leaves absent answers empty. The save date is `Composition.date`. The modifier is a display name, with attribution unavailable on five saves. The server records import time in `meta.lastUpdated`. The `imported-form-save` reference points to the untouched archived response. No native votes or approvals are generated.

The transaction appends the saves and then the current page after the existing import revisions. Only the current page is indexed. The head's `imported-form-history` reference records the completed conversion. The archive Basic retains the page as its subject so old links open the history panel. Replaying the same package does nothing. Build a clean database when replacing the underlying source export.

### Install and verify

The [preview import](engine-preview-reset.md#page-forms) loads the selected site package into PostgreSQL after its Compositions. For documents the installer checks every response against its source grant, page, template, collection and placement. It retires the prior page-local Basics and rewrites the original wiki blocks in the same transaction. Existing response and page URLs remain stable. Old page-local collection URLs have no redirect. The importer verifies page versions, scope, response ownership, source identifiers and exact canonical versions. A second check must report zero creates and updates. Source changes belong in a fresh build. Run the [wiki checks](../scripts/check-preview-imported-forms.cjs) against both audiences.

For a dry run against an offline preview, set `STOKE_ENGINE_REHEARSAL` to its loopback database URL and select its matching reviewed package.

```bash
site=woodear  # or stoke
dir=reconciliation/runs/documents-03/$site
STOKE_DEMO=1 STOKE_CONFIFORMS="$dir/forms.zst" STOKE_CONFIFORMS_SHA="$(cat "$dir/forms.sha256")" \
  bun --no-env-file scripts/confiforms/install.ts --check-preview "$site"
```

`documents` counts eligible pages. `promote` counts pages that still need conversion. After installation, `saves`, `linked`, `promote`, `create` and `update` must all be zero. With the same package and database environment, run `bun scripts/confiforms/check-installed.mjs` to compare the stored revisions and schedule links to the package. Run `node scripts/check-preview-form-history.cjs "$ORIGIN"` for desktop and mobile coverage of version links, comparisons, event schedules, track filters and calendar downloads. Before editing the pages, run `STOKE_SITE="$site" node scripts/check-preview-imported-forms.cjs "$ORIGIN"` to compare working answers against the originals by link ID, check history and verify desktop and mobile rendering.

### Editing

The wiki reader provides **View form** and **View response** for archives. Historical definitions are retired. Opening an archive never starts a new submission. **Edit response** opens the response editor directly for the author of a completed or amended page submission when the exact form version remains eligible and active. The server rechecks ownership, page access and the version used for the write. Adding or removing a block is a separate page edit. See [page forms](page-blocks.md#embedded-form-responses).

[The reader](../src/wiki/pageForm.ts) loads an individual response by ID or pages through completed and amended responses by collection. It resolves each exact template version. Five blank records in run 1 remain in progress in the archive and are excluded from the page view. The source creator remains a logical author identifier. A username or owner alone cannot establish a Practitioner identity. Attachments remain metadata only. Retain `responses.ndjson` and `files.ndjson` privately to verify any future account and file-version links.

### Wiki acceptance examples

| Source page | Expected result |
|---|---|
| [THO 7.6.0](https://confluence.hl7.org/spaces/TSMG/pages/515408651/THO+version+7.6.0+Publication+Release+Request) | Render the informative publication request in place of its wrapper, with only this page's answers. |
| [PSS example](https://confluence.hl7.org/pages/viewpage.action?pageId=51218242) | Keep one statement and 29 audit records separate at the same macro. |
| [FHIR submission](https://confluence.hl7.org/pages/viewpage.action?pageId=42994465) | Preserve historical fields and test the cross-page registration control on page 40740908. That page also owns a different collection with the same local name. |
| [PAS STU2.1](https://confluence.hl7.org/pages/viewpage.action?pageId=288397490) | Show the recommended richer record and keep both original records available for review. |
| [EST tooling catalog](https://confluence.hl7.org/pages/viewpage.action?pageId=281282863) | Render a table of 111 records, with the original columns and authorized visibility. |

## Scope and remaining source limits

- Read `report.json` for the per-family inventory and `review.ndjson` for specific exceptions. Sixteen non-attendance collections denied access to their answers. Their definitions were available. All 1,287 discovered placements have XML anchors, but the collector also flagged seven pages with possible missing bindings. Two are attendance, three are PSS pages without a detected audit form, and two reference pre-release feedback, STU comments or tooling forms. Confirm those with an administrator.
- There are 204 file mentions, 133 with a matching version and stored hash. The remaining 71 mentions represent seven distinct attachment versions plus one filename-only reference. None of the binaries are embedded in this packet.
- Nine obsolete field keys are preserved as read-only supplemental questions. Mixed text and numeric or URL values use text for that column. Four strings needed invalid control characters replaced. Original bytes remain in the archive. Eight historical choices retained a recorded label different from the current list. Another 422 values have a code without a display label. Resolve database-backed work group codes using reviewed mappings.
- Blank answers, empty XML lists, CAPTCHA values and browser user-agent metadata are excluded. Five records without answers remain as in-progress QRs. Other stored entries use completed status as an archival convention. This says nothing about workflow approval. Times use milliseconds since midnight, dates use the UTC calendar day, and authored time comes from the source creation timestamp. Check selected records against Confluence before finalizing these conventions.
- The non-attendance scope currently follows the source form name containing or omitting `attend`. Review new names on refresh. Resource validation is structural.
