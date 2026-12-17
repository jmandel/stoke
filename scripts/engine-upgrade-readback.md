# R106b offline readback evidence

The pinned R106b runner imports a [generation 5 cut](../src/engine/generations/README.md#offline-migration-of-the-shipped-generation-5-release-to-15), checks the index in the restore transaction, checks historical Group addresses, verifies the committed index, then exports again. A progress row for the last head or `readback-done` alone is insufficient. Wait for `complete` and a clean exit.

The runner hashes `JSON.stringify(copy)` for its final marker. The recovery digest must cover the exact bytes of `manifest.json`, including whitespace and the trailing newline. [The offline checker](engine-upgrade-readback.ts) checks the marker, the authenticated source metadata, all recorded pass totals, the current definition package, the exported streams on disk and the inventory of historical Binary files. It reads the complete roundtrip archive once. Allow time and storage bandwidth for this check. It uses no database connection.

Run from the same generation 15 build on the isolated operator host after completion. Supply the source root digest that was recorded independently at backup time. Keep all logs and outputs private.

```sh
set -eu
umask 077
: "${SOURCE:?sealed generation 5 directory}" "${ROOT_SHA:?trusted source root SHA-256}"
: "${COPY:?independent generation 15 roundtrip directory}"
job=stoke-upgrade-r106b
test "$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}} {{.RestartCount}}' "$job")" = "exited 0 false 0"
evidence=$(mktemp -d)
echo "$evidence"
docker logs "$job" >"$evidence/restore.jsonl" 2>"$evidence/runner.stderr"
bun --no-env-file scripts/engine-upgrade-readback.ts "$SOURCE" "$ROOT_SHA" "$COPY" "$evidence/restore.jsonl" >"$evidence/readback.json"
cat "$evidence/readback.json"
```

Record `roundtripRootSha256` separately as the generation 15 root checksum. The R105 cut should yield 2,201,154 heads, 2,230,301 revisions, zero receipts, twelve outbox entries, zero event consumers, zero pending deliveries and zero external objects. Check the runner's stderr and retain the source and target build identities separately. Logs record the index check performed by that build. This command does not recompute the index from PostgreSQL or certify a live deployment.

For [catch-up](../src/engine/generations/README.md#catching-up-an-isolated-generation-5-restore), keep the destination free of traffic, synthetic writes, delivery workers and migration edits. The previous cut is the original authenticated generation 5 export. Pair it with a later authenticated generation 5 export from the same installation. Never substitute the generation 15 roundtrip digest for either cut. After applying the pair, verify history, index and a new independent backup against the later cut. Preserve the source for rollback. Reconcile nonportable state and test runtime permissions, searches, interrupted recovery and rollback separately. The final cut still requires a writer fence, drained drafts and per-environment rollout evidence.

Run the small file fixtures with `bun --no-env-file test scripts/engine-upgrade-readback.test.ts`.

### Later copy after catch-up

Keep the completed initial log check above. After `catchUpRelease5` has verified the new index and history, make a fresh independent export and record its root digest at export time. With the trusted later generation 5 digest and the separately retained generation 15 export digest, run the following offline comparison.

```sh
bun --no-env-file scripts/engine-upgrade-readback.ts --catch-up-copy \
  "$LATER_SOURCE" "$LATER_ROOT_SHA" "$FRESH_COPY" "$FRESH_ROOT_SHA"
```

This verifies the portable streams, version totals and historical objects against the later cut. It does not attest to the database index or replace the initial restore log. Retain the successful catch-up and index results alongside the comparison. An acknowledgement can change only the delivery stream, so even identical resource versions can belong to different cuts.
