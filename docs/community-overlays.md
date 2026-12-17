# Reuse Community decisions across imports

The [overlay adapter](../scripts/community-overlays.ts) copies approved identity and mapping decisions into the Git-ignored `reconciliation/community/` directory named by [ingestion settings](../deploy/ingestion.json). Back up this directory and named checkpoints privately. A Git clone cannot recover them. Keep raw evidence, captures, proposals and build output in an owner-only directory outside the checkout. The serving application reads imported FHIR resources from PostgreSQL.

## Adopt existing reviews once

From the repository root, select the private source tree with the [documented inputs](community-build.md#durable-inputs) in `inputs/` and the corresponding recovery inputs in `preview/inputs/`. Obtain the two previously accepted manifests from the import steward. Verify them against the recorded release receipts before adoption.

```sh
umask 077
export STOKE_COMMUNITY_ROOT="$(realpath ../.agent-scratch/stoke-community)"
unset STOKE_COMMUNITY_CHECKPOINT
bun --no-env-file scripts/community-overlays.ts adopt "$SITES_MANIFEST" "$RECONCILE_MANIFEST"
```

Skip adoption if the approved directory already exists. The adapter checks each copy against the original manifest and records its digest in `receipt.json`. It preserves the original files and refuses to overwrite existing decisions. The plans share `policy.sqlite`, `leaders.json`, `declarations.json` and `profile-navigation.json`. Keep both versions of `units/review.json` because they cover different source inventories. The recovery plan also keeps the reviewed exceptions and expected outcome. The adapter includes the optional shared-account and source decisions where present in the manifests. Existing chair adjudications are already in the approved ledger and leadership mappings. Reapplying old batches risks allocating duplicate identities.

## Run the shared pipeline

Choose a fresh name per attempt. Use `sites` for both audiences against a frozen capture, `refresh` for a new closed `inputs/source.db` with matching activity, Practitioner and unit inputs, or `reconcile` for the frozen recovery inventory. See the [build plans](community-build.md) for the remaining choices.

```sh
NAME=community-01
bun --no-env-file scripts/community-overlays.ts build "$NAME" --plan=sites
BUILD="$STOKE_COMMUNITY_ROOT/overlays/$NAME"
RUN="$BUILD/runs/$NAME"
```

`build` stages verified copies of decisions and links the selected source files, then runs the existing Community builder. Freeze source files during the run. For automation that invokes the builder itself, use the equivalent two steps with a fresh name.

```sh
NAME=community-02
BUILD=$(bun --no-env-file scripts/community-overlays.ts stage "$NAME" --plan=sites)
bun --no-env-file scripts/community-build.ts "$BUILD" "$NAME" --plan=sites
RUN="$BUILD/runs/$NAME"
```

Use `$RUN` for the [site staging and PostgreSQL import](community-build.md#release-one-audience) after review. Only stage a completed run for the matching audience. The Community receipt covers the plan definitions, origins, audiences, demo administration and contact policy. Other ingestion settings such as form visibility can change independently.

## Review a change, by hand or with an agent

1. Start with `$RUN/review/delta.json` for unresolved new or changed keys since the accepted ledger’s last scan. `removed.json` records absences, `held.json` deliberate holds and `pending.json` the entire backlog. An empty delta can coexist with a large backlog. Compare `resolved.json`, `merges.json`, `bindings.json` and regenerated appointments as well. A role change need not change a person’s identity.
2. Trace the exact source key and candidate Practitioner through `review/jiraReview.json`, `review/mergeCandidates.json`, `continuity.json` and any `duplicates.json`. Inspect original account IDs, contribution history, issue references, dates, roster evidence and public bylines. A similar name, shared employer or generated username alone is insufficient. Record contrary evidence. Keep agent proposals in a private working directory for the steward to review.
3. Create `$WORK/decisions.json` using the [decision example and correction rules](community-reconciliation.md#private-rehearsal). Copy `source.key` and `version` from each packet and supply `reviewer` and `reason` with an evidence locator. Use `link` for each confirmed source pointing to the same Practitioner, `reject` for a wrong candidate, `hold` for uncertainty, or `new` for a confirmed distinct person. To correct a mistake, `reopen` that key and review the next packet before linking again. Identity approval alone grants no authority.
4. Apply accepted decisions on a copy, then rescan without the batch. A stale batch rolls back. Inspect differences against the original packet and confirm that the new bindings replay unchanged.

```sh
WORK=$(mktemp -d "$STOKE_COMMUNITY_ROOT/overlays/work.XXXXXXXX")
cp "$RUN/policy.sqlite" "$WORK/policy.sqlite"
SNAPSHOT="$BUILD/inputs/community.db"  # use "$RUN/community.db" for refresh
# Prepare and review "$WORK/decisions.json" here.
bun --no-env-file scripts/reconcile-people.ts "$WORK" "$SNAPSHOT" \
  "$BUILD/inputs/people.json" "$BUILD/inputs/board" reviewed "$WORK/decisions.json" --audit
bun --no-env-file scripts/reconcile-people.ts "$WORK" "$SNAPSHOT" \
  "$BUILD/inputs/people.json" "$BUILD/inputs/board" verify --audit
cmp "$WORK/reviewed/bindings.json" "$WORK/verify/bindings.json"
```

## Keep the accepted baseline

Save a new checkpoint after review. If the only change is an accepted scan, use `$RUN/policy.sqlite` directly to advance the observation baseline. For an accompanying leadership mapping correction, supply the reviewed `leaders.json` as the final argument. Check the [officer guidance](community-reconciliation.md#carry-chair-decisions-forward) before changing the pair.

```sh
bun --no-env-file scripts/community-overlays.ts checkpoint reviewed-01 "$WORK/policy.sqlite"
export STOKE_COMMUNITY_CHECKPOINT=reviewed-01
bun --no-env-file scripts/community-overlays.ts build approved-01 --plan=sites
```

The command creates `reconciliation/community-reviewed-01/`, preserves all earlier decision events and records the parent receipt digest. Record the selected checkpoint with the release and set the same environment variable on subsequent imports. Unset it to return to the original copy. Replay each affected plan with its matching inventory and inspect appointment, profile and merge differences before deployment. For a newly approved inventory or recovery review, adopt a separate named baseline from the newly verified manifest pair. Never edit generated bindings, package private decisions with the site or overwrite an earlier checkpoint.
