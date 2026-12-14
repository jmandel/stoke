# Stoke architecture

**HAPI stores the work. Bun decides which changes are legal and coordinates who sees them. React presents the work and keeps interactions responsive.** The browser and external agents use the same public FHIR endpoint. A standalone copy of the FHIR data preserves the issues, forms, answers and pages. Running their workflows also requires Stoke's code.

```mermaid
flowchart LR
  UI[React and Zustand] -->|FHIR HTTP| B[Bun]
  A[External agent] -->|FHIR HTTP| B
  B -->|SSE| UI
  B -->|SSE or HTTPS hook| A
  B -->|Search, history, transactions| H[HAPI FHIR R4]
  H --> P[(Postgres)]
  H -->|Optional Binary storage| F[(Disk or S3)]
  P -->|Read-only snapshot| V[SQL on FHIR worker]
  V --> Q[Parquet]
  Q -->|Download| UI
```

## Which layer does what?

| Concern | HAPI and Postgres | Bun wrapper | Browser |
| --- | --- | --- | --- |
| Find work | Execute FHIR search, including installed SearchParameters and Lucene full text | Cache shared reads, combine branches for `Task/$or`, maintain page outlines and people directory | Compile issue queries, rank discovery results, display trees and facets |
| Change work | Store versions, enforce version preconditions, commit a transaction atomically | Resolve the actor, authorize, validate, compute effects and add Provenance | Offer actions, render forms, keep input and selection local |
| Coordinate | Store drafts and durable Subscription resources | Match events, deliver notifications, run live document sessions | Reconcile changes, show presence, checkpoint shared drafts |
| Analyze | Hold the source resources and history | Serve the catalog and derived exports | Run DuckDB-Wasm SQL over Parquet and render Vega-Lite |

The [deployment configuration](../deploy/docker-compose.yml) keeps Postgres internal and binds HAPI to loopback. HAPI's native subscription delivery and automatic profile validation interceptors are disabled. Installing a StructureDefinition or Questionnaire alone does not enforce a Stoke rule. [Bun's entry point](../server.ts) routes ordinary FHIR requests and implements additional operations under `/fhir`. Inspect `/fhir/metadata` for the facade and `/llms.txt` for agent onboarding.

## Who can do what?

**Treat the entire demo as public, including drafts and history.** A person can pick another account. A recorded actor tells us which identity was used. It cannot prove who was at the keyboard.

Bun resolves an identity, checks any delegated token scope, then evaluates the requested change against the current resource and its process rules. GitHub sign-in leaves the demo picker available. Token scopes limit writes and subscriptions. Reads, shared caches and downloadable snapshots assume public data.

For instance, a workflow can require membership in the issue's responsible space. The demo opens some imported actions to signed-in participants. A meeting roll or ballot registration cannot establish workflow membership.

Trusted replay can supply historical actors and times and bypass selected checks. Bulk seeds and account maintenance can also write directly to HAPI. Later detection of a version cannot retroactively validate it. See [permissions and attribution](security-model.md) for the rules, exceptions and prerequisites for private use.

## Follow a disposition from form to commit

See [where issue permissions live](security-model.md#where-issue-permissions-live) for the boundary between FHIR records, the proxy’s policy checks and browser controls.

A tracker is a Basic resource that selects workflow and field definitions. An issue is a Task. Each action has a Questionnaire. Its completed QuestionnaireResponse preserves the answers. **A proposal can leave the Task Triaged.** Recording the group's decision is a separate transition. A ballot, when applicable, adds its own participation rules.

```mermaid
sequenceDiagram
  participant C as Browser or agent
  participant B as Bun
  participant H as HAPI
  C->>B: Task/{id}/$populate
  B->>H: Read issue, definitions and context
  B-->>C: Form and initial answers
  C->>B: Task/{id}/$transition
  B->>H: Read current issue and applicable rules
  B->>B: Check version, source state, role and answers
  B->>H: Transaction with versioned Task update, response and Provenance
  alt Commit succeeds
    H-->>B: Committed versions
    B->>B: Invalidate reads, update views and notify listeners
    B-->>C: Success
  else Conflict or failure
    H-->>B: Transaction rejected
    B-->>C: Error without a change notification
  end
```

The [transition handler](../src/workflow/server.ts) and [engine](../src/workflow/engine.ts) resolve the issue type and versioned form, validate SDC answers and calculate the resulting fields. Prior context can prefill the form. An earlier note retains its attribution and a new vote starts blank. Optional `$validate-transition` checks a proposed submission without reserving the issue.

The server conditions the Task update on the version it read. Generic PUT and PATCH cannot change workflow-controlled fields through a shortcut. Ordinary edits do not all require a caller-supplied version. After a conflict, reload before reapplying intent. After a lost reply, inspect history before retrying because the commit may have succeeded.

For an investigation, compare `Task/{id}/_history` (what changed), `QuestionnaireResponse?subject=Task/{id}` (answers) and `Provenance?target=Task/{id}` (attribution). Traffic AuditEvents serve a separate purpose. Draft history can be pruned and deletion can remove related Provenance. These records have no tamper-proof retention guarantee.

## How ballots relate to issue decisions

A work group resolves an issue through its own workflow. [Imported ballot evidence](ballot-evidence.md) records a separate decision by a voter. Follow a child vote Task to its submission through `partOf`, to the specification issue through the vote link and from the submission to its ballot definition. The submission holds the overall position. Resolving a linked issue cannot change that position by itself.

The [Ballot Desktop plan and glossary](ballot-plan.md) describe the proposed cycle, registration, voting and reconciliation flows. The design separates a verified organizational appointment from a ballot registration and keeps the organizational coordination view narrower than the underlying voter records. Current imported Tasks and the demo simulation cannot establish official eligibility.

## A request about a published page

A linked issue uses the chosen tracker's ordinary create form. The page author selects the tracker and responsible space independently. The browser and an agent pass a draft Task in the existing issue parameter of Task/$create. Task.focus points to the source Composition for the reverse lookup with Task?focus=Composition/<id>. A typed Task.input with code submitted-page holds the relative history URI as valueUri. HAPI can strip history suffixes from ordinary references. The proxy reads that revision, verifies it is published wiki text and supplies its title as focus.display. Each later edit and workflow transition retains the same submission.

This identifies exactly what text a request concerns. Embedded queries and included pages can still change. It does not establish that the receiving group voted, that a quorum existed, or that every related issue belongs to one round. Preserve that evidence separately. In particular, never backfill a historical submission from the latest imported page just because a project ID matches.

Run `node scripts/check-submission.cjs` with playwright-core available on NODE_PATH against the disposable demo. It creates and removes test resources, consumes one REQUEST key and leaves normal audit history.

## How clients stay current

Bun uses the same committed changes to invalidate [cached reads](../src/readCache.ts), update derived views and notify clients. A history poll picks up eligible out-of-band changes. Browser tabs use temporary Subscriptions in Bun memory. Agent and webhook registrations persist in HAPI.

A tab receives server-sent events over one HTTP connection. A notification can trigger a fresh read while the user's input and focus stay local. Replay is bounded. After a gap, the client must reconcile with saved data.

## What happens while two people type?

1. The [editor](../client/wiki/Studio.tsx) joins a shared draft through `POST /fhir/$process-message`. Bun checks draft write permission. [Document sessions](../src/live/server/docs.ts) exchange Yjs updates to Markdown and title. Awareness carries cursors. [Presence](../src/live/server/presence.ts) expires when clients stop renewing it.
2. Editors see changes through the stream before HAPI sees a new version. The [elected editor](../src/wiki/coedit.ts) checkpoints the shared text to preliminary `Composition/{id}-draft` with `If-Match`. After a restart clients rejoin from the saved draft and reconcile available local changes. Uncheckpointed edits can be lost if every copy disappears.
3. `Composition/{id}/$publish` checks the draft version and optionally the caller's published-page version. It writes a new published Composition version, credits contributors from draft Provenance and keeps the shared draft open. See [editor recovery](editor-recovery.md).

See [live synchronization](realtime-design.md) for the wire protocol, subscription lifecycle and recovery after a disconnect.

## Operating boundaries

- **One coordinating Bun process.** Live sessions, replay, caches and [workflow migration coordination](../src/workflow/coordination.ts) are process-local. Adding independent replicas behind a load balancer would split those responsibilities. Shared HAPI storage alone cannot coordinate them.
- **Backups.** Keep Postgres and any [external Binary bytes](binary-storage.md) consistent. Quiesce writes for a coordinated backup. Lucene and derived views can be rebuilt.
- **Analytics.** The [export worker](../src/analytics/extract.ts) is an intentional exception to the HTTP path. It reads HAPI's Postgres schema in a read-only repeatable-read snapshot and applies SQL on FHIR ViewDefinitions. Recheck the schema adapter on upgrades. [Parquet exports](analytics.md) reflect snapshot time and carry no live authorization checks once downloaded.
- **Scanning.** Interactive searches fetch a page. [Full scans](../src/scan.ts) check stable ID ordering, duplicates and independent counts. Those checks detect truncation without guaranteeing snapshot isolation. See the [paging checks](workspace-build.md#check-paging-and-search).

For deeper reference, see the [FHIR resource map](fhir-design.md), [workflow definitions](workflows.md) and [load measurements](wgm-traffic.md).
