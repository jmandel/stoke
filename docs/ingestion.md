# Refresh Stoke from source exports

Start here for both preview sites. [deploy/ingestion.json](../deploy/ingestion.json) defines the export layout, Community plans, site audiences, contact and form policies, tracker and space selection and paths to private decisions. [The review guide](../reconciliation-guide/SKILL.md) explains how to handle changes.

| Owner | Durable data | How to refresh |
| --- | --- | --- |
| fhir-community-search | Private `exports/` and its archive, including `community.db`, Confluence, Jira, calls and ConfiForms | Run the sibling collectors. Retain a closed snapshot for a build. |
| Stoke | Import code, tests and shared policy in Git | Change policy here. Apply the same policy to every build. |
| Stoke operator | `reconciliation/`, ignored by Git | Back up with the private exports. Restore the reviewed copies before a build. |
| Build directory | Community activity, Practitioner inventories, unit scans and restored source bundles | Keep the [matching inputs](community-build.md#durable-inputs) for the selected plan in `$STOKE_COMMUNITY_ROOT`. |
| Site | PostgreSQL FHIR resources and indexes | Rebuild from reviewed inputs. The running app never reads these review files. |

## Capture

From the sibling checkout, follow its source-specific setup and the [archive instructions](confluence-history.md). Existing refresh commands include `bun run confluence:sync`, `bun run jira:download` and `bun run calls:refresh`. Collect the ConfiForms snapshot **after** the matching wiki export with `bun run confluence:forms --fresh`. Check `bun run confluence:forms:report`. Answers can change independently of page versions. `bun run directory:leadership` and `bun run jira:specifications` collect the leadership and specification feeds. Stoke converts them offline. Existing reviewed leadership captures still work for replay.

Keep the source files unchanged throughout a run. Set `STOKE_EXPORTS` to choose another frozen export root. `bun run ingest paths` prints the resolved locations and availability. Some individual feeds are only needed when refreshing their specific inputs. The current library of curated Connectathon examples lives in `reconciliation/connectathon/{event,templates,tracks}.json`. `STOKE_TRACK_DATA` overrides that directory for workspace seeds.

## Prepare and review

Run from the Stoke checkout. Always choose a fresh run name.

```sh
umask 077
export STOKE_COMMUNITY_ROOT="$(realpath ../.agent-scratch/stoke-community)"
bun run ingest paths
name=review-01
bun run ingest run "$name" sites
review="reconciliation/runs/$name"
identity="$STOKE_COMMUNITY_ROOT/overlays/$name/runs/$name"
```

- `sites` reproduces the frozen Community capture and rechecks the selected content and forms feeds. Use `refresh` for a new export with matching regenerated Practitioner, activity and unit inventories. Use `reconcile` for the reviewed historical recovery set. See [Community plans](community-build.md) and [decisions](community-overlays.md). A new export alone cannot regenerate those derived inventories.
- `run` runs the ConfiForms comparison, the [page and issue report](ingest-content.md), Community projections and identity review. `complete.json` identifies the successful build. A failed run can leave diagnostic files. Never load from an incomplete run.
- `bun run ingest forms forms-01 1` does only the form comparison against collector run 1 (add `--packet` to also emit `packet/*.ndjson` for `check-replay.py`). Omit the number for the latest completed capture. An unfinished latest capture stops replay. The form projector uses the same [release page selector](../scripts/demo-release.ts) as the wiki. The exact wiki version must match the placement.
- Both commands also write [the Connectathon comparison](track-reconciliation.md) to `$review/track-review.json`. Check new, moved and missing pages, changes to cancellation markers and candidate events. Update the reviewed mapping in the repository for the next replay.
- Inspect `$review/review.json`, `$review/content.json` and `$identity/review/`. Keep pending decisions even if unchanged in this run. Review changed page scope, unconfigured trackers, new restricted comments and stale bindings. Resolve new evidence in the overlays and rerun under a new name.
- After review, `bun run ingest accept "$name"` advances the form and content comparison baselines. It saves the previous inventories under that run. A forms-only acceptance advances just the form inventory. Acceptance never grants access or updates identity decisions. Use the [Community checkpoint command](community-overlays.md) for reviewed identity corrections.

## Install one audience

`ingest run` prepares review inventories. The existing [native database build](engine-preview-reset.md) compiles the versioned core and history, restores a clean PostgreSQL database, installs policies and checks identity placement. Load each audience **directly on the build host** into its local loopback PostgreSQL database using `deploy/ingestion.json` site policies (no intermediate `forms.zst`, `authors.zst`, or `directory.bin` bundles):

```sh
site=woodear  # or stoke
# Set STOKE_ENGINE_REHEARSAL to the local loopback journey_* PG database
bun run ingest load "$site" --check --run "$name"
bun run ingest load "$site" --install --run "$name"
```

This runs the direct build-host loaders for collections, preview admin, Community directory, Jira search links, Confluence author links, historical ConfiForms, and (when present) Whova meetings — applying site-specific redaction from [deploy/ingestion.json](../deploy/ingestion.json) directly in memory before writing to PostgreSQL. For remote hosts such as `stoke.exe.xyz`, pack the finished, already-redacted PostgreSQL cluster with `scripts/engine-preview-transfer.sh pack --site "$site"` (which runs fail-closed SQL leak gates before archiving `cluster.tar.zst`) and run pure PG `unpack` on the destination host. Do not transfer source databases or the reconciliation tree.

For a changed source use a fresh database. The one-time in-place forms installer can add missing records to an existing matching build and check for a no-op. It refuses to reinterpret a changed answer or placement as an edit. No live query consults the source exports.

## Verify

Run `node scripts/check-preview-imported-forms.cjs "$SITE_URL"` and `node scripts/check-preview-forms.cjs "$SITE_URL" "$STOKE_BUILD_ID"` against each site. Exercise author editing and revocation on an isolated database with `bash scripts/engine-check.sh --workspace --mixed --page-form-browser`. See [historical forms](confiforms-replay.md) for independent reconciliation counts and the response policy.
