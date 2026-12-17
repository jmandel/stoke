# Community conversion on the full public Task snapshot

R87 used the R83 isolated database and the R84 reviewed unit packet. This measures the proposed conversion of the **public snapshot**. Private Tasks, live writes, authorization changes and a production import remain outside this test. The snapshots came from different points in time.

## Results

The read-only export used PostgreSQL's engine_reader role and public visibility under one repeatable-read transaction. It contained 161,645 Tasks, 49 Groups, 9 trackers and 2 Organizations. Of the 54 proposed official homes, 35 yielded reciprocal Organization and Group proposals. The other 19 could not be established on this snapshot. Do not infer that a missing public home is safe to create.

| Task outcome | Count |
| --- | ---: |
| One responsible unit | 51,188 |
| Explicitly unassigned | 106,401 |
| Unit or home unresolved | 2,672 |
| Source needs review | 854 |
| No mapping and no Jira browse identifier | 449 |
| Imported evidence differs | 66 |
| Source identifies a title instead of a group | 15 |
| **Total** | **161,645** |

The 157,589 proposals remove legacy placement only when the source, tracker and previous routing agree. The 4,056 other Tasks stay unchanged. Resolve missing homes before individually reviewing thousands of blocked Tasks. The 449 unmapped records lack a Jira browse identifier. That alone does not establish their origin.

In the opposite direction, 161,196 of the 161,255 reviewed source issues had a corresponding Task. The other 59 comprise 56 FHIR and 3 BALDEF issues. Verify their import and visibility in a synchronized snapshot before drawing conclusions. Do not recreate an issue on this evidence.

## Reproduction and controls

Use [the offline converter](../scripts/community-resources.ts) with the arguments in [the resource rehearsal](community-resources.md). Keep all raw exports, receipts and candidate files in private storage. Export with a separate, memory-limited client and a bounded cursor. R87 used 128 rows per fetch. A previous buffered export inside the database container exhausted its memory and interrupted another rehearsal.

The converter verifies the unit packet, validates each public head and counts duplicate identifiers before conversion. It checks ordered keys, scope, versions and exact body digests again on the second pass. Changed inputs fail the run. The command discards incomplete output. A separate outside-snapshot file lists reviewed subjects missing from the supplied heads. On a deliberate sample those omissions are expected.

Two complete runs before adding the reverse coverage file took 103 and 104 seconds. Their proposals, receipts, conflicts and summaries were identical. A separate Python reader checked every input digest, matched each proposed issue to the Jira ID and reviewed responsibility, verified that its target Organization was proposed, and compared the whole resource with only the documented routing changes applied. Decimal values were compared without binary floating-point conversion. The prior 1,203-head sample also retained every candidate body and receipt. Its newer proposal envelopes include the contract version.

## R88 · Separating the historical inventory from new homes

The public space list excludes all 19 missing homes. Six would cover every one of the 2,672 unresolved Tasks. Europe accounts for 1,261, Australia FHIR 1,046, AU Core 110, Australian eRequesting and TSC one each, and US Realm 253. Each Task was originally routed to the Jira fallback Group. Including the six homes in a reconstruction of the original lookup would misidentify the old space on 2,419 Tasks.

For an offline scenario, append `--additional-homes groups.ndjson` to the converter command. This uses the same head format and public-only checks. Only Group keys already specified in the reviewed unit plan are eligible. They must be absent from the historical snapshot. The command records a separate input digest, validates the Groups in both passes and excludes them from the original Jira space lookup.

Six explicitly synthetic stand-ins yielded 41 reciprocal home pairs and 160,261 Task proposals. A separate reader verified identical bytes for all 157,659 prior proposals, including the 70 home resources. Every additional Task corresponded to a prior unresolved unit and removed the exact legacy fallback. The 59 absent source subjects remained identical. The 1,384 other Task conflicts and 13 missing homes remain unresolved. These figures are conditional on the scenario. No official home, access or public allowlist was changed. Verify the real Groups and authority to publish their metadata independently of the wiki contents.

All 66 drift cases correspond to a later source revision, including three workgroup changes and 38 issues with newer comments. Check for local edits before a preserving refresh. The 56 missing FHIR issues postdate this snapshot. The three missing BALDEF drafts appear in both source exports. The [source review](#public-dependency-audit) found no Jira security restriction on those issues.

The R88 review also caught an input integrity gap. A partial FHIR resource could pass the old home check. The converter now rejects SUBSETTED records and implicit rules on all inputs before proposing changes, including Groups in the supplemental file. The guarded full replay reproduced the previous scenario byte for byte. A separate checker verified input and output hashes, original receipt order, the complete body of every additional Task against its reviewed Jira ID and assignment, both sides of every new home link, the 1,397 remaining holds (1,384 Tasks and 13 homes) and all 59 outside-snapshot subjects.

## R89 · Isolated placement database

A separate offline reconstruction of the 19 absent spaces produced the same Group proposals in three runs using frozen Confluence sources. Their homepages and versions match the earlier inventory. The site's administrators still need to establish who may see each space. Keep these proposals out of public inputs. A public Task or Organization cannot grant access to a home.

Use a private copy of the source with the placement search catalog applied. The test starts a disposable PostgreSQL 16 instance. Allow several GiB of memory for the database and import process. Supply the SHA-256 of the **conversion** summary recorded during independent review. The unit review summary holds counts only. Computing a fresh hash from the candidate at load time would defeat the check.

```sh
bash scripts/engine-check.sh --community-snapshot \
  "$heads" "$conversion_dir" "$unit_review_dir" "$approved_conversion_sha256"
```

The [checker](../scripts/community-packet-check.ts) verifies the five review files, replays unit and issue resolution against the supplied heads and reconstructs the four ordered output digests. It rejects supplemental home scenarios. The [loader](../scripts/engine-community-snapshot.ts) consumes those replayed hashes, checks the receipt for every input and preserves each original body. It adds one revision for each changed Task and Group. PostgreSQL computes the original revision digests. The native FHIR reader checks home lookup, assignment membership, pagination, modification order, totals, sample historical reads and denial without a scope.

The first pass through the complete original public snapshot produced 161,740 heads and 319,364 revisions. All 51,188 assigned Tasks were accounted for over 125 result pages. The 106,401 explicitly unassigned Tasks and 4,056 unchanged holds were separate in the receipts. The source supplies current heads only. These revision counts include the preserved inputs and new projections, excluding earlier history. This rehearsal does not establish production authorization or a migration window. The separate restricted browser fixture exercises access changes.

The guarded rerun on the frozen snapshot took 601 seconds including input replay, indexing and checks. It reproduced the first totals, matched all 161,705 original bodies by SHA-256, checked 31 historical reads and verified 64 modification-sorted queue pages. There were 35 home lookups. Reads without grants returned no homes or issues. A subsequent small run checked the final handoff of in-memory replay digests and lossless historical parsing. The full rerun preceded those last two changes.

## Public dependency audit

The historical public exporter dropped three BALDEF issues by applying a blanket draft filter across FHIR resource types. Draft is a ballot definition workflow state. None of the three appears in the Jira restriction list or has a security level. The surviving responses contain ballot metadata and aggregate counts. The sole note was generated during replay. We found no evidence of confidential ballot submissions. Independently filtering each response or Provenance by its own status left nine dependents in the prepared set. An offline reverse traversal of all ten bundles found no further incoming local references to this set. Three of the six Provenance records also refer to the affected responses.

The [loader](../scripts/engine-public-load.sql) now checks the owners of comments, form responses and Provenance, including local entity references and exact target versions. It rejects a batch before the first insert if any required owner is absent. Publication still requires upstream eligibility checks. A reference alone cannot establish that an otherwise present owner is suitable for publication.

A disposable PostgreSQL 16 test projected ownership fields, keys and versions from the ten verified bundles. It examined 2,230,289 revisions of 2,201,143 resources. The audit failed on the original projection. After excluding all nine keys, the same audit passed in 120 seconds. This is a check of the ownership graph only. No prepared release artifact changed. That removal was a diagnostic experiment. Preserve the nine records and regenerate the three missing owners from the unrestricted Jira issues. Recheck exact reference versions before promotion. Never grant access to a restricted parent to satisfy this check.

## R91 · Imported issue journey

In the placement build, the Issues tab and scoped discovery use the same responsible unit as the assigned queue. For an official home, the navigator compiles `responsible = FHIRI` using the visible Group’s home-unit reference. The FHIR request is `Task?responsible-unit=Organization/<unit-id>`. It spans trackers subject to the reader's grants. An unresolvable or ambiguous home fails the query. Existing searches for a literal legacy space or custom work group still retain their earlier meanings. A visible unit with a hidden home gives no home link. The page editor’s `in this space` issue lists use the same mapping on official homes.

Run the browser check against a frozen conversion packet in a checkout with placement search installed.

```sh
bash scripts/engine-check.sh --community-snapshot --browser \
  "$heads" "$conversion_dir" "$unit_review_dir" "$approved_conversion_sha256"
```

Choose a sample with at least six assigned issues in the busiest home, visible trackers, and at least one assignment elsewhere for the negative scope check. The test opens local Chromium sessions at 1,366 and 390 CSS pixels. It checks discovery, the responsible group link, ordered issue keys and statuses, the full navigator and Back. The sample contains 1,203 source heads, 35 unit and home pairs, 1,064 assignments and 79 held Tasks. The busiest home has 300 issues. The full navigator returned 50 rows on page one. The issue labels matched the original Task codings even for trackers with no workflow definitions in the sample. This test contains no Practitioner or Composition inventory. The byline and access revocation cases run separately.

Use `bash scripts/engine-check.sh --workspace --community-journey` for the synthetic three-identity flow. It includes a private home, a second protected tracker, a direct link from the queue into the full list, a shared search opened after reload, cursor expiry, reassignment and live grant changes.

## R96 · Recovering the three missing ballot definitions

The initial import needs two different checks. [Jira selection](../src/port/jiraExport.ts) rejects restricted records, including a security veto in an older supplied export or raw search result. An unrestricted ballot definition can legitimately have workflow status Draft. Preserve that status in the bulk mirror. The [public converter](../scripts/engine-public-load.ts) accepts a draft Task carrying an issue key after source approval. Other unpublished drafts stay out. Eligibility must be checked before export, including for historic revisions.

For the frozen export with missing owners, the [offline recovery tool](../scripts/recover-jira-parents.ts) accepts the private Community inputs directory, original compressed bundle directory, previously reviewed missing-owner inventory, independently pinned SHA-256 of that review, and a new directory under an owner-only private parent. The review records the bundle manifest digest, excluded Task keys and dependent keys. Use the original actions and provenance bundles, before diagnostic exclusions.

```sh
umask 077
bun --no-env-file scripts/recover-jira-parents.ts \
  "$INPUTS" "$BUNDLES" "$REVIEW" "$REVIEW_SHA256" "$OUT"
bun --no-env-file scripts/engine-public-load.ts < "$OUT/resources.ndjson" > "$OUT/preflight.csv"
bun test scripts/recover-jira-parents.test.ts src/port/jiraExport.test.ts
```

This replay handles only the reviewed shape of simple, unassigned ballot definitions with one author. The flattened Jira document omits the ballot product. Jira selection recovers that field from the matching raw search revision. The bulk planner rebuilds the Task and the original creation form and edits. The response and both Provenance bodies must agree after accounting for HAPI-assigned IDs, versioned targets and metadata. The shared transaction timestamp supplies the original import date and lastUpdated. Existing owners, ambiguous authors, mismatched versions, different form content or security vetoes stop the run.

All three recovered Tasks passed the public converter without normalization. All nine retained dependents matched, including every version-specific target. A placement check on the three Tasks and 60 non-Task heads from the frozen issue snapshot proposed all three as unassigned with no holds. The raw historical Task bodies were unavailable for byte comparison. Treat these as reconstructed v1 owners and retain the separate receipt. The 56 later FHIR issues remain a separate snapshot difference.

Use `heads.ndjson` for offline conversion and `resources.ndjson` for load preflight. Include each owner once, ahead of its existing dependents or in the same batch. The script never writes to a server. Before promotion, review the source and output hashes, rerun the complete ownership audit on the assembled release, and verify access independently.

## R96 · Separate home visibility and replay of missing parents

The isolated trial added [explicit restricted homes](community-organizations.md#a-unit-whose-home-is-missing-from-the-public-snapshot) for 19 units. It retained 13 restricted organizations and treated six units already named on public Jira issues as public for this trial. No live audience changed. The trial resolved 2,672 previously held issues. An independent check compared source hashes, retained fields including exact decimals and the visibility of home links.

The PG16 run used the original 161,705 heads before adding the three missing parents. It verified 53,860 assigned Tasks, 106,401 unassigned, 1,384 unchanged holds, 54 homes, 87 queue pages and 37 historical samples. Desktop and phone checks at 1366 and 390 pixels covered issue discovery, the queue, navigator, Back and all six cases where a responsible organization is visible while its home is hidden.

The separate [restore plan](community-build.md#build-and-verify) produced 161,708 heads, 160,264 proposed Tasks and 56 outside the snapshot. The first 160,369 proposals including units and homes matched byte for byte. Only the three reconstructed Tasks followed them. The conflicts file was identical. Holds comprise 854 source reviews, 449 missing Jira identifiers, 15 source titles and 66 issues with drift. Full history and intervening writes still need a combined restore and reference check.

## Separating issue placement from content refresh

The clean R97 replay used 161,258 public heads. These were **161,199 Tasks**, 48 Groups, 9 tracker Basics and 2 Organizations. The 160,264 proposed conversions include the three recovered BALDEF parents. Another 935 Tasks stayed on hold. The source has 56 more FHIR issues outside these heads.

The [historical placement check](../scripts/community-placement.ts) revisits the 66 holds caused by newer Jira revisions. Run it after the [private conversion](community-resources.md) against a sealed, earlier Jira export. Keep both digests with the review. The first pins the conversion's `summary.json`, which binds the current unit packet, input receipts and conversion results. The other pins the earlier SQLite file in its entirety. A WAL or journal requires a consistent snapshot first.

```sh
umask 077
bun scripts/community-placement.ts "$HEADS" "$CONVERSION" "$UNIT_PACKET" \
  "$CONVERSION_SUMMARY_SHA256" "$EARLIER_DB" "$EARLIER_DB_SHA256" \
  "$PRIVATE_ROOT/at-import.json"
bun test scripts/community-packet-check.test.ts src/port/communityResources.test.ts
```

For a restored build, use `recovery/issue-heads.ndjson` as the heads and `issues/` as the conversion. Use the exact reviewed `inputs/units/` from that build. The earlier source needs the Jira issues, restricted keys and raw search records. It need not include directory data.

Stoke looks up the earlier Jira key and numeric ID at the exact exported revision for each affected project. It checks the same reviewed tracker and work group at both endpoints. A changed route, missing raw match, restriction, different Task stamp or Task version beyond 1 blocks the historical proposal. The ordinary checks for unique identifiers, home, audience and legacy fields still apply. The [packet verifier](../scripts/community-packet-check.ts) must reproduce all four original result files before any historical output is written.

The private output contains both mappings and a candidate body preserving the original source timestamp, Task content, assignee and scope. The 63 historical candidates include **59 assigned FHIR**, two unassigned FHIR and two unassigned UP. Three further FHIR issues gained a group after import and require the actual newer revision. Two runs produced identical output bytes. An independent comparison checked every candidate against the input digest and the complete body with only legacy placement replaced.

This gives 160,327 proposals and 872 outstanding holds **for placement at import**. All 66 still require a preserving source refresh before use as current data. The endpoint check makes no claim about intervening edits. The historical file stays separate from the current conversion and cannot authorize a write.

### Outstanding responsibility decisions

* Six historical codes cover 854 FHIR issues. Of these, 848 have Task status completed or cancelled. The six active cases include five for Publishing and one for Community-Based Care and Privacy. Confirm dated responsibility and transfer of open work before using any [successor unit](community-organizations.md). A merger notice alone cannot establish the responsible group for a particular issue.
* The HL7 Director title covers 15 FHIR issues, ten still active. Review these individually or agree an explicit triage policy. A title supplies neither a unit ID nor a named assignee.
* Three FHIR assignments changed in the source. Refresh these jointly with workflow history, comments and attribution, and resolve any local edits first.

### Homes and tracker policy coverage

The reviewed 54 homes represent 35 workgroups, 8 committees, 6 accelerators, 4 management groups and 1 region. Of these, 35 match existing Groups and 19 have **proposed** restricted homes. Six of those 19 units would be publicly identifiable independently of home visibility. The remaining 13 unit identities would be restricted. Confirm both audiences before provisioning.

| Imported tracker | Workflow | Reviewed routes | Assigned | Unassigned | Current holds |
| --- | --- | ---: | ---: | ---: | ---: |
| FHIR | FHIR feedback | 37 | 51,692 | 644 | 933 |
| CDA | FHIR feedback | 10 | 2,168 | 45 | 0 |
| UP | UTG proposal | 0 | 0 | 784 | 2 |
| HTA | HTA | 0 | 0 | 166 | 0 |
| PSS | PSS | 0 | 0 | 1,087 | 0 |
| BALDEF | Ballot definition | 0 | 0 | 456 | 0 |
| BALLOT | Ballot | 0 | 0 | 103,222 | 0 |

The counts use the ordinary conversion before adding historical candidates. Count `review.units[].routes` by tracker, then group proposed Task bodies by `issue-tracker` and presence of `responsible-unit`. Check each Basic's `tracker-workflow` reference. The two other tracker Basics are FMG and REQUEST, outside the seven-project Jira import.

The import creates **zero protected grants**. Public heads cannot establish whether separate protected policies exist elsewhere. Only FHIR and CDA point to the workflow supported by the [scoped feedback actions](workflows.md). Before activation, verify the deployed forms, [intake policy](../src/community/intake.ts), [reassignment and individual action policies](../src/community/authority.ts), eligible organizations and current verified appointments. An assigned-unit-only reassignment rule cannot route an unassigned issue. Choose a permitted triage path before allowing creation. The other five workflows need their own review. An unassigned ballot record has no implied feedback triage process.

## Preserving newer Jira content

Use the [offline refresh](../scripts/community-refresh.ts) after the historical placement check. It accepts a frozen restored Community build, the earlier sealed Jira database and the exact historical result. Pin the build's `manifest.json` and the historical result separately. Keep the output private. It contains source account keys and change details.

```sh
umask 077
bun scripts/community-refresh.ts "$RESTORE_RUN" "$RESTORE_MANIFEST_SHA256" \
  "$EARLIER_DB" "$PRIVATE_ROOT/at-import.json" "$AT_IMPORT_SHA256" \
  "$PRIVATE_ROOT/refresh.json"
bun test src/port/communityRefresh.test.ts scripts/community-refresh.test.ts src/port/jiraExport.test.ts
```

`RESTORE_RUN` is the directory containing the completed build manifest, `recovery/` and `issues/` under the private root's `runs/` directory. Preserve the matching `inputs/` sibling of `runs/`. The two pins cover the source files, public heads, selected mappings, conflict set and original receipts. The script rechecks both raw Jira and flattened source revisions. When selecting a small slice it still checks other matching issue IDs in the requested projects and applies the [shared restriction veto](../src/port/jiraExport.ts).

[Refresh review](../src/port/communityRefresh.ts) requires the older history and comments to be exact prefixes of the later lists. It checks completeness, event order, raw account keys, source IDs, times and changed items. The private result retains each additional event and its original fields, plus IDs and hashes for added comments. Retrieve comment bodies from the frozen source when reviewing them. Held issues receive no partial Task update. A conflict in the source identity or history itself can also prevent recovery of the event evidence.

Only an isolated **Grouping** edit can currently produce a Task proposal. Every recorded before and after value must agree with the previous step and the two exports. An unchanged status entry with matching IDs and labels stays in the evidence and produces no transition, following the existing [source move rule](../src/port/supplementalJira.ts). Stoke preserves the original Task's tracker, assignee, scope, workflow state and unrelated fields. It replaces the validated grouping values and search tokens, updates the source timestamp and records the existing Jira importer as the writer. The source author's Jira key stays in the private evidence. It creates no Practitioner link, vote, appointment or policy.

The historical body already carries the checked placement. Each refresh candidate contains a current-content Task body and the original `before` precondition. No service consumes this file automatically. A future writer must recheck scope, version and exact body digest in the write transaction, append a new version, preserve the original history and retain the reviewed event evidence. A later local edit requires another review. The original version in the candidate's metadata is a precondition, never a version to overwrite.

### R104 private replay

Three runs produced byte-identical private results. An independent reader checked all 85 intervening events, 18 added comment IDs, each accepted Task's receipt, source timestamps, grouping labels and search tokens, and all unrelated Task fields. The last run used 668 MiB of peak resident memory.

| Outcome | Tasks | New events | Added comments |
| --- | ---: | ---: | ---: |
| Grouping refresh proposed | 50 | 51 | 0 |
| Assignment change with other edits | 3 | 11 | 2 |
| Other edits needing review | 13 | 23 | 16 |

One issue changed grouping twice. The historical record preserves both changes. Another included an unchanged status marker. All 50 proposed Tasks belong to FHIR. Of the 13 other edits, 11 belong to FHIR and two to UP. Review workflow transitions, comments, assignee changes, links and votes with their dependent resources before accepting updates. These 50 proposals would bring the current-content count to **160,314**, leaving **885** holds. The original conversion remains unchanged. The 56 absent subjects require a separate intake.

## Replaying a reconciled snapshot

Use the shared [Community build](community-build.md) with the reviewed unit packet, identity policy, public recovery inputs and both frozen Jira exports. Use a new run name. Review the private result and retain the SHA-256 of the completed manifest separately. Supply that digest as `MANIFEST_SHA` when replaying the accepted run.

```sh
umask 077
bun --no-env-file scripts/community-build.ts "$ROOT" "$RUN" --plan=reconcile
R="$ROOT/runs/$RUN"
sha256sum "$R/manifest.json"
```

The [replay](../scripts/community-reconcile.ts) recomputes all placement decisions, input receipts, holds and source changes before opening a database. It compares the private report and counts to the pinned manifest. The loader consumes the recalculated changes in memory. Editing a report cannot inject a Task. A changed version, source digest or scope invalidates the comparison. Existing source versions and all unchanged holds remain intact.

```sh
# Walk the combined proposals without writing a database.
bun --no-env-file scripts/engine-community-snapshot.ts --check-only --reconciled "$R" "$MANIFEST_SHA"

# Load a disposable PG16 instance and check history, search and visibility.
bash scripts/engine-check.sh --community-snapshot --browser --reconciled "$R" "$MANIFEST_SHA"
```

The database run includes a direct read of every refreshed Task, its prior version and an access check for both. It checks that grouping searches find the current labels and exclude removed labels. The ordinary four-argument command continues to exercise the original conversion. The quick regression test uses two small SQLite exports and a PG16 reader with scoped access.

```sh
bash scripts/engine-check.sh --focus scripts/community-packet-check.test.ts
```

Only a verified grouping change can replace an `issue-drift` hold. A changed assignment, other source edits or an incomplete history remain private review items. Neither path applies changes to a live system. The separate site staging step copies only the approved directory artifacts.

### R108 offline results

The first file check failed on the very first Task. Its tracker appeared later in the original export. The loader now collects distinct tracker references and checks each against the complete set of source heads before committing. The small PostgreSQL test includes that ordering, a previously populated grouping, a withheld Task and checks for changed evidence.

On the current policy, the full file check passed for 161,258 source heads. Of 161,199 Tasks, 53,910 have an assigned unit and 106,404 have none in the proposals. Another 885 retain their original versions pending review. All 66 refresh decisions matched the previous independent comparison. The earlier and current identity policies yielded the same issue decisions. The isolated PostgreSQL 16 run and browser checks passed in 570 seconds. The resulting database had 161,331 heads and 321,680 versions. Each of the 50 refreshed Tasks passed FHIR read, history, access and grouping checks. The run traversed 87 queue pages across 54 homes. For the six publicly visible units with restricted homes, desktop and mobile showed responsibility without linking to a restricted space. Discovery, the responsible home, queue, navigator and Back also passed at both widths. The run excluded live edits and used a disposable database.

### Rehearse action policies on imported issues

Using the same private run and manifest digest, run the [policy comparison](../scripts/engine-community-policies.ts) on a separate disposable PostgreSQL instance.

```sh
bash scripts/engine-check.sh --community-policies "$R" "$MANIFEST_SHA"
```

The check reconstructs the converted snapshot and compares every assigned tracker and unit pair with the reviewed routes, including a check for unused routes. It samples one converted issue per pair. In a fresh database the maintenance operator provisions all decision policies, first for the responsible group and then for any eligible group. The workflow login checks every supported decision on those samples with a synthetic chair of the responsible group, another eligible chair if available and a chair outside the tracker’s set if available. The samples carry the imported Task content with fresh fixture versions. No imported person receives a grant.

These checks isolate the permission decision. A positive answer alone does not authorize a transition from the current state. The [restricted HTTP tests](../src/engine/service/reassignment.test.ts) separately exercise forms, transitions, concurrent transfers, revocations and response recovery. Production policy choices and verification of actual appointments still require review.

The R109 run found 53,910 proposed assignments across 37 FHIR and 10 CDA tracker and unit combinations. All 47 had a sample and every sampled organization was eligible in its tracker. The two trackers shared the FHIR feedback workflow. Each mode passed 1,872 authorization checks over 18 different decisions. The 37 FHIR routes included every sampled unit. CDA supplied the cases with an outside chair. No other tracker acquired a rule.

## R111 incremental issue intake

The [intake command](../scripts/community-intake.ts) compares a completed reconcile run with an audited identity run. Retain both private manifests and their approved digests. The runs must refer to identical source and people exports. The same run can supply both when the policy and conversion were built together. Use a fixed UTC import instant with milliseconds on replay.

```sh
umask 077
bun --no-env-file scripts/community-intake.ts \
  "$RECONCILED" "$RECONCILED_SHA" "$PEOPLE_RUN" "$PEOPLE_SHA" \
  "$IMPORT_INSTANT" "$PRIVATE_DIR/new-issues.json"
bun --no-env-file scripts/community-dependents.ts "$RECONCILED" "$RECONCILED_SHA"
```

The first command regenerates the absent subjects through the [conversion verifier](../scripts/community-packet-check.ts). Each issue needs a unique Jira key, source URL and numeric ID, an existing tracker, a supported mapping and reviewed people. The [planner](../src/port/communityIntake.ts) checks the raw and flattened source history and uses the ordinary workflow simulator. A confirmed empty changelog can support an issue still in its creation state. A missing or truncated log, an invented step, ambiguous attachment evidence, a structured link requiring separate resolution or a mismatch in the resulting content prevents that proposal. FHIR and CDA feedback are the initial supported projects. Other projects require their own workflow checks.

The Jira snapshot contains attachment metadata only. For one attachment, the planner accepts a single add event when the author, identifiers, timestamps and file metadata agree across the available records. The Task carries the boolean `source-attachment-unavailable` extension. Stoke shows the omission by the description and preserves the author's text. The importer adds no file link, filename, synthetic comment or placeholder download. Multiple files, removals, restrictions or inconsistent evidence still require review. Absence of the extension on older Tasks gives no assurance of file coverage.

A later offline replay with the R129 pins and import time checked 2,230,289 historical revisions. All 56 new subjects and 16 replacements passed intake review. All 70 existing transaction receipts matched. The additional transaction for FHIR-60148 preserved its description exactly and included a Task, three questionnaire responses and four Provenance records. The spreadsheet itself remains missing. This check covers intake only. The earlier placement results below describe their original runs.

Each proposal includes the Task, comments, forms and version-specific Provenance. The importer owns the final snapshot adjustment. The Task retains Jira's source update time. Proposals carry an optional responsible organization separately from the tracker and assignee. The temporary space and workgroup field are absent. The check scans the pinned public history for collisions with every proposed resource key and for required people, trackers, workflows and active forms. The placement check covers proposed organizations. This is a private plan. The source hash is evidence for replay. Before a real import, recheck the destination, exact versions, current references, visibility and edits in the write transaction. Never send this file to a site installer.

The second command reproduces the older time-based refresh on the held existing Tasks and compares it with a replay of only the verified new events. It uses placeholder actors for analysis and never emits importable resources. For an ordinary mirror refresh supply `--previous-db` with the earlier closed Jira export. It must match the existing import stamp. A changed prefix, changed text or workgroup, or ambiguous cutoff without prior evidence leaves the issue for review. Keep both the raw source prefix check and the separate dependent ownership checks for migration.

The R108 source and R111 identity overlay produced 54 create proposals for 56 missing subjects. Fifty have a responsible group and four are unassigned. The 406 proposed resources include 142 QuestionnaireResponses, 203 Provenances and seven Communications. No ID collided in 2,230,289 archived revisions. Six active forms, nine other existing dependencies and four proposed public units covered references. FHIR-60148 needs its attachment and FHIR-60192 needs review of a field edit outside a workflow step. These new subjects are separate from the 885 holds in the earlier cut.

On the 16 existing issues, five comments and eight older history entries had times later than the rounded parent timestamp. Replaying a verified prefix avoided five repeated comment writes and five repeated creation records. Both paths produced identical Task bodies and 19 identical responses. The comparison also detected an omitted summary and description, stale space placement on three transfers and vote changes outside the projected fields of two UP issues. Two link changes have a shared administrator as source. Preserve those attributions separately. None of these 16 has been applied.

## R112 existing issues and numbering

Use the same intake command with `--updates` to review existing issues alongside new ones. Keep the proposal file private. It contains raw FHIR content and source references. The script opens no destination connection.

```sh
umask 077
packet="$PRIVATE_DIR/issue-changes.json"
bun --no-env-file scripts/community-intake.ts \
  "$RECONCILED" "$RECONCILED_SHA" "$PEOPLE_RUN" "$PEOPLE_SHA" \
  "$IMPORT_INSTANT" "$packet" --updates
STOKE_INTAKE_PG_REPORT="$packet" \
STOKE_INTAKE_PG_SHA256="$(sha256sum "$packet" | cut -d' ' -f1)" \
STOKE_INTAKE_PG_HEADS="$RECONCILED/recovery/issue-heads.ndjson" \
bash scripts/engine-check.sh --focus scripts/community-intake-pg.test.ts scripts/community-packet-check.test.ts
```

The [update planner](../src/port/communityUpdate.ts) targets the remaining drift holds in the reconciled snapshot. It compares the first public Task revision to the two frozen Jira cuts, reuses the verified historical assignment, checks the destination separately and verifies the source change history. It requires a lossless round trip of the old Task. Unchanged text retains its original rendering. New authors and changed assignees need reviewed identities. A changed link, unsupported field or missing binding holds the entire issue. Both creation and update use the active form versions from the export. The planner leaves the original conversion and its holds intact.

The [database check](../scripts/community-intake-pg.test.ts) seeds the original Tasks, the affected tracker and the eight referenced forms in disposable PG16. It uses inert Practitioner and Organization dependencies, plus the local workflow and field set. Existing dependents remain in the frozen archive. The test checks for ID collisions in the packet and exercises conditional writes, stale versions, retries, rollback, versioned reads, search and index verification. The Task must be version 1 at entry. Each update makes one new version. New child IDs must be vacant. Provenance targets the actual Task or child version in the transaction.

**Numbering.** Source numbers remain reserved even when the corresponding issue awaits review. Before opening a restored destination for writes, compare all historical logical IDs, issue identifiers and source URLs with the packet under a write fence. Check the original tracker and Task bodies, scopes, versions and current dependent records. A generic create condition checks a resource ID only. It cannot ensure uniqueness of an issue key across IDs or exclude a deleted older owner. The offline migration role conditionally advances the original tracker counter to the highest new source number when necessary. Runtime filing advances by one. In the isolated test the runtime role received a database denial for the bulk change. Exact migration retries preserved the same number.

**Observed locally.** The R108 and R111 combination still yielded the same 54 create packets. The archive scan checked 2,230,289 revisions including historical Task identifiers. Ten of 16 existing Tasks passed, including two assignments from an unassigned state. The ten carry 10 new comments, 13 transition responses and 35 Provenances. Two remaining issues require identity review, two share an administrator-authored link change and two contain unmapped UP vote changes. The FHIR counter advanced from 60144 to 60200. The isolated test verified 474 writes to issues and dependents, one tracker revision and 5,694 index terms. This does not exercise intervening changes to a full restored destination. Recheck those before release.

### R113 classification and attribution

Run the same combined command with the frozen R108 inputs and the reviewed sites-113 manifest. The two additional bindings resolve a mention and a new assignee. The [create planner](../src/port/communityIntake.ts) also accepts a narrowly verified classification assignment after a FHIR resolution. Require the two original events, unchanged resolved status, matching raw option and exported value, strict chronology and reviewed actors. Retain the original resolution answers. Record the later change as UPDATE Provenance with the source changelog identifier. Uncertain or mixed edits stay under review.

The archived scan covered 2,230,289 revisions. All 54 previous create proposals and ten previous update proposals reproduced unchanged. The 67 accepted Tasks carry 158 responses, 253 Provenances and 20 Communications. The coordinator checked 21 history entries and 13 comments across the 12 updates against the source. Disposable PostgreSQL 16 verified 498 writes, a separate tracker reservation and 5,999 terms. All 22 database checks passed. The test supplies original target Tasks, pinned forms and stand-ins for external references. The remaining holds are one missing attachment, a link affecting two Tasks and two UP vote edits.

### R114 linked issues and consensus review

Use the same combined command with the sites-114 identity manifest. The optional private input `recovery/shared-accounts.json` is an array of reviewed Jira account objects with exact `key`, `name` and `displayName`. Its SHA-256 is sealed in the identity manifest. A personal binding that conflicts with a shared key or handle stops the run. Without a reviewed match, the link stays on hold.

The [link review](../src/port/communityLinks.ts) matches both new Link histories, the outbound duplicate fields, the referenced issue and the separately recorded human decision. Only the outbound Task stores the edge. Both source events survive as Provenance with their own timestamps and reciprocal changelog IDs. [Transaction grouping](../src/port/communityTransactions.ts) keeps all connected updates and their dependents in one FHIR transaction. The report records the subjects and bundle digest. At application time recompute the proposals from pinned inputs, verify destination ownership and versions and retain the write fence. A digest alone grants no authority to import.

The [UP review](../src/port/communityVotes.ts) compares the current and earlier raw and flattened exports with each append-only positive count and list change in Consensus Review. Author attribution is based on the source event account. Preserve aggregate changes and flags in the event description and the overall requirement flag on the Task. Opaque voter strings stay in the private evidence. The importer creates no ballot submissions, roles or voting privileges.

The full scan retained all 55 earlier creates and 12 updates, then added FHIR-60105, FHIR-60109, UP-782 and UP-893. The disposable PG16 check wrote 71 Tasks, 163 responses, 25 comments and 275 Provenances in 70 transactions, plus the separate counter reservation. It read back 6,410 terms. Stale versions on either side rejected the entire linked transaction. Exact retries preserved history and dependent IDs. External dependencies still use the isolated fixture. FHIR-60148 remains held.

## R115 · Historical routing

Both source cuts agreed on 854 former-group cases and 15 title cases. The [private review](community-organizations.md#preserve-former-routing-on-closed-feedback) proposes preserving the literal option on the original Task revision for 795 closed issues. The new head removes the generated space and workgroup fields. It retains the assignee and every other business field. No current Organization, home, chair power or login is inferred. This offline decision can be withdrawn by removing the relevant review entries before rebuilding.

| Historical Jira code | Proposed | Still held |
| --- | ---: | ---: |
| `mnm` | 471 | 4 |
| `cbcc` | 266 | 53 |
| `pubs` | 4 | 5 |
| `hsi` | 36 | 2 |
| `templates` | 12 | 0 |
| `fgb` | 1 | 0 |
| `director` | 5 | 10 |

The first pass caught 471 failures caused by using the uppercased Stoke key in a case-sensitive source URL. The [importer](../scripts/port-confluence.ts) and replay now share the same key conversion. Both source extensions must keep the Confluence spelling, for example `MnM`. The approved home and imported Group ID still have to match.

A separate reader compared the full 161,258-head input against the previous cut. All 160,372 previous proposal lines, input receipts and 56 outside subjects were byte-identical. Each new proposal came from its pinned head with exactly the two expected removals. The loader replay verified 161,059 proposed Tasks before refreshes. In an isolated PostgreSQL 16 test of the 795 changed Tasks, FHIR reads recovered the original v1 content, v2 kept each owner and omitted current responsibility, and neither version was readable without a grant. Current searches had no legacy workgroup tokens on these Tasks. The index comparison covered 29,197 terms.

Of 74 remaining routing holds, 16 are active, 46 are Applied and 12 have an unusual disposition or missing resolution. One of the 12 also has a second revision. Keep them for review. Among the ten active title records, five have assignees. A prior assignee or a previous workgroup cannot resolve the title. The active records need a reviewed route or an explicit tracker triage policy. The separate 66 issues with newer source content follow the refresh and intake checks above.

## R117 · Earlier revisions and final status evidence

The [review overlay](community-organizations.md#reviewing-an-atypical-final-status) resolved four Published and eight Duplicate dispositions. Two Duplicate records lacked a resolution. Six linked to another issue only in the changelog. The converter preserved those absences. One Task had acquired its duplicate link on version 2. Its placement came from that version, leaving versions 1 and 2 intact and retaining the link on version 3. The corresponding questionnaire and transition records remain outside this placement snapshot.

The 161,258 source heads yielded 161,071 proposed Tasks before refreshes, 54 Organizations and 54 Groups. An independent comparison found all 160,372 original R108 proposal lines unchanged. For all 807 history decisions only the generated space and obsolete workgroup field were removed. The other 128 holds comprise 52 former group assignments, 10 titles and 66 later source edits. Of the 62 placement cases, 16 are active and 46 are Applied pending publication review.

The [snapshot loader](../scripts/engine-community-snapshot.ts) now takes the bundle digest from the pinned reconciled build for both the browser and chair-policy checks. The public bundle reader applies reviewed byte corrections and checks identities, scope and version metadata. Each multiversion head must match its export exactly and have one predecessor for every version back to 1. New revisions index only the current body. The original wire bytes remain available for version-specific reads. To check a standalone proposal with predecessors, run the following command with independently reviewed digests.

```sh
bun --no-env-file scripts/engine-community-snapshot.ts --check-only \
  --history "$ROOT/inputs/recovery/bundles" "$BUNDLES_SHA" \
  "$heads" "$conversion_dir" "$unit_review_dir" "$approved_conversion_sha256"
```

The local PostgreSQL 16 verification selected every multiversion source head and all 807 reviewed Tasks, with one overlap. Across those 13,114 heads, PostgreSQL matched all 12,310 earlier revisions and the index verifier compared 384,398 terms. FHIR returned the original and proposed contents for the reviewed Tasks and denied ungranted reads. These counts cover the selected placement resources. The full application restore still has to verify dependent resources and intervening edits.

## R120 · Existing edits in the placement transaction

Use the [snapshot runner](../scripts/engine-community-snapshot.ts) with a reconciled conversion and the same identity run, time and SHA-256 pins used for the [intake report](community-full-rehearsal.md#r114-linked-issues-and-consensus-review). Supply the hashes recorded at review. Recomputing them from unreviewed inputs would defeat the comparison.

```bash
args=(--updates "$IDENTITY_RUN" "$IDENTITY_MANIFEST_SHA" "$AS_OF" "$INTAKE_REPORT_SHA"
      --reconciled "$R" "$MANIFEST_SHA")
bun --no-env-file scripts/engine-community-snapshot.ts --check-only "${args[@]}"
bash scripts/engine-check.sh --community-snapshot "${args[@]}"
```

The [intake adapter](../scripts/community-snapshot-updates.ts) regenerates the report, verifies its exact bytes and requires all remaining existing issue edits to be covered. It rejects transactions shared with new issues. Each update is tied to the original public Task version and body. The rehearsal keeps earlier revisions, required Practitioner, workflow and form heads and the reviewed responses, comments and Provenances. A missing reference aborts the transaction. The loader locks out competing writers and requires an empty destination. This check excludes new issue creation, tracker number reservations and live catch-up. The source report can include a separate hold on a new issue.

The R120 local PG16 run finished in 11 minutes 46 seconds, including input verification and readback. It used the R118 combined conversion and sites-114 intake review. The offline plan and database agreed on 53,922 assigned issues, 107,215 unassigned and 62 retained without conversion. The run included 16 updates across 15 transactions, 105 dependents and 28 supporting heads. The earlier 12,313 revisions matched the export. Readback covered 54 homes, 148 search pages and 87 queue pages. The disposable database contained 161,464 heads and 334,949 revisions. The source digests for the five loader and review files matched before and after the run.

The [new attribution policy](community-event-attribution.md#r120--rechecking-jira-accounts-against-current-bindings) reproduced the same decisions under its own digest. The next combined test needs the 55 creates and their number reservations. The 62 held issues, 19 proposed home audiences and a missing spreadsheet on one additional new issue still require resolution before live cutover.

## R121 · New and existing issues together

For a combined run use the same arguments as the [updates rehearsal](#r120--existing-edits-in-the-placement-transaction) and replace `--updates` with `--intake`.

```bash
args=(--intake "$IDENTITY_RUN" "$IDENTITY_MANIFEST_SHA" "$AS_OF" "$INTAKE_REPORT_SHA"
      --reconciled "$R" "$MANIFEST_SHA")
bash scripts/engine-check.sh --community-snapshot "${args[@]}"
```

The loader verifies the intake report against the identity policy and reconciliation packet before opening the empty destination. It checks IDs, issue keys and Jira source URLs against previous revisions, including aliases of the held issue. It recomputes tracker counters under the write lock using the source version, body and highest observed number per tracker, including held numbers. An already sufficient counter stays unchanged. The loader verifies new and updated references before commit. Readback checks current and historical resources, tracker searches, issue keys, source URLs, missing held Tasks, visibility and history. An update-only rehearsal remains available for independent refreshes.

The R118 conversion with the sites-120 policy and refreshed intake digest passed in a disposable PostgreSQL 16 database in 11 minutes 36 seconds. All 70 reviewed transaction groups ran together in the single placement transaction.

| Evidence | Verified result |
| --- | ---: |
| Existing issues refreshed from the intake packet | 16 |
| New issues created | 55 |
| Tracker counters advanced | 1 |
| Additional forms, comments and Provenance resources | 463 |
| Supporting heads | 34 |
| Assigned issues | 53,973 |
| Unassigned issues | 107,219 |
| Existing issues held unchanged | 62 |
| New issues withheld for missing attachment | 1 |
| Earlier revisions matched by digest | 12,313 |
| Total heads after placement | 161,883 |
| Total revisions | 335,369 |

Both the issue key and source lookup for the withheld issue returned zero. The run checked 54 homes across 148 result pages and 87 queue pages. This is an empty-database migration check. The release still requires final audience decisions and a comparison against the deployment snapshot after intervening writes.

## R122 · Checking a populated destination

Use a loopback clone of the intended native destination with a local database owner. Supply its URL in `STOKE_COMMUNITY_CLONE` and the same pinned inputs used by the combined intake.

```sh
bun --no-env-file scripts/engine-community-preflight.ts \
  --intake "$IDENTITIES" "$POLICY_SHA" "$AS_OF" "$REPORT_SHA" \
  --reconciled "$RUN" "$MANIFEST_SHA"
```

The command replays the approved source and checks a read-only repeatable snapshot. It compares expected visibility, versions, content and history. It checks occupied IDs including tombstones, issue aliases across historical Tasks and number conflicts. Output contains aggregate counts. Exit 0 means the checked records matched, 1 means the check could not finish and 2 means conflicts need review. Review missing reconstructed parents separately before deciding to create them.

The isolated PG16 tests include independent writes, changed source records, deleted resources and private conflicting aliases. The full destination comparison is pending. Before writing, audit additional dependents outside the packet and repeat the comparison while concurrent writes are fenced.

## R123 · Preflight against an existing backup

The [archive check](../scripts/engine-community-archive-preflight.ts) and [database check](../scripts/engine-community-preflight.ts) now use the same comparison. The former takes the workspace backup directory and an independently recorded SHA-256 of its root manifest. Reuse the combined intake arguments from R121.

```sh
bun --no-env-file scripts/engine-community-archive-preflight.ts "$CUT" "$CUT_SHA" "${args[@]}"
```

Use a full generation 5 release backup or a full current-generation backup. The check streams both the resource and revision files to completion, including tombstones, ordered history, private scopes and objects unrelated to the proposed change. It verifies the checksums and counts of the two streams against the authenticated database inventory. It does not verify receipt delivery or external binary contents. Use the separate upgrade and recovery checks for those.

The [dependency comparison](../scripts/community-intake-dependents.ts) starts from every intake update, create, held issue and proposed dependent. It uses the corrected, pinned source bundles to identify comments and form responses that refer to those resources. For these references and references to the identified direct children it compares the original versions, bytes and current visibility of Communications, QuestionnaireResponses and Provenances. It flags additional dependent records and incoming references from unexpected Tasks. A match is based on a relative FHIR reference, including a versioned reference. Plain text, absolute URLs, identifier-only links and arbitrary transitive relationships are outside this comparison.

These checks do not authorize writes. A result describes the cut being checked. Recheck the populated destination under the writer fence, investigate every difference and verify the intended repair before import. The archive command uses the R122 exit codes and prints aggregate counts only.

### R123 results

The first pass used the sealed original Woodear backup, the R118 combined placement and the R121 intake arguments. It read all 2,201,154 resources and 2,230,301 revisions in 11 minutes 48 seconds including proposal replay. It checked 161,292 expected heads, 12,313 predecessors, 592 reserved IDs, 193 dependent revisions and 173,471 Task revisions.

The result was exit 2 with exactly three `reconstructed.missing` blockers. These are the three BALDEF parents absent from the original database. The reconstruction packet contains three members and no other conflict category was reported. Keep the existing nine dependents. The next step is to rehearse adding the missing historical owners and their new placement versions on a populated clone with the existing dependent reference checks. Recheck the later cut for writes that occurred after this snapshot. No approval to replace or delete existing records follows from this result.

## R124 · Recovery after intervening edits

The R123 comparison did not include the nine historical dependents of the reconstructed ballot definitions. The [source check](../scripts/community-intake-dependents.ts) now binds the recovery review to the build manifest and requires the complete set of owners, original responses and proof targets. The archive and database comparisons verify the nine existing bodies, versions and scopes. They also inspect incoming relative references to these records from other resource types. Absolute and identifier-only links remain outside the check.

The [extraction script](../scripts/engine-community-recovery-cut.ts) reads a complete workspace backup and writes a **private** test fixture. Store this file outside the checkout with the same access as the source. Use the R121 arguments, a fresh output filename and a trusted workspace digest. The optional inspection argument selects one existing placement proposal whose source changed. For a cut with no intervening placement change, omit the two inspection arguments.

```bash
umask 077
status=0
bun --no-env-file scripts/engine-community-recovery-cut.ts "$FIXTURE" "$CUT" "$CUT_SHA" \
  --inspect "$TASK_REFERENCE" "${args[@]}" > "$REPORT" || status=$?
test "$status" = 2 && test -s "$REPORT"
```

Exit 2 records migration conflicts. Review the counts before running the [disposable rehearsal](../scripts/engine-community-recovery.ts). Use the fixture digest from the reviewed report.

```bash
bash scripts/engine-check.sh --community-recovery "$FIXTURE" "$FIXTURE_SHA"
```

The rehearsal rejects any combination other than exactly the reviewed missing owners, optionally accompanied by one inspected placement version conflict. For that experiment the proposal must change only extensions. Every intervening revision must preserve the original fields except description, version and time. A changed assignment, policy, tracker or workflow state at any step stops replay. A new issue revision preserves the latest description. The general preflight continues to block on this conflict.

The rehearsal seeds a disposable PostgreSQL database with the existing affected records. It acquires the writer gate, checks the copy, adds reconstructed v1 definitions, verifies versioned links and appends separate placement revisions. It checks the links again, compares the prior revision bodies and database transaction IDs, verifies the index, reads through FHIR with and without the public scope and checks issue key and source searches. A competing writer prevents the operation. A repeat attempt fails without duplicating the recovered definitions.

### Results

The isolated generation 5 source accepted five controlled writes after the initial backup. The new snapshot contained 2,201,156 heads and 2,230,306 revisions. The scan took 11 minutes 7 seconds, checked 202 dependent revisions and 173,473 Task versions and reported four conflicts. Three were the missing definitions. The fourth was the Task edited twice during the migration exercise.

The PostgreSQL rehearsal began with 15 existing heads and ended with 18 heads and 24 revisions. It restored three definitions and retained all three completed responses and six proofs. The edited Task kept v1, the intermediate edit and the final edit, and acquired the new placement in v4. Both edits were synthetic. This fixture includes the direct support records for the ballot recovery. It does not include all referenced Practitioners on the separately inspected Task. It verifies that Task’s content and history, not its full reference graph.

The [regression tests](../scripts/engine-community-recovery.test.ts) also cover a clean source without edits, an invalid versioned proof and a transient change to the assignee. The full destination still needs a comparison and a single fenced migration with all references checked after catch-up. No live data was changed.

## R125 · Placement on a populated clone

Use the later full-workspace cut and reviewed fixture from R124. The fixture authenticates the missing owners and the description edits used in this experiment. It does not approve any live changes. Keep both files and the resulting packet private. A later cut needs a fresh comparison.

```bash
umask 077
bun --no-env-file scripts/engine-community-delta.ts "$NEW_PACKET" "$FIXTURE" "$FIXTURE_SHA" \
  --intake "$IDENTITIES" "$POLICY_SHA" "$AS_OF" "$REPORT_SHA" \
  --reconciled "$RUN" "$RUN_SHA"
```

The [compiler](../scripts/engine-community-delta.ts) streams the same authenticated proposal rows as the empty database build. It pins the later cut, input digests, native generation, owner recovery, issue numbers, dependencies and full revision hashes. Record the returned manifest digest independently. Reuse that packet for checks on this cut. Rebuilding is necessary when the source, decisions or target generation change.

The [description check](../scripts/community-placement-rebase.ts) replays only the reviewed removal of legacy placement fields and optional addition of a responsible unit. Each intervening revision must preserve every other field apart from description, version and timestamp. A reverted assignment change still fails. Re-read the latest row inside the migration transaction and check the candidate digest before appending.

After verifying the generation 15 re-export against the later cut, run the [trial](../scripts/engine-community-trial.ts) inside the isolated test network against its local disposable database. Mount the reviewed packet read-only. The CLI only accepts a numbered rehearsal database on loopback and always rolls back.

```bash
bun --no-env-file scripts/engine-community-trial.ts "$REHEARSAL_DB" "$NEW_PACKET" \
  "$PACKET_SHA" "$LATER_CUT_SHA" "$FHIR_BASE"
```

The trial locks the writer gate and resource tables without waiting. It repeats the comparison on the populated copy, restores the three original versions and checks their dependents. It shares the engine's projection writes, reads back each new revision, checks the final reference graph by scope and leaves the notification queue alone. Only a final `rolled-back` result counts as a successful trial. The PostgreSQL test separately commits a small synthetic case to verify the resulting index and prior history, then rejects a second attempt. It also checks rollback after a changed packet and a dangling reference.

The December 16 packet passed an independent read in an isolated container. It contains 161,137 Task updates, 35 Group updates and one tracker update. The 591 creates comprise 54 units, 19 restricted homes, 55 issues, 163 form responses, 275 provenance records and 25 comments. The three original ballot definition versions precede their placement updates. The packet checks 12,315 earlier revisions including both predecessors of the edited head. The full database trial waits for the restored copy and intervening writes to match the source.

## R129 · Serving the committed copy

The forced rollback checks that the whole placement transaction can run on the upgraded destination. It cannot show what users see after commit. The [serving check](../scripts/engine-placement-rehearsal.ts) uses a disposable database in the same isolated PostgreSQL cluster. Run it only after the [second comparison](engine-capacity.md#r129--full-catch-up-and-second-comparison) and the rollback check pass. Keep the numbered rehearsal database idle. Allow space for another full copy and index writes.

Use the packaged application as `/app` with the check code under `check/`. Mount the compiled placement directory read-only at `/packet` and the verified re-export read-only at `/verified`. Share only the disconnected PostgreSQL container's network namespace. Provide writable scratch space for the temporary object store. Supply separately recorded SHA-256 digests and the canonical FHIR base.

```sh
bun --no-env-file check/engine-placement-rehearsal.ts \
  "$NUMBERED_REHEARSAL_DATABASE" "$PACKET_SHA" "$LATER_SOURCE_SHA" \
  "$CANONICAL_FHIR_BASE" "$APPLICATION_SHA" "$UPGRADED_EXPORT_SHA"
```

The check creates a fresh `journey_*` database from the numbered template, copies historical objects and commits the reviewed changes there. It checks counts, receipts, events and all index terms. The [HTTP comparison](../scripts/engine-placement-check.ts) derives expected queues from the proposal before starting the worker. It checks exact result IDs and totals, issue keys, historical versions and restricted homes through the packaged application. It follows the advertised pagination links on the isolated worker. The temporary object store ends with the container. Retain the database for diagnosis only.

The small package test passed with six assigned issues across four pages, two units and one hidden home. A separate end-to-end fixture exercised the database copy, object verification, commit and served checks. The full R125 packet expects 54 homes, including 19 restricted homes, 53,973 assignments and 37 historical examples. It predates the additional Consent proposals. Record a separate run for any new packet.

## R130 · Placement write cost and successor review

The R129 identity and successor packet passed offline replay with 161,258 heads, 54,019 assigned, 107,219 unassigned and 16 held Tasks. The replay included 12,313 earlier revisions, 16 refreshed issues, 55 creates and one reserved number. This proposal includes the 46 reviewed Consent cases. It is separate from the older R125 packet already executing on the upgraded copy.

[Placement](../scripts/engine-community-trial.ts) can now keep an existing search row when key, ordinal, code, value, system, scope and occurrence match. It still writes every new version. Only the bounded offline placement batches opt in. The [PG16 test](../src/engine/placement.test.ts) checks rollback, duplicate and shifted occurrences, private scope, new records, deletion, retained rows and full index verification.

I sampled every 128th version 2 Task in the existing placement delta and joined to its original version. The 1,163 pairs produced 38,075 old rows and 36,905 new rows. On isolated PG16 in memory, a fixed revision timestamp, batches of 128, alternating order in pairs and rollback with vacuum between trials gave the following results. All six ordered term digests matched.

| Placement writer | Elapsed ms | Median WAL bytes | Rows deleted / inserted |
| --- | --- | ---: | ---: |
| Previous, including the existing large text optimization | 2895, 2893, 2940 | 31,408,088 | 38,058 / 36,888 |
| Keep identical rows across the batch | 1689, 1705, 1678 | 17,422,832 | 18,674 / 17,504 |

The median fell 42% and WAL volume fell 45%. This isolates the write phase. The already running disk trial uses the earlier frozen code and includes checks outside the write phase. Compare on a populated clone before drawing conclusions about the maintenance window.

The separate R130 empty PG16 replay finished successfully at 12:14:33 UTC on December 16 after 697 seconds including preparation. It verified 161,883 stored heads, 335,415 revisions, 873 corrections, 54 homes including 19 protected homes and 13 restricted units. All 54,019 expected assignments were present exactly once in the 148 FHIR result pages. The check also verified 87 date-ordered queue pages and empty results for the denied grant. This ran the isolated snapshot command without the optional browser. It does not validate the new placement writer against an existing database.

The original R125 trial took 1,187 seconds from comparison to the first 8,192 applied rows. From 12:13:10 to 12:14:01 UTC, 400 samples at 125 ms intervals of that backend found 262 DataFileRead waits and 93 DataFileExtend waits during term insertion. Another 32 samples were running in that statement. The trial remained unmodified. These samples identify the write phase but cannot attribute the reads to an individual index or predict the remaining duration.

## R132 · Public demo history

The [public generation 5 snapshot](engine-capacity.md#r131--public-source-and-package-checks) passed checks of its root manifest, definition and database files, object count, stream lengths, digests, row counts and head-to-revision order. The check included 2,201,185 heads and 2,230,374 revisions. After verifying the encrypted local copy the coordinator removed only the temporary source archive on the serving host.

The R130 archive comparison with R129 intake and the reviewed placement packet ran from 12:30:45 to 12:41:19 UTC. It checked 161,292 source heads, 12,313 predecessor revisions, 592 reserved IDs, 202 dependent revisions and 173,473 Task versions. Exit 2 flagged three missing ballot definitions and one conflicting issue. The ballot definitions need the same reconstruction checks as on Woodear. The issue has a matching version 1 and two subsequent editor saves. Both changed Task.description, rendered text, metadata and lastModified. The first recorded the editor and added them to issue involvement. The second reordered that involvement among the other extensions.

The [placement review](../scripts/community-placement-rebase.ts) now also recognizes description changes made by the editor. Recompute the narrative, require the writer stamp and exact expected involvement, and compare every other field and extension against the preceding revision. The position of involvement relative to other fields can vary. Preserve all participants in order. Apply only the reviewed placement to the latest revision. The result is a proposal for separate review. A different owner, policy, assignment, workflow or unrelated extension at any step still stops the rehearsal, even if later reverted.

The isolated check on this issue accepted its original and both saves, preserved the latest narrative, timestamps and contributor fields, and verified the candidate against the version 3 fence. The 13 offline and four PG16 recovery tests passed. The independent full archive scan produced the same four exceptions. The extracted issue and all three versions matched the reviewed example. On 16 December at 12:54 UTC the disposable PG16 run restored all three definitions, retained nine dependents and preserved both intervening edits. It verified 18 heads and 24 versions including access and history checks. This proves recovery of the affected subset. The full public database still needs a committed migration and application checks.

## R133 · Populated Woodear trial

On 16 December the isolated R125 placement trial compared 161,292 source heads at 11:52:35 UTC. At 14:08:07 it finished with 161,764 writes, three restored definitions, nine retained dependents, 20 scopes and the intervening edits preserved. The rollback was intentional. The 135 minutes and 32 seconds from comparison through rollback include disk contention. Use this as a warning about a long write pause. It does not estimate production downtime. The R129 job will commit to a separate copy and query the result through the packaged service after the mixed workloads finish. Neither job proves the later R132 application against the latest proposed mappings.
