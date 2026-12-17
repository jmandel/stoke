# Build Community for Stoke

Use [one offline build](../scripts/community-build.ts) for every linked demo. [Site configuration](../deploy/ingestion.json) selects the origin and audience. The same reviewed person, Practitioner ID, roster evidence, portrait and approved profile links must survive across sites. A target changes disclosure, never the identity decision.

## Directory contact policy

Set `sites.<site>.directoryContacts` in [deploy/ingestion.json](../deploy/ingestion.json). Both fields are required. Changes apply on the next build. Staging rejects a changed configuration digest.

| Site | email | phone |
| --- | --- | --- |
| stoke.exe.xyz | redact | redact |
| Woodear | include | include |

The builder reads the full private source, joins contacts by listing position and checks completeness. For each field, `redact` replaces a supplied value with the literal `REDACTED` and `include` preserves the value. Empty fields stay absent. The public picker requires redaction. The encrypted directory and prebuilt Practitioner profiles use the same selection. Placeholders are excluded from search and rendered as text. Consumers must skip placeholders when sending mail or dialing.

The installer ships no separate contact file. Protect the entire private package, including Practitioner bundles. The runtime still checks access on every read. The demo uses a selected administrator and Woodear also requires an authenticated Tailscale request.

## Build and verify

On Woodear the private root is `$HOME/hobby/.agent-scratch/stoke-community`. Keep it outside the checkout, mode 0700. Use a fresh run name. From the repository root run

```sh
ROOT="$HOME/hobby/.agent-scratch/stoke-community"
RUN="community-$(date -u +%Y%m%dT%H%M%SZ)"
bun --no-env-file scripts/community-build.ts "$ROOT" "$RUN" --plan=refresh
R="$ROOT/runs/$RUN"
```

The checked-in [plans](../deploy/ingestion.json) select the same stages as the individual flags. Choose one plan or a custom flag list. Mixing them fails.

| Plan | When to use it | Result |
| --- | --- | --- |
| `--plan=refresh` | Rebuild from the collected export | Both sites, duplicate audit, migration rehearsal and private officer review |
| `--plan=replay` | Check decisions against a closed snapshot | Same stages using `inputs/community.db` |
| `--plan=restore` | Replay a frozen export with reviewed missing Jira parents | Extract the original issue heads, reconstruct the missing parents and audit the full ownership graph before Task conversion |
| `--plan=reconcile` | Carry supported Jira changes into the offline migration | Restores the frozen export, then compares earlier and current Jira evidence for every Task with source drift. Keeps the original packet and a separate private report for replay. |
| `--plan=sites` | Ship reviewed profiles from a closed snapshot | Both sites and the duplicate audit, including verification of adopted officer links. Skips the offline Task migration and generation of new officer candidates. |
| `--plan=public` | Refresh only the public projection | Uses the same decisions. Keeps the source private and exports redacted contacts |

Audited builds with a pinned Confluence Practitioner inventory also run the [paired identity check](../scripts/community-pairs.md). It simulates splitting the Jira side of each reviewed Jira–Confluence identity, then rejoins it. The private manifest records `pairedAccounts` counts for public page authors, sampled Jira activity, parsed mentions and unchanged bindings. These are checks on the import policy. They do not change login or authority. If `pairedAccounts` is absent the check did not run.

For a custom build the following switches apply.

* Default targets are both sites. Pass `stoke` or `woodear` to produce just one. Unknown names fail.
* `--refresh` reads `inputs/source.db` in one read transaction and writes a [compact frozen export](../scripts/community-snapshot.py) to the run. Without it, use a previously accepted closed snapshot at `inputs/community.db`. Retain the private snapshot for both-site replay.
* `--audit` analyzes the resulting directory together with the public activity snapshot. It produces a private [duplicate review queue](community-overlap.md), including held identities. It also checks [reversible Jira attribution](community-reconciliation.md#testing-account-splits-and-refreshes) and records [event coverage](community-event-attribution.md#r101--current-export-and-prior-decisions). An audit can report unresolved actors. Strict event import blocks on them. No decisions are inferred from activity.
* `--migration` also projects [membership and roles](community-roles.md) and [units, homes and issues](community-resources.md) in private. This checks the reviewed unit packet against source pages, versions, hashes and Jira records. It writes proposals, holds and conflicts. It never updates a live Task, login, authority or ballot.

* `--recover` requires `--migration` and a frozen snapshot. It cannot run with `--refresh`. The [Jira parent replay](community-full-rehearsal.md#public-dependency-audit) rechecks the review digest, source bundles and recovered resources against the pinned receipt. Any difference stops the build. Only the new run’s `recovery/issue-heads.ndjson` includes the reconstructed parents. The original snapshot stays intact. Check the run manifest for the combined digest and keep the receipt with the recovered data.

Restore derives `export-heads.ndjson` directly from the ten checksummed bundles. It ignores the regular migration input `issue-heads.ndjson`, which may come from a capacity run. The [history audit](../scripts/audit-public-history.py) requires Python 3.11+, zstd, Docker and the local postgres:16-alpine image. It uses an isolated temporary PostgreSQL database. It applies the reviewed corrections, distinguishes current from historical revisions and runs the same ownership SQL as the public loader. The run records the receipt digest, SQL digest and counts. This checks the ownership fields only.

For a new recovery receipt, run `python3 scripts/audit-public-history.py extract "$ROOT/inputs/recovery" "$PRIVATE/output.ndjson" "$EXPECTED_SHA256"` against the reviewed bundle manifest. Use a fresh output path in a private folder. Independently compare resource IDs and versions against the frozen export. Pin the verified output digest as `inputs.heads` in the reviewed receipt before restore. A changed source, export or reconstructed resource requires a fresh review.
* `--reconcile` requires `--recover`. Provide the closed earlier Jira export at `inputs/recovery/earlier.db` alongside the frozen current `inputs/community.db`. The [combined snapshot](community-full-rehearsal.md#replaying-a-reconciled-snapshot) replays historical placement before considering any change. Its Task counts are in `manifest.json` under `reconciliation`. The original counts in `rehearsal.issues` stay available for comparison. Keep `recovery/reconciliation.json` private. It contains raw event evidence.
* Every plan rechecks adopted shared-contact officer decisions against the original account keys, public bylines and reviewed group homes. All four source decisions for a person must still agree. The manifest records the number of verified people in `verifiedOfficerLinks`. A changed key, missing witness or partially reopened group stops the build. Keep the same review packet on both sides of a release comparison.
* `--officers` uses the audit, migration packet and private directory together. The [review queue](community-overlap.md#review-unresolved-offices-after-a-shared-build) goes in `officers.json`. The manifest records the queue digest, reviewable cases and holds. Candidates need explicit decisions in the private ledger before any profile changes.

All runs copy the policy database, rescan sources, generate a new review packet and continuity proposals, then build both directory and FHIR projections from that packet and the reviewed leader overlay. Output is ready only when `manifest.json` exists. It records input, config and binding digests, counts, the shared directory digest, per-site file digests and optional rehearsal results. A changed input during generation, stale unit evidence, mismatched contacts, missing board review, changed leader name, ambiguous binding or unequal shared directory stops the build. Keep failed runs private for diagnosis. Correct the inputs and choose another run name.

## Durable inputs

The private `inputs/` directory is the source of truth for a run. Retain versioned backups of decisions and source snapshots together. A copied run ledger is disposable.

| Input | How to maintain it |
| --- | --- |
| `source.db` or `community.db` | The collected SQLite export or its frozen subset. Keep the complete contacts table on the private builder for both audiences. Use the same revision for Jira, Confluence, roles, listings and page metadata. |
| `people.json` | Complete array of destination Practitioner `id` and `name` records from the workspace, including inactive attributions. Refresh when accounts change. |
| `recovery/shared-accounts.json` | Optional private Jira shared-account policy. Seal it on the identity build for [paired links](community-full-rehearsal.md#r114-linked-issues-and-consensus-review). Never copy it into a site. |
| `policy.sqlite` | Closed copy of the authorized [review ledger](community-reconciliation.md). Keep proposals and trial ledgers separate. |
| `board/`, `leaders.json` | [Roster capture and reviewed contact bindings](community-import-plan.md#leadership-photos-and-roles). Include only approved public profile URLs in `links`. Private declarations go in `memberships`. |
| `recovery/` | For restore only, save the reviewed `review.json`, the original evidence files in `bundles/` and the independently checked recovery receipt as `expected.json`. Keep all three with the exact frozen snapshot. |
| `public-heads.ndjson` | For audit, frozen public activity and attribution heads. Record the snapshot date when evaluating collisions. |
| `confluence-practitioners.ndjson`, `units/review.json` | Keep the original Confluence account export and reviewed home mappings with `public-heads.ndjson` for every build with shared-contact officer decisions. |
| `profile-navigation.json`, `profile-practitioners.ndjson` | Keep approved byline destinations and the current Practitioner snapshot for navigation review. Use an empty approval array to run the check without authorizing any redirects. |
| `units/`, `issue-heads.ndjson`, `declarations.json` | For migration, the [reviewed packet](community-organizations.md) with review, inventory, units, summary and issues, the public Task and configuration snapshot, and explicitly reviewed role declarations. |

Inspect `review/delta.json`, `removed.json`, `held.json`, `merges.json`, `continuity.json` and any `duplicates.json` before advancing. Changed evidence can invalidate earlier links. For new decisions, replay the complete inventory with [reconcile-people](community-reconciliation.md) in a private working copy, inspect the diff, and retain the accepted closed ledger as `inputs/policy.sqlite`. Correct a mistaken assignment by reopening that source key. Never patch generated site files. Candidate matches, synthetic identities and directory roles convey no permission.

## Release one audience

[Stage](../scripts/community-stage.ts) the selected audience locally in a private directory.

```sh
SITE=stoke

bun --no-env-file scripts/community-stage.ts "$R" "$SITE"
```

The command checks the site and configuration digest, validates the key, encrypted directory, profile index and every profile against the completed manifest, and writes only those files to `$R/install/$SITE/`. A failed check leaves no new installable directory. Use a new run if an artifact has changed.

Copy only that folder to the matching host for [offline PostgreSQL import](engine-preview-reset.md#import-one-sites-community-records). Keep directories at 0700 and files at 0600. The running service reads Community through FHIR.

Never transfer the enclosing run folder, policy, review files, source exports or Woodear output to a public machine. Verify the staged service through a local forwarded port, then verify each promoted site from Woodear.

```sh
bun scripts/community-verify.ts "$R" stoke 19883
bun scripts/community-verify.ts "$R" stoke
bun scripts/community-verify.ts "$R" woodear
```

[Verification](../scripts/community-verify.ts) checks every Demo User directory contact against its encrypted release row, including listings without a linked profile. It also checks every bound FHIR profile, all board thumbnails and the public field exclusions. It follows FHIR references and compares the visible facts against the approved inputs. Verify in Chromium too. Open a leader with a portrait and an announcement, follow a roster link, then search for a contributor with a role and membership, open the profile and return with Back. Confirm the filters persist on desktop and mobile. Record build IDs, run and exceptions in [delivery](stoke-delivery.md).

For a data-only refresh, test the staged audience folder with the current application build before switching the service to the new environment file. Record both revisions. After promotion, run this read-only browser check for a newly reconciled author on each site. For a space home, use the canonical address such as `/s/HCD` so the Back check observes the same address after page metadata loads. It derives the expected name and roles from the selected output and checks byline, search, profile and Back at phone and desktop widths.

```sh
node scripts/community-author.cjs "$R" "$SITE" /p/2-26-10-09-inm-wg-agenda-minutes/506661025 cf-ajulian
```

The check also exercises two imported bylines. On page 29753670 the first author and publisher are the same unavailable account. On 29753676 the named publisher must still link to a profile. The check reads both Compositions and the inactive Practitioners through FHIR. If someone edits a sample, verify the credit on the new version and select another original sample with the same property before using it as a fixture. Neither form of unresolved account should offer a search for a placeholder name.

For a quick rebuild from a reviewed frozen snapshot, run `bun --no-env-file scripts/community-build.ts "$ROOT" "$RUN" stoke woodear`. This replays the ledger and builds both sites without repeating the Task migration or database restore.

For a repeated audited build on unchanged inputs, use `bun --no-env-file scripts/community-compare.ts --replay "$PREVIOUS" "$R"`. This checks the policy, source fingerprints, decisions, event coverage, profiles and decoded display data with contacts for both sites. It checks each encrypted artifact against its own manifest. Directory encryption and local bundle UUIDs vary on each build. The check prints counts only.

For a release adding officer links alone, use `bun --no-env-file scripts/community-compare.ts "$PREVIOUS" "$R" "$STAGED_DECISIONS"` on runs with matching inputs and configuration. It checks the exact approved bindings, preservation of earlier profiles and corresponding additions to the directory and roster.

For a Jira author review covering issue creators, reporters or commenters, append `--jira-issues` to the comparison command. It verifies the exact new bindings, counts authors with no supplemental field changes and checks that the supplemental totals move only for authors in that stream. Directory rows, earlier profiles and roles must stay identical. Verify primary activity independently with the [incremental issue intake](community-full-rehearsal.md#r111-incremental-issue-intake). The default supplemental review still requires event coverage for every selected account.

When comparing different review packets, create separate directories and copy the files that will change. Check resolved paths before writing. Two apparent inputs can refer to the same snapshot through a directory symlink.
