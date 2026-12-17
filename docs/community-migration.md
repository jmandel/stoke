# Migrating Stoke to one community model

**Delivery plan · December 15, 2026.** The [relationships](community-model.md#agreed-model) are agreed. The interaction below, FHIR contracts, migration steps and release gates are proposals. No production data has moved.

**The intended result** is one profile per person, one roster per organizational unit, one official home for each workgroup and accelerator, and one place to assign an issue. The directory, space sidebar, issue form, ballot, search results and agent all read those relationships through Stoke’s FHIR API. A correction at the source should be visible everywhere it applies.

Read the [import and refresh plan](community-import-plan.md), [product journeys](community-ux-plan.md) and [FHIR, PostgreSQL and search changes](community-engine-plan.md) alongside this plan. They ship together. The [model guide](community-model.md#6-account-administration-through-fhir) contains example FHIR operations for agents and account stewards.

## What disappears

| Today | Destination | Delete from the live path |
| --- | --- | --- |
| A person in the wiki, issue picker and membership export can be three profiles | One Practitioner, dated affiliations, optional sign-in and permitted contact details | Name-based joins, independently edited profile copies and separate directory downloads |
| A chair can be identified by a roster, scraped leadership text or a demo role | One verified appointment per term. Other evidence goes to review. | Parallel chair editors, implicit grants from attendance and demo credentials in real workflows |
| Space, workgroup string and tracker shortcuts each imply issue routing | A tracker, one optional responsible group and optional related spaces | Required issue space, editable Work Group text, first-space defaults, magic space keys and inferred authority |
| Several screens independently decide which issues are in a space | A named view using the same authorized query everywhere | Browser-only membership guesses, parallel lists and tracker-to-space back pointers |
| A directory row looks like a voting entitlement | Separate organizational membership, key contact, voting designation and registration | Inferred seats, follow choices or votes from names, labels, imported issue types or employment |

Keep immutable history and restricted import evidence. An old value may explain a past decision. It cannot drive new decisions. An index, inverse link or cached display name must be reproducible from the canonical records.

## One picker for groups and spaces

**Proposed interaction.** Use the same searchable list in the issue drawer, full page and create form. Start typing a name, code or alias. Collapse a unit and its official home into one result. Show a kind and a destination. A unit without a visible home remains selectable by its authorized organization record. A standalone space can be linked even when it represents no organization.

| User action | Result on the issue | Stored fact |
| --- | --- | --- |
| Assign Orders & Observations | **Responsible · Workgroup · OO** opens its home | One Organization reference |
| Assign FMG instead | **Responsible · Management group · FMG** using its registered kind | Replace the same reference |
| Link an accelerator’s home | **Related · Accelerator · [name]** | One explicit space reference |
| Link a standalone project | **Related · Project · [name]** or **Space** if kind is unknown | One explicit space reference |

The current action sets the intent. **Assign** offers eligible groups and replaces the single assignment after confirmation. **Link space** adds context. An accelerator can do either when the tracker allows it. Display the action and its consequence before saving. Classify links by the home's unit or the space's own kind. Sponsorship alone never turns a project into an accelerator.

For example, a FHIR issue assigned to OO can also be linked to a project and an accelerator. Its key, audience and assignee stay fixed. OO sees it in **Assigned here**. The other two see it under **Linked here**. If FMG takes responsibility, only the assignment moves. Do not automatically create a second link to the responsible group's home. If an explicit link already exists, show one destination with both relationships. Removing the link preserves the assignment. A home handover moves the group's navigation destination and leaves explicit links on the original space.

Apply the intersection of both audiences to links. A private project can point to a public issue without leaving a private name, ID, link count or trace in the public Task or its history. A public issue appearing in a private space remains public. A private issue appearing on a public page remains restricted.

## Evidence before estimating the cutover

The [source inventory](community-model.md#migration-evidence) covers 161,196 imported public Jira Tasks in the clone. The new read-only check covers **all** 161,576 current visible Tasks there. Every one has both tracker and space postings and 12,468 have multiple versions. Reconcile the additional 380 by origin and profile before choosing a converter. A global removal based on resource type alone would be unsafe.

The same check found 558,522 questionnaire response author references, 110,670 comment sender references, 72,343 page author references and 116,705 page mentions. All sampled reference categories resolved to visible Practitioners on this clone. This measures indexed references, leaving identity correctness, historic versions, free text, embedded links and restricted records to separate checks. Preserve stable IDs to avoid rewriting entire careers. Run `bun scripts/community-model-audit.ts links` on the disposable clone described in the [inventory instructions](community-model.md#reproducing-the-inventory).

## Delivery order and acceptance

Build in parallel against a **separate protected database**. Keep the existing installation authoritative until a single switchover. Each step produces reviewable evidence. Rehearse first with synthetic mixed-access fixtures, then with the imported corpus under its real access constraints. Disable real email, webhook delivery, background imports and credential use in the rehearsal.

| Step | Deliverable and dependency | Exit evidence |
| --- | --- | --- |
| 0. Inventory | Freeze the source manifest, mappings, FHIR definitions, existing routes, saved queries, current policies and benchmark workloads. Record every writer and external effect. | Count and hash each audience separately. Witness a restore. Explain skipped or conflicting IDs and document the owner of every unresolved case. |
| 1. Shared contracts | Build FHIR profiles, validators, protected commands, policy checks, database constraints and the minimum tracker workflow that can create a restricted identity case without a space. Generate synthetic fixtures for clients and importers. | A dedicated steward can resolve a case using only published FHIR operations. Public clients and generic writes cannot reach its contents or grant themselves authority. |
| 2. People and units | Import stable identities and organizations, create homes, map historical IDs, certify terms and membership, resolve privileged conflicts. Build person and organization views in parallel against step 1. | No name-only binding, home collisions, orphaned accepted references, invented seats or unreviewed privileged mappings. Merge, split, change jobs and reimport with the same outcome. |
| 3. Work and access | Convert current issues, references, policies, spaces, forms, calendars and ballots against step 2. Keep historical versions. Build the new search generation, agent contracts and product screens. | Compare each current key and each audience. No unexplained permission differences. Reassignment, private links, policy expiry, simultaneous seat claims and lost-response retries pass. |
| 4. Rehearsal | Connect every reader to the staged application. Rehearse migration, refresh, recovery and mixed load on the same release twice. | Repeatable reconciliation, no duplicate effects, approved differences, measured downtime and resource headroom, tests below and [browser journeys](community-ux-plan.md#cross-screen-release-checks) pass. |
| 5. Publish | Fence writes and switch application, database, FHIR definitions and workers together. Verify under read-only access before opening writes. | A signed run record identifies the exact source checkpoint, target release, comparison report, restore point and last safe fallback. |
| 6. Retire | Remove obsolete writers, UI controls, API descriptions, grants, projections, caches, seed paths and special cases. Archive conversion tools privately. | A clean install and full restore both work without legacy operational tables or writers. Old links still resolve as permitted. Unsupported legacy writes fail visibly. |

Start with a thin complete journey through steps 1–3. Provision one person with no login, verify one term, provision a unit and home, create and reassign an issue between OO and FMG, link a restricted project and read the result as a public viewer, a project member and a delegated agent. Revoke the term while the decision form is open. Require fresh authorization at submit. This exercises the hardest boundaries before scaling imports.

## Switching safely

1. **Prepare the target.** Restore a complete [operator backup](../src/engine/recovery/README.md) to an isolated environment. Preserve the source release and all original versions. Stage converted heads with source-version checks. Defer synthetic migration revisions until the corresponding source head is final so intervening edits cannot collide with migration version numbers. Keep target delivery disabled. Measure database, WAL, old and new indexes, attachments and backup space before proceeding.
2. **Prove catch-up.** Use the [offline catch-up procedure](../src/engine/generations/README.md#catching-up-an-isolated-generation-5-restore) on the verified generation 5 restore before any synthetic conversions. Compare a consistent source snapshot with the manifest by key, version, deletion, audience and content digest. Include non-resource state, drafts, binaries, receipts, bindings, revocations and queued effects. Recopy changed keys with every intervening version and recompute dependents. Exercise creates, deletes, scope moves, failed batches and a crash between stages. A timestamp alone cannot certify completeness. If the release cannot prove incremental coverage, use a fully fenced final snapshot and measure its longer outage.
3. **Fence every writer.** Pause edits with advance notice. Drain and persist collaborative drafts. Stop imports, agent writes, workers, retries and deliveries. Enforce the fence at the database, wait for in-flight transactions and take the final checkpoint. Run the proven reconciliation and apply pending conversions. Keep migration provenance distinct from user changes. Suppress synthetic notifications and preserve original delivery receipts. Abort on missing drafts, unresolved live privileges, active ballot disputes, drift or a missed maintenance window.
4. **Verify before reopening.** Compare source and target receipts, business history, links, file digests, effective permissions and saved queries. Check search indexes against current versions. Route only read probes to the target. Expire sessions and continuations bound to old authority, invalidate browser state and reject outdated write contracts. Confirm security and product checks with separate public, restricted and steward sessions.
5. **Recover according to the boundary.** Before the first new write or external effect, restore traffic to the frozen source, preserving any intervening revocations. After that boundary, fence the target and recover from its checkpoint and durable changes, replaying only verified missing operations with their original keys. Revalidate grants before pending deliveries. Never point readers back at a stale source. Rehearse this with an acknowledged vote, a withdrawn grant, a pending draft and a lost HTTP response. If target recovery cannot preserve them, keep writes closed.

## Proof required for release

* **Data.** Every input and every existing current record has a disposition and protected evidence. Each intentional omission, split or merge is accountable. Replaying the same import creates zero business revisions, messages, grants or duplicate votes. Every conflict that could change access, ownership or an active vote is resolved or explicitly held without granting authority.
* **Correctness.** Run the [model acceptance matrix](community-model.md#8-acceptance-before-rollout), source and browser checks plus the [engine gates](community-engine-plan.md#verification). Fail release for any unauthorized disclosure, unaccounted access expansion, silent ownership fallback, missing historical attribution or stale decision. Demonstrate old links, search, export and agent parity after a clean restart.
* **Operability.** Record before/after p50, p95, p99, errors, bytes, disk, lock waits and accepted writes on matched workloads. Set budgets from the baseline before tuning. Investigate any repeatable regression and block on missed budgets, timeouts, growing queues or dropped writes. Keep the measured operating envelope and outstanding exceptions with the release record.
* **Simplification.** Inspect code references, generated schemas and actual network traces. No active form writes an issue space or duplicate workgroup string. No live screen joins people by display name. One policy decision and one FHIR command handle a given action across UI and agents. Restrict historical readers to their explicit legacy purpose. Document new behavior in the main architecture, FHIR, space administration, ballot, search and agent guides as each feature ships.
