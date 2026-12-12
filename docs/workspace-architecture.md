# Stoke workspace architecture

The wiki, issue navigator and external agents operate on the same FHIR resources. A durable change should be explainable by reading a resource, its history and the associated Provenance. A reader should be able to discard the proxy's memory and still recover the work.

## Where behavior lives

| Question | Owner | Example |
| --- | --- | --- |
| What has someone recorded? | FHIR R4 in HAPI | A proposal updates a Task and records a QuestionnaireResponse. Each PSS approval remains its own Task linked to its parent. |
| What can I do next? | The workflow and its Questionnaires, checked by the proxy | Resolve checks the current issue, version, role and answers. Changing the order of buttons cannot grant a permission. |
| What should I see first? | The client, using context and evidence | The saved disposition determines which resolution form to offer. Observed transitions can inform a procedural shortcut. Vote frequency must never recommend a vote. |
| How do we find work? | FHIR search, with explicit ranking for global discovery | Structured queries compile to FHIR search. The picker considers titles, authorship, recent visits, the current space and dates of source edits. |
| Where does an assignment live? | Its original process | Inbox shows assigned Tasks and action lines on published pages. An inbox entry does not acquire a new tracker or workflow. |

**Context has a source.** Fields describing the issue carry through SDC prepopulation. A note belongs to a particular transition. The populate operation can return an earlier response alongside the new form. The user sees the original author and can copy the note with attribution. Reopening ends the previous proposal cycle. A new vote starts blank. Retired form versions remain available to interpret prior responses.

**The demo has a separate configuration.** The four imported Jira projects have no verified mapping to work group membership. The demo seed configures their member transitions for signed-in participants. This is a testing choice, not evidence of HL7 permissions. The proxy checks the stored workflow for every client. Ballot registration and individual votes cannot be inferred from a feedback item's ballot reference.

## One change path

A successful FHIR transaction supplies one list of affected resources. The proxy invalidates dependent reads, updates the page outline and people directory, and publishes live events. The existing history poll reports writes from imports and other direct HAPI clients to the same view updater. A failed transaction emits nothing. Large imports can overrun bounded polling, so seed before serving and rebuild derived views after a full reset.

On the client, ordinary remote reads use an account and request key, cancel obsolete work, and refresh on revision changes. A held issue selection and collaborative editor need their own refresh rules. Input, focus and open menus stay local. Stable controls, bounded scrolling and explicit save feedback apply across features. Run `node scripts/check-layout.cjs` with playwright-core and Chromium against the populated demo.

## Full scans and interactive search

Interactive views request one page. Agents may follow HAPI links. Full rebuilds use the shared scanner in `src/scan.ts` with stable ID order, explicit offsets, duplicate checks and an independent count. A mismatch fails the scan. This detects truncation and many concurrent changes but it cannot guarantee snapshot isolation.

HAPI starter 8.10.0 reproduced an early end to normal paging in a separate local instance with 4,200 Tasks. The starter maps max_page_size to the default maximum fetch size (1,000 here). The packaged prefetch thresholds are 13, 503, 2,003 and -1. [SearchTask](https://github.com/hapifhir/hapi-fhir/blob/v8.10.0/hapi-fhir-jpaserver-base/src/main/java/ca/uhn/fhir/jpa/search/builder/tasks/SearchTask.java#L594-L645) passes a null maximum at -1. [SearchBuilder](https://github.com/hapifhir/hapi-fhir/blob/v8.10.0/hapi-fhir-jpaserver-base/src/main/java/ca/uhn/fhir/jpa/search/builder/SearchBuilder.java#L3191-L3222) falls back to the default and raises it in increments of 1,000 while every hit is already known. After skipping 2,004 records it accepted 996 new ones. With no later threshold the search was marked finished at 3,000.

| Page size | Packaged thresholds | Extra 5,003 before -1 |
| --- | ---: | ---: |
| 200 with accurate total | 3,000 | 4,200 |
| 500 | 3,000 | 4,200 |
| 1,000 | 3,000 | 4,200 |

The demo adds explicit thresholds through 200,003. That gives headroom for the observed dataset. It is a finite workaround. Recheck on HAPI upgrades or substantial growth with `bun scripts/check-paging.ts`. This probe compares unique IDs from unmodified next links against independent counts for Tasks and Communications.

## When to add an index

HAPI already maintains a Lucene full-text index. First measure where relevant results disappear, how long each request takes and how ranking changes the top results. A browser candidate limit, slow text retrieval and incomplete pagination are separate problems.

A second index would need to improve representative searches after tuning HAPI. It would also need a single documented operation shared with agents, the same visibility checks as normal reads, an initial verified scan, committed updates including deletes, recovery across downtime and a reproducible reset. Never load direct exports into that index or store user work there. The SQLite experiment stays outside the application until it earns that complexity.

## A request about a published page

A linked issue uses the chosen tracker's ordinary create form. The page author selects the tracker and responsible space independently. The browser and an agent pass a draft Task in the existing issue parameter of Task/$create. Task.focus points to the source Composition for the reverse lookup with Task?focus=Composition/<id>. A typed Task.input with code submitted-page holds the relative history URI as valueUri. HAPI can strip history suffixes from ordinary references. The proxy reads that revision, verifies it is published wiki text and supplies its title as focus.display. Each later edit and workflow transition retains the same submission.

This identifies exactly what text a request concerns. Embedded queries and included pages can still change. It does not establish that the receiving group voted, that a quorum existed, or that every related issue belongs to one round. Preserve that evidence separately. In particular, never backfill a historical submission from the latest imported page just because a project ID matches.

Run `node scripts/check-submission.cjs` with playwright-core available on NODE_PATH against the disposable demo. It creates and removes test resources, consumes one REQUEST key and leaves normal audit history.
