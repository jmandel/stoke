# Stoke architecture

Stoke can use the native [PostgreSQL FHIR engine](stoke-engine.md) or an upstream HAPI server. Bun coordinates writes and authorization. React presents the workspace. The diagram and store column below describe the HAPI deployment.

For the agreed relationships and proposed migration, see [People, groups and work in Stoke](community-model.md). The [delivery plan](community-migration.md) moves issue authority to trackers and unifies people and appointments. The behavior described on this page is the current implementation. The browser and external agents use the same public FHIR endpoint. A standalone copy of the FHIR data preserves the issues, forms, answers and pages. Running their workflows also requires Stoke's code.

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

## Spaces, workgroups and trackers

An issue can be FHIR feedback, be assigned to Patient Care, and be owned by the Patient Care space. These answer three independent questions.

| Question | Record | Example |
| --- | --- | --- |
| Where does the issue live? | A space is a FHIR `Group`. The Task's `issue-space` reference selects the owner for space policy and role checks. A space can offer multiple trackers for creation. | `Group/cf-pc` |
| Which committee should discuss it? | The Work Group choice on the Task records responsibility. Imported Jira codes come from a [workgroup catalog](../src/workgroups.ts). A committee can exist without a corresponding space. | `pc`, displayed as Patient Care |
| Which process does it follow? | The Task's `issue-tracker` reference points to a `Basic` defining the issue prefix, workflow and field set. | `Basic/tracker-fhir` or `Basic/tracker-cda` |

For the public Jira import examined in R78, the FHIR tracker alone spanned 34 owner Groups including the catch-all. Patient Care had 3,636 FHIR and 76 CDA issues. Across trackers, 2,782 Tasks had a named workgroup and the catch-all owner. Changing a label or routing work to another committee must never silently transfer access. The [importer](../src/port/jiraSpaces.ts) checks the expected imported ID, key, unique match and name before assigning an owner. Unmapped or ambiguous cases stay in the fallback Group.

### Searching these relationships

In the issue workbench, `space = PC` means ownership, `workgroup = PC` means committee, and `tracker = FHIR` means process. Combine these explicitly when necessary. In the masthead and the space's issue list, a space is a starting point for discovery. Its pages belong to that space. Its issue list uses the [following rules](../client/issues/query.ts).

* A verified committee space such as FHIRI searches the associated workgroup across trackers. This includes readable legacy tickets with a different owner.
* The FHIR and CDA product spaces (`FHIR` and `CPF`) search their corresponding trackers across committees. The `CDA` space represents the CDA Management Group.
* Other spaces use the owner reference. A locally created space cannot acquire a committee binding by copying its name.

Each query still intersects the reader's actual permissions. Neither a space-to-committee mapping nor a tracker filter grants access. See [workflow authorization](workflows.md#who-can-change-fhir-feedback).

Today the stored workgroup index is derived from the label. The [proposed migration](community-model.md#sequence-and-cutover) replaces that field with a stable responsible-unit reference and retires the space owner as a source of issue authority. Compare old and proposed access before switching. Preserve historical ownership and issue keys.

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

For an investigation, compare `Task/{id}/_history` (what changed), `QuestionnaireResponse?subject=Task/{id}` (answers) and `Provenance?target=Task/{id}` (attribution). The [activity report](analytics-history.md) combines recorded changes with separate anonymous hourly counts. Stoke does not generate security AuditEvents from these data. Draft history can be pruned and deletion can remove related Provenance. These records have no tamper-proof retention guarantee.

## How ballots relate to issue decisions

A work group resolves an issue through its own workflow. [Imported ballot evidence](ballot-evidence.md) records a separate decision by a voter. Follow a child vote Task to its submission through `partOf`, to the specification issue through the vote link and from the submission to its ballot definition. The submission holds the overall position. Resolving a linked issue cannot change that position by itself.

The [Ballot Desktop plan and glossary](ballot-plan.md) describe the proposed cycle, registration, voting and reconciliation flows. The design separates a verified organizational appointment from a ballot registration and keeps the organizational coordination view narrower than the underlying voter records. Current imported Tasks and the demo simulation cannot establish official eligibility.

The demo stores each cycle as a Basic, each scheduled ballot as a Questionnaire and a registration with its evolving vote as a QuestionnaireResponse. A PractitionerRole identifies the capacity in which someone acts. The server checks the active window on each command. Tests advance a controlled clock across boundaries. The live demo uses server time. Administrative close freezes the effective responses and captures issue versions at close. A delayed close cannot establish which version was visible at the exact deadline. Official certification, notices and private membership data remain outside this demonstration.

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
