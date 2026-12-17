# Build a clean native preview

Use this for a deliberate hard reset. Edits made in a running preview disappear. For an upgrade that must retain those edits, follow the [populated migration](community-full-rehearsal.md#r125--placement-on-a-populated-clone) instead.

The [stager](../scripts/engine-preview-stage.ts) reads the reviewed public export, the reconciled Community build and the identity and intake decisions. It takes no database URL, earlier preview backup, user edit delta or rebased Task. Trust begins with the separately approved input digests. An edit already present in the approved source itself would be included.

## Inputs

* Use the original private build tree with the [reconciled run and its sibling inputs](community-full-rehearsal.md). Preserve the location of `RUN/../../inputs`. The run pins the public ownership audit, the three recovered ballot definitions, the reviewed units and assignments, and the two Jira cuts.
* Keep all ten files authenticated by `inputs/recovery/bundles/bundles.sha256`. Eight contain heads, including public pages. One contains predecessor revisions and one contains reviewed credential corrections. Unlisted files are ignored. The export fixes eligibility upstream. The stager also rejects security labels, unsupported drafts, real PractitionerRoles and Binary resources. This route assumes no external Binary objects.
* Use an independently reviewed identity run and policy digest. Regenerate the intake report with the same import instant when importer behavior changes. Review changes before accepting the new digest. The missing attachment remains unavailable even when the affected Task carries a source notice.
* Use a frozen checkout with Bun, installed dependencies, GNU sort and zstd. Store outputs outside the checkout in a private, operator-owned directory. Use a separate disk with room for the placement changes, external sort runs, database streams and backup. The [earlier full backup](engine-capacity.md) was about 7.4 GiB before the additional placement revisions. Allow roughly 25 GiB for staging as an initial estimate. Budget separately for another export, PostgreSQL data and indexes, WAL and temporary space. Sizes and timing for a full reset remain unmeasured.

## Stage once

`AS_OF` is the instant in the reviewed intake report. `STAMP` is the fixed build timestamp for appended revisions and new records without a source timestamp, in UTC with millisecond precision. Use the same value to reproduce a candidate.

```bash
umask 077
bun --no-env-file scripts/community-intake.ts "$RUN" "$RUN_SHA" \
  "$IDENTITY_RUN" "$POLICY_SHA" "$AS_OF" "$PRIVATE/intake.json" --updates
sha256sum "$PRIVATE/intake.json"
# After review, supply the accepted REPORT_SHA independently.
bun --no-env-file scripts/engine-preview-stage.ts "$PRIVATE/stage" "$STAMP" \
  --intake "$IDENTITY_RUN" "$POLICY_SHA" "$AS_OF" "$REPORT_SHA" \
  --reconciled "$RUN" "$RUN_SHA"
```

The standard preflight replays placements, creates, held IDs, tracker reservations, dependent revisions and recovered parents. Matching versions, scopes, aliases and original bytes are required. A missing historical version cannot be reconstructed from a later head. Every available authoritative revision remains byte-for-byte intact after the pinned corrections. The three recovered v1 bodies precede their placement revisions. New private homes and restricted organizations retain their individual scopes.

When placement moves issue responsibility to the optional responsible unit, staging also appends a new revision of each affected tracker field set. The current Basic and its narrative omit the retired Work Group field. The original definition remains available in FHIR history for Jira replay.

The stage directory contains the native database streams in bytewise key and numeric version order, an affected-reference checklist and a final `preview.json` receipt. Its `digest` is printed on success. Retain this digest separately as `STAGE_SHA`. This intermediate directory has no workspace completion marker. A failed stage can leave sensitive scratch files. Discard the incomplete directory before retrying in a fresh path.

## Verify public issue and comment coverage

Before restore, compare the stage with the original frozen Jira selection. Use the same reconciled run and the independently retained stage receipt digest.

```bash
bun --no-env-file scripts/engine-preview-coverage.ts "$PRIVATE/stage" "$STAGE_SHA" "$RUN" "$IDENTITY_RUN" \
  > "$PRIVATE/issue-coverage.json"
```

The [checker](../scripts/engine-preview-coverage.ts) verifies the receipt, source snapshot and database stream hashes and reads `community.db` directly. A restriction in the ledger, issue or raw search evidence excludes the source issue. Assignment to a work group is optional. Only current, undeleted public Task heads count. A match requires one issue key, one Jira source URL, the corresponding Task ID and the correct tracker reference.

The same command [checks comment coverage](../scripts/preview-source-evidence.ts) against raw Jira search responses. Flattened comments can omit visibility. The [reviewed comment policy](../src/port/jiraCommentPolicy.ts) maps nine specific Submitters comments to public by issue, source comment ID and exact role. Other restricted comments stay out of the public import. The report counts approved exceptions and flags a restricted comment or its Provenance in historical bundles, missing eligible comments, mismatched owners and unwitnessed source rows. Retain this report with the stage receipt. A failed check requires correcting the source or mapping and verifying again before release.

The report lists missing, duplicate and mismatched public keys by tracker. It counts restricted collisions without naming them. A staged extra counts as historical only when the pinned recovery archive already had that public Task ID and issue key. Other extras fail the comparison. Exit 0 accepts coverage, 2 reports discrepancies and 1 indicates the evidence could not be verified. This checks membership at the frozen cut. It does not certify comment history, issue text, workflow state or attachment completeness.

## Restore and optionally export

Check the filesystem that will hold PostgreSQL data and WAL before starting a full restore. Use `df -h`, `lsblk -o NAME,ROTA,SIZE,MOUNTPOINT` and `docker system df -v`. Include retained benchmark copies in the inventory. Check individual database sizes with `pg_database_size` and map volumes to their owning containers. An idle database may still serve a site or hold an input. Retire only confirmed disposable copies. Keep benchmark reports separately.

Prefer local SSD storage for the database, sort space and working copy of the archive. The importer populates relational projections and indexes inside one transaction. It also verifies those projections before committing. A rotating disk can spend most of its time waiting for small random reads even with ample sequential throughput. Time the import, verification and re-export separately. A progress line counts current resources and does not include the later phases.

Run in a separate local PostgreSQL 16 cluster with the NOLOGIN `engine_reader` role already provisioned. Point `STOKE_PREVIEW_ADMIN` at its maintenance database on `127.0.0.1` with path `/postgres`. The connection needs permission to create and initialize a fresh database. Use the intended FHIR base when checking absolute local references. No HTTP requests are made.

```bash
bun --no-env-file scripts/engine-preview-build.ts \
  "$PRIVATE/stage" "$STAGE_SHA" "$FHIR_BASE" "$PRIVATE/backup"
```

Omit the final argument to keep only the new database. The [builder](../scripts/engine-preview-build.ts) creates a random `journey_` database from template0. It uses the native generation 15 bulk restore to load all revisions, project final heads once and independently check every term. It runs the public ownership audit across history, checks affected references under each scope and checks historical space addresses. Receipts, outbox, registrations and deliveries start empty. The original preview stays untouched.

With a backup path the builder calls the standard [PostgreSQL workspace backup](../src/engine/recovery/README.md) and compares all six database stream inventories with the staged ones. Only accept the final success result. Save its `backup` digest externally for recovery. A failure after the restore can leave a committed candidate database. Keep it isolated and discard that candidate and any incomplete outputs. A validated backup can seed separate preview installations without replaying placement. Restore with the matching application generation and run the runtime checks before admitting clients.

### Parallel restore for a fresh build

The optional [parallel loader](../scripts/engine-restore-copy.ts) accepts the same pinned stage as the standard builder above. Use a dedicated PostgreSQL 16 Docker container with its database port published only on loopback, local PostgreSQL socket access for the container's postgres account and an empty application database inventory. Supply the full container ID and a worker count from 1 through 8. Set `STOKE_PREVIEW_ADMIN` to its loopback maintenance URL as above. Use the same source tree for the schema and loader.

```bash
bun --no-env-file scripts/engine-preview-build.ts --parallel "$PG_CONTAINER_ID" 5 \
  "$PRIVATE/stage" "$STAGE_SHA" "$FHIR_BASE" "$PRIVATE/backup"
```

The loader rejects nonempty queues, outbox entries and receipts. It verifies file hashes and groups rows at complete resource boundaries. Workers recheck the bytes assigned to them, validate historical records, and use PostgreSQL COPY for heads, revisions and search terms. Intermediate commits can share WAL flushes. The final index transaction commits synchronously after all writers exit.

The [rebuild](../scripts/engine-restore-projections.ts) restores and validates six foreign keys, repopulates derived listings, and reinstalls their triggers and indexes. Independent readers compare ordered search terms to a fresh extraction from stored revisions while PostgreSQL builds the exact search index. The usual ownership, reference, space history and optional re-export checks still run. Keep the database offline throughout. The builder drops its newly created database on a handled failure. Discard all output after interruption, including a database left by a killed process. Use the standard transactional restore for an ordinary backup.

### Reproduce the comparison

```bash
bash scripts/engine-preview-check.sh --parallel
bash scripts/engine-restore-compare.test.sh --parallel
python3 scripts/engine-restore-sample.py "$PRIVATE/stage/database" "$DATABASE_SHA" "$PRIVATE/sample" 20
# Use the printed sample manifest digest. Check Docker's data disk and free space first.
STOKE_COPY_STORAGE=disk bash scripts/engine-restore-copy.sh "$PRIVATE/sample" "$SAMPLE_SHA" 5 parallel
```

Use the `database` digest in the approved stage receipt for `DATABASE_SHA`. The [sampler](../scripts/engine-restore-sample.py) includes a key when the first 64 bits of its SHA-256 modulo the stride are zero. It retains all revisions of that key. Cross-resource references can point outside the sample. Never use the sample for a site or as proof of eligibility, authorization or referential integrity.

The [benchmark](../scripts/engine-restore-copy.sh) uses two new databases in one disposable container. It runs the standard bulk restore first, followed by the trial and a separate [database comparison](../scripts/engine-restore-compare.ts). Without `STOKE_COPY_STORAGE=disk` the data directory uses tmpfs. Timings include index readback, exclude the independent comparison and begin at a converted FHIR archive. The comparison checks schema metadata, source bytes and versions, ordered terms, derived tables and queue contents. It normalizes generated identifiers, transaction IDs, delivery timing and net count deltas. The tests also exercise failed builds, seven same-count changes and ordinary writes after loading.

## Per-site steps

1. Provision [runtime roles](../src/engine/roles/README.md), credentials, bindings, grants, tracker permissions, approved leadership and worker endpoints separately. No interactive account, chair authority or service credential is granted by placement. Use the [simulation policies](#install-the-simulation-tracker-rules) after verifying the profile targets and before opening the site.
2. Install the matching application. After installing the simulation tracker rules, load [the audience package](#import-one-sites-community-records) into the offline database. Keep the private contact export and Woodear package off the public host.
3. Where authorized, provision [private work contacts](../src/engine/service/README.md#provision-access) and steward bindings separately on the isolated site copy. The contact installer writes protected employment records. It does not populate the frozen directory. Keep the shared clean backup free of these overlays.
4. Check anonymous wiki and issue reads, profile links and privacy, authorized filing, restricted-home visibility and denied access on each site. The database build does not deploy an app, object tree, static assets, analytics service, login provider or worker.

## Focused regression

Run `bash scripts/engine-preview-check.sh` with Docker and the local `postgres:16-alpine` image. The disposable fixture substitutes a tiny placement plan at the replay boundary. It checks synthetic compressed bundles, reviewed corrections, public eligibility, a recovered owner, protected and public reads, earlier versions, search and a byte-identical native re-export. A separate broken owner must prevent the backup. This check does not exercise the full reconciliation inputs or measure full-size throughput.

## Exercise the packaged application

Run from the checkout matching a trusted release with Docker, Bun, local dependencies and Chromium available. Supply the absolute archive path, its independently recorded SHA-256 and a new log directory under a private parent.

```sh
bash scripts/engine-preview-check.sh --release "$ABSOLUTE_RUNTIME_TAR" "$BUILD_SHA" "$PRIVATE/browser"
```

Each journey uses the packaged native entry point with a fresh PostgreSQL database and synthetic participants. Check the exit status, `results`, `build` and per-journey logs. This covers application behavior on fixtures. The full data, external sign-in and live deployment checks remain separate. To repeat just one journey, for example the editing checks, use `STOKE_TEST_RELEASE="$ABSOLUTE_RUNTIME_TAR" bash scripts/engine-check.sh --workspace --mixed --wiki --browser`.

## Import one site's Community records

The [site command](../scripts/engine-preview-site.ts) stages one approved audience through the existing [Community installer](community-build.md#release-one-audience). Use the same reconciled run, site identity run and digests as the database stage. Keep the original frozen inputs under `RUN/../../inputs`. Supply a new output directory under a private parent.

```bash
umask 077
site=stoke  # or woodear for the private tailnet host
bun --no-env-file scripts/engine-preview-site.ts \
  "$RUN" "$RUN_SHA" "$IDENTITY_RUN" "$POLICY_SHA" \
  "$site" "$PRIVATE/new-$site" \
  --database "$PRIVATE/stage" "$STAGE_SHA"
```

Set `STOKE_ENGINE_REHEARSAL` to the isolated candidate database URL on `127.0.0.1` with the generated `journey_` name. In a read-only snapshot the command checks the installed generation, each linked and redirected public Practitioner's reviewed version and content, and the absence of accounts for the display-only leaders. An inactive account can have a profile and stays inactive. This checks the profile targets only. The database restore and export check covers the complete archive. Use `--offline` in place of the last line for source and package verification before a database exists. That result reports `databaseVerified: false`.

The installer replays the private role rows from the reconciled run's reviewed unit inventory and matches their digest. A sites-only build can have a different unit inventory. Both must agree on the profile evidence and decisions. It regenerates the directory from original contact positions, board and committee evidence, declarations and reviewed links. It compares decoded entries, roles, contact fields, profile index and every FHIR collection with the selected approved release. UUIDs inside each collection can differ between builds. The output preserves the exact approved files, including the encrypted directory and its key.

Only `$PRIVATE/new-$site/$site` goes to the selected host. The public package substitutes `REDACTED` for supplied email and phone values during the build. Woodear retains contacts and approved self-reports. The package is an offline import input. Never configure directory paths on the service.

Run `bun run ingest stage "$name" "$site" "$PRIVATE/new-$site/$site"` from the checkout with a completed [ingestion run](ingestion.md) before transfer. Keep the two hashes it prints as `STOKE_PREVIEW_AUTHORS_SHA` and `STOKE_PREVIEW_FORMS_SHA`. The [author evidence command](#confluence-author-links) below describes the individual step already performed by ingestion. On a freshly restored offline site copy with [tracker rules](#install-the-simulation-tracker-rules) already installed, run the packaged installers once. Skip this block if you passed the site and its input directory to `unpack`, which runs the same installers.

```bash
export STOKE_DEMO=1
# Source the restored volume's private environment to set STOKE_ENGINE_REHEARSAL.
bun --no-env-file scripts/engine-preview-admin.ts "$site" --validate
bun --no-env-file scripts/engine-preview-admin.ts "$site" --install
bun --no-env-file scripts/engine-preview-directory.ts "$site" "$PRIVATE/new-$site/$site"
bun --no-env-file scripts/engine-preview-links.ts --install
bun --no-env-file scripts/engine-preview-authors.ts --install "$PRIVATE/new-$site/$site/authors.zst" "$STOKE_PREVIEW_AUTHORS_SHA"
export STOKE_CONFIFORMS="$PRIVATE/new-$site/$site/forms.zst"
export STOKE_CONFIFORMS_SHA="$STOKE_PREVIEW_FORMS_SHA"
bun --no-env-file scripts/confiforms/install.ts --install-preview "$site"
bun --no-env-file scripts/confiforms/install.ts --check-preview "$site"
```

The [site configuration](../deploy/ingestion.json) controls the optional Demo Super Admin. Its direct grants cover space, group, Community and tracker management. They confer no chair appointment, ballot identity or automatic access to private content. Demo User remains a space operator. The directory installer updates public Practitioner biographies and reviewed redirects, imports protected FHIR directory and role records, and keeps declarations separate. Rebuild a fresh copy after partial setup. Keep the source package outside the served tree and verify the app without it. Configure the actual tailnet origin on Woodear only.

On R145 each audience supplied 273 profiles, 23 portraits, 1,424 listings and 278 office records. The protected directory held 2,921 resources per site. Woodear had three additional self-report resources.

### Confluence author links

On the private build host use the frozen source SQLite database with its Confluence revisions and the verified identity run used for this preview. Keep the original Practitioner inventories under `$IDENTITY_RUN/../../inputs`. The [evidence builder](../scripts/confluence-author-evidence.ts) checks their digests, the reviewed bindings and any source corrections. It applies the public page selection before producing a compact packet of page and version IDs, dates, public account IDs and digests. The packet still contains private linkage evidence. Keep it outside the served directory and send it only over the private deployment channel.

```bash
umask 077
bun --no-env-file scripts/confluence-author-evidence.ts "$FROZEN_SOURCE_DB" "$IDENTITY_RUN" "$PRIVATE/authors.zst"
install -m 600 "$PRIVATE/authors.zst" "$PRIVATE/new-$site/$site/authors.zst"
```

Retain the printed SHA-256 independently. Export that value as `STOKE_PREVIEW_AUTHORS_SHA` on each destination before running the site form of `unpack`. The transfer verifies the packet and runs the [installer](../scripts/engine-preview-authors.ts). For a one-time update of an already provisioned offline site copy, set `STOKE_DEMO=1` and `STOKE_ENGINE_REHEARSAL` as above. Run these commands with the private packet path.

```bash
bun --no-env-file scripts/engine-preview-authors.ts --check "$PACKET" "$STOKE_PREVIEW_AUTHORS_SHA"
bun --no-env-file scripts/engine-preview-authors.ts --install "$PACKET" "$STOKE_PREVIEW_AUTHORS_SHA"
bun --no-env-file scripts/engine-preview-authors.ts --check "$PACKET" "$STOKE_PREVIEW_AUTHORS_SHA"
```

The second check should report zero changes. Inspect counts of mismatches, conflicts and unresolved authors separately. The installer uses a source user key to select a public Practitioner. It checks the original display, page, version and edit date before appending a new FHIR version. It preserves existing author references and only fills missing or importer-only bylines on unchanged pages without drafts. It creates no accounts or rights. A missing key, stale target or conflicting identity calls for review.

### Jira search links

The site transfer runs the Jira step automatically. It translates Jira project, JQL and public saved-filter URLs in imported public Confluence pages after tracker and group setup. The importer writes the new Markdown and narrative to the native FHIR Composition in one transaction, retaining earlier revisions and skipping pages with open drafts. Repeating it leaves already-local links alone. Use `--check` to count candidates without writing. The counts only cover recognizable links to Jira searches and projects.

Refresh the reviewed public query definitions alongside an export update. Generate a candidate file and review its diff against [the versioned input](../deploy/preview-jira-filters.json) before replacing it.

```bash
bun --no-env-file scripts/demo-release.ts filters "$EXPORTS" > "$PRIVATE/preview-jira-filters.json"
diff -u deploy/preview-jira-filters.json "$PRIVATE/preview-jira-filters.json"
```

Only public filter definitions belong in the release. If a dependency is unavailable or the native query compiler cannot express the selection, keep the original link. Unsupported sorting is disclosed in the navigator. The saved filter expands to a query at import time. Issue results are live and use the viewer's permissions. Verify deployed links with `node scripts/check-preview-links.cjs "$SITE_URL"`.

## Page forms

Fresh installations with Demo Super Admin use the same [provisioning step](../scripts/engine-preview-admin.ts) for three active forms. To add only the starters to an existing preview with that account, supply the site's existing `STOKE_ENGINE_REHEARSAL` and `STOKE_DEMO=1`. Run the following from the new runtime. Existing edits and intentional deletions are preserved.

```sh
bun --no-env-file scripts/engine-preview-admin.ts "$site" --validate-forms
bun --no-env-file scripts/engine-preview-admin.ts "$site" --install-forms
```

After restart, run `node scripts/check-preview-forms.cjs "$SITE_URL" "$STOKE_BUILD_ID"` from the checkout. This opens the picker and checks the starting forms without submitting answers. Run `node scripts/check-preview-imported-forms.cjs "$SITE_URL"` to verify [historical forms](confiforms-replay.md) and page-specific responses. The packaged site restore requires both authors.zst and forms.zst.

## Verify the served Community experience

Run these read-only checks against each site with the first 16 characters of the **expected runtime archive SHA-256**. Use the same digest for both deployments. Run the Woodear check from the tailnet. Both checks use Chromium and the repository's Playwright dependency. The admin check opens the workspace controls, inspects tracker rules and verifies that a simulation account cannot open private steward operations. Signed test steward checks run only on disposable loopback fixtures.

```bash
node scripts/check-preview-community.cjs woodear "${BUILD_SHA:0:16}"
node scripts/check-preview-admin.cjs woodear "${BUILD_SHA:0:16}" --super-admin
node scripts/check-preview-community.cjs stoke "${BUILD_SHA:0:16}"
node scripts/check-preview-admin.cjs stoke "${BUILD_SHA:0:16}" --super-admin
```

The check uses an ordinary participant, Demo User and Demo Super Admin across desktop and phone widths. It requires the native engine and matching build, one combined Josh Mandel row with SMART Health IT, HL7 International and the FHIR Infrastructure co-chair role, working Back navigation and Rachel Dunscombe’s portrait and appointment link. It checks the contact presentation for each audience without printing the values. It blocks requests to other origins, writes and WebSockets. The full audience comparison during installation still covers all contact positions. A directory affiliation alone does not verify a protected membership declaration.

### Refresh chair mappings during a build

Use the [same accepted private inputs](community-reconciliation.md#carry-chair-decisions-forward) for both plans. If the database load already began, the site command can accept `--prior PREVIOUS_RUN PREVIOUS_IDENTITY_RUN` after `--database STAGE STAGE_SHA`. The stage receipt authenticates those previous manifests. The installer compares the native inputs, non-roster bindings, source credits, recovery, reconciliation and issue projections before accepting the new pair. Profile, contact and Practitioner checks still run. A change to native placement requires a fresh stage. Use the new run to generate appointments.

## Install the simulation tracker rules

The two simulation sites share [one versioned policy](../deploy/preview-trackers.json). The [installer](../scripts/engine-preview-policies.ts) is separate from the clean backup and the audience-specific profile files. **Only use it on a fresh, isolated simulation copy.** Verify all profile targets against the original versions first. If using one lab copy for both audiences, verify both before installing once. Install once on a dedicated fresh cluster before taking identical copies for the two sites, or install independently on each clean database. Never apply it twice.

```bash
umask 077
# RUN and RUN_SHA refer to the reconciled Community run used to stage this database.
policy() { bun --no-env-file scripts/engine-preview-policies.ts "$RUN" "$RUN_SHA" "$site" "$@"; }
policy --review > "$PRIVATE/$site-rules-review.json"
policy --bundle > "$PRIVATE/$site-rules.fhir.json"
# STOKE_ENGINE_REHEARSAL must point to the matching offline loopback journey database.
policy --validate
policy --install
```

Review the route and appointment lists, dates, scope of account activation and policy diff when the inputs change. A different transaction or participant roster requires updating the corresponding approval digest in version control. Review the actual changes before accepting a new digest. The two checks are independent. The output files contain private operational data.

* The approved participant snapshot contains the 2,940 inactive, selectable accounts from this export. Preserve original revisions, skip historical placeholders and require an exact match to every approved prior body. Update only the active flag plus version metadata. The 59 existing active core accounts need no change. This makes demo account selection work for filing. It does not issue credentials, bind GitHub accounts or appoint people to leadership.
* Apply tracker policies and dated chair appointments to the protected authority scope. Each appointment requires a reviewed person and an eligible Organization. The source lists terms by end month. For the simulation, use the observation day as the first day of authority and the last UTC day of the listed month as the inclusive end. Skip undated or expired terms. Reject conflicting appointments. Preserve concurrent appointments across different groups.
* The participant updates, create-only policy and appointment writes and their Provenance commit together. Validation rolls the command back. The one-time installer rejects a changed starting state. For changes on an existing site, use version-checked policy replacements through the [tracker provisioning command](../scripts/engine-decision-provision.ts) and refresh Tracker rules.

For a fast check use `bash scripts/engine-check.sh --preview-filing "$CORE" "$CORE_SHA" "$RUN" "$RUN_SHA" "$site"` with the pinned public core file. Set `STOKE_PREVIEW_SITES` to the parent directory of the approved site packages if staged separately. For the populated disposable copy, run the following after installing the rules. These tests submit two new issues.

```bash
node scripts/check-preview-filing.cjs "$LOOPBACK_ORIGIN" "$BUILD_ID" --reviewed-issues
node scripts/check-preview-triage.cjs "$LOOPBACK_ORIGIN" "$BUILD_ID" --reviewed --super-admin < "$PRIVATE/$site-rules.fhir.json"
```

The browser compares the live admin report with the approved transaction, verifies all offered destination references, assigns each issue to another group during triage and opens the editor as that group’s chair. Do not mix this installation with the synthetic fixture below.

## Test filing without a full rebuild

Use this when changing the tracker picker, forms or filing permissions. Supply the reviewed SHA-256 for `core.public.zst` from the pinned bundle manifest.

```bash
bash scripts/engine-check.sh --preview-filing "$BUNDLES/core.public.zst" "$CORE_SHA"
```

The [fixture](../scripts/engine-preview-filing.ts) creates a disposable PostgreSQL 16 cluster, loads the exported public definitions, groups and accounts, and grants Demo User the six filing policies and an FHIR issue editing policy for this test. Chromium opens the packaged app, checks the picker and loads each form from the native FHIR service. It also checks that the two ballot trackers and FMG lack a standalone filing link. It opens Manage spaces from the account menu and verifies that Create space offers Public, Restricted and a participant picker. The first check submits no forms. Then the [triage check](../scripts/check-preview-triage.cjs) files one FHIR issue and one CDA issue, confirms both assignments start empty, picks a group during triage and verifies it after reload. Only the fixture has the synthetic committee and test chair appointment. Use `bash scripts/engine-check.sh --workspace --community-intake` for competing edits, restricted access and lost replies. The full import and site policy checks remain separate.

For a populated check, use a disposable copy after the clean backup comparison. Generate the [same fixture policies](../scripts/engine-preview-grants.ts) with the matching checkout. The installer accepts an isolated loopback `journey_*` database via `STOKE_ENGINE_REHEARSAL`. Use these test grants only on the disposable copy. Start its packaged demo with mixed access and tracker intake enabled before the browser step.

```bash
set -o pipefail
bun --no-env-file scripts/engine-preview-grants.ts |
  bun --no-env-file scripts/engine-decision-provision.ts Practitioner/u-you --apply
# After starting the matching demo on this isolated database
node scripts/check-preview-filing.cjs "$LOOPBACK_ORIGIN" "$BUILD_ID" --imported-issues
```

The additional GET-only check opens FHIR-60148, verifies the missing attachment notice and compares the saved summary to the edit form. Test the site’s actual grants separately.

For triage on a **fresh disposable copy**, choose one public Organization from the reviewed routes shared by FHIR and CDA. Set `UNIT_REF` to its full Organization reference. Use the following transaction **instead of** the preceding one. The test account receives a synthetic appointment and permissions confined to these tests. Do not promote a database containing these grants.

```bash
set -o pipefail
bun --no-env-file scripts/engine-preview-grants.ts --test-chair "$UNIT_REF" |
  bun --no-env-file scripts/engine-decision-provision.ts Practitioner/u-you --apply
# Run against the local disposable demo
node scripts/check-preview-filing.cjs "$LOOPBACK_ORIGIN" "$BUILD_ID" --imported-issues
node scripts/check-preview-triage.cjs "$LOOPBACK_ORIGIN" "$BUILD_ID" "$UNIT_REF"
```

## Transfer a clean reset

Build in a new, isolated PostgreSQL 16 cluster. Finish the source comparison, both site checks and reviewed simulation setup first. If both sites have the same approved transaction, capture the cluster **before** cloning or running any browser or capacity writes. A physical copy preserves the transaction IDs used by native snapshots. Do not package any current or previously used demo cluster. Run `bash scripts/engine-preview-check.sh --transfer` for an isolated fixture.

```bash
umask 077
bash scripts/engine-preview-transfer.sh pack "$PG_CONTAINER_ID" "$DATABASE" "$PRIVATE/transfer"
# Retain the printed checksum independently. Use a fresh volume on each host.
bash scripts/engine-preview-transfer.sh unpack "$NEW_VOLUME" "$DATABASE" "$PRIVATE/transfer" "$CHECKSUM" "$IMAGE_ID"
```

Use a new `stoke-preview-*` volume name and an identical PostgreSQL build and architecture. Set `STOKE_PREVIEW_VOLUME_ROOT` to a private absolute data directory to use a separate disk. Copy only `cluster.tar.zst`, `inventory`, `postgres.sha` and `checksums` over a private transport. Restore verifies checksums, the PostgreSQL manifest and inventory offline, then writes a new per-host password file beside the archive. Keep it private. Use fresh object storage and each site's own Community package. Rebuild analytics from the clean offline database using `STOKE_ENGINE_DSN` and `bash scripts/engine-preview-analytics.sh ISSUE_COVERAGE_JSON NEW_ABSOLUTE_DIRECTORY`. Allow 1 GB for the offline DuckDB build. Exporting the full activity history exceeded 256 MB. Check the tracker totals and organization references before serving.

To start the restored server immediately, append a free loopback port to the unpack command. The script rechecks inventory after starting the container, then writes a private `$NEW_VOLUME.env` beside the archive with the new `STOKE_ENGINE_REHEARSAL` URL. Keep this file and the password on the destination host. The container name matches the volume. Omitting the port leaves the restored volume offline. For a simulation base that already includes the reviewed tracker rules, append `"$PORT" "$site" "$SITE_INPUT"` together to install site grants and directory records before starting the application.

## Reuse a verified preview for development

Keep the freshly verified reset idle after [packing](#transfer-a-clean-reset). For application and driver changes, start each write test on its own PostgreSQL copy. This avoids rebuilding search indexes, and keeps edits, grants and synthetic readers out of later runs. Rebuild the template when the authoritative exports, import decisions, installed rules, data model, projections or engine generation change. Continue to run the full restore and verification for release data.

Use the dedicated local PostgreSQL container's full ID and its private loopback connection URL for the verified `journey_…` database. Leave enough SSD space for one copy. Stop clients of the template before copying. Run trusted tests only. The worker still has owner credentials for this isolated cluster.

```sh
export STOKE_ENGINE_REHEARSAL="$VERIFIED_TEMPLATE_URL"
bash scripts/engine-preview-trial.sh "$PG_CONTAINER_ID" bash "$PRIVATE/run-browser-checks"
```

The [trial wrapper](../scripts/engine-preview-trial.sh) creates a random database using PostgreSQL's file copy strategy and sets `STOKE_ENGINE_REHEARSAL` and `STOKE_CAPACITY_CLONE` for the child command. The child should run in the foreground. The wrapper drops its own copy on exit, including command failure. Use separate test output paths. After an abrupt host or process kill, check for leftovers. The wrapper never deletes an earlier database. Test with `bash scripts/engine-preview-check.sh --transfer`.

## Mixed workload on converted data

Take a separate disposable PostgreSQL copy of the verified clean database after installing the reviewed simulation bundle and **before** adding test data. Set `STOKE_CAPACITY_POLICIES` to the absolute path of the matching private `--bundle` output. The driver checks all appointments, rules and activation evidence. Leave this variable unset only for a clean fixture without installed grants. Use a loopback `journey_<32 hex>` database and set `STOKE_CAPACITY_CLONE` to its connection URL. The [driver](../scripts/engine-capacity.ts) checks the private home scopes, seeds synthetic readers and policies and makes synthetic writes. Keep this copy out of service. Run after other disk-heavy jobs finish.

```bash
STOKE_ENGINE_POOL_SIZE=10 STOKE_ENGINE_SEARCH_LIMIT=5 STOKE_CAPACITY_SEED=985 \
  bun --no-env-file scripts/engine-capacity.ts 40 12 --community-preview --varied --threads \
  --churn --timing --search-mix --expand-search --workspace-load --imported-head --issue-detail \
  >actions.jsonl 2>timing.log
bun --no-env-file scripts/engine-capacity-report.ts actions.jsonl 480 40 timing.log
```

This first check schedules 480 actions over 12 seconds with one worker and the preview defaults. For the [one-minute filing and comments run](engine-capacity.md#r144--full-preview-workload), start on another disposable copy, change the driver arguments to `40 60`, append `--contributions --sampled-writes` and use `2400 40` in the report command. The shorter check writes pages and omits issue creation. A short test is useful for catching failures. It cannot establish sustained capacity or predict hundreds of simultaneous users. Report the number of distinct readers, action mix, failed requests, latency distribution, hardware and build alongside any comparison.

## Ten-minute rebuild target

Start the timer with the frozen local Jira and Confluence exports, other source feeds, reviewed identity and placement decisions, site policies and the release code available on SSD. Use empty PostgreSQL and object storage. End when the native instance can serve the imported workspace with search, access rules, profiles, attachments, analytics and verified counts. Measure packaging, off-host transfer and activation separately. Report time to a browsable instance and time to complete verification. A database clone, prior generated FHIR, prior analytics tables or cached converted pages cannot qualify as a clean run.

The first milestone is a measured feasibility test. These are wall-clock budgets, not timings.

| Elapsed | Target |
| --- | --- |
| 0–1 min | Freeze eligibility across source history. Resolve canonical IDs, aliases, target references, routing and contacts from the existing policy ledger. Start independent attachment processing. |
| 1–6 min | Split by original object with its history. Run the existing converters concurrently, balancing by input bytes as well as record count. Stream validated revisions, current heads and derived search rows directly into empty PostgreSQL staging tables via COPY. Emit source counts and digests during conversion. |
| 6–9 min | Build secondary indexes and derived tables with set operations. Validate relationships in bulk. Generate analytics from the same eligible data in parallel as dependencies permit. Keep the target offline. |
| 9–10 min | Finish independent source and index comparisons, verify history, denials, representative searches, issue filing and both profile projections, and open the verified candidate. Run expensive checks as early as their inputs become complete. |

First time a stratified sample including long pages, large attachments, many-version issues, comments, decisions and attribution. Compare single-worker and parallel conversions with the same output checks. Include the slowest partitions, SQL index builds, memory high-water mark, temporary disk and verification time. A full-size trial decides feasibility. If a budget fails, identify the dominant stage before investing further.

Use the same conversion functions and final schema as the release. Prove deterministic results at different worker counts and against the accepted FHIR output, accounting for reviewed source corrections. Compare every eligible issue key, revision chain, source timestamp, actor and target link, search term and attachment digest. Keep unresolved identities separate and optional assignments empty. Verify both site contact policies. A broken reference, missing eligible key, unexpected private row, changed decision or invalid index must fail before publication. Neither a per-row trigger nor a second serialization pass is a required implementation detail if independent verification covers the same guarantees.
