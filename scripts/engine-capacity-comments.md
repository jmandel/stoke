# Interpreting mixed-run comment failures

Use the [imported comment replay](../docs/engine-capacity.md#pending-rerun-after-r92) on a fresh, verified disposable copy. The current [driver](engine-capacity.ts) sends one keyed POST per comment and verifies it with two GETs. A repeated arrival uses a fresh key. Run the [isolated receipt and revocation tests](../src/engine/service/comment-contention.md) for exact-key retries and known lock waits.

For the next comparison start with seed 274461, 20 actions/s for 30 seconds, `--repeat-arrivals` and `--restart`. Then use a separate fresh copy for seed 923747 at 40 actions/s for 30 seconds with `--restart` and varied arrivals. Keep `--contributions --trace-comments` and the remaining R83 settings identical. Keep logs private. The matched run uses a single worker. For a separate cross-worker check, add `--two-workers` to both arms and reserve port 18180 too.

## Before timing

Confirm 2,000 Tasks and 400 readers were checked and compare `commentSampleSha256` between arms. Traced preflight uses the same public snapshot to check tracker links and inactive readers. If reference validation fails, it bisects the sample in that snapshot and prints the first failing zero-based Task index or reader slot under `invalidCommentFixture`. The reference label covers an unavailable sampled resource or one of its references. Stop and investigate the frozen fixture. Keep targets, visibility and participant lists unchanged.

## After timing

Run the [report](engine-capacity-report.ts) with 600 actions per window at rate 20 or 1,200 at rate 40. Both the driver and report signal failed actions via a nonzero exit. Keep the full logs even then.

```sh
grep -E '"(invalidCommentFixture|checkedCommentTasks)"' "$out/timing.log"
jq -c 'select(.kind=="comment" and (.error or .j==221 or .j==788)) |
  {phase,j,readerSlot,commentTarget,comment}' "$out/actions.jsonl"
bun --no-env-file scripts/engine-capacity-report.ts "$out/actions.jsonl" "$((rate * 30))" "$rate" "$out/timing.log"
```

The expected repeated arrival is 221, reader 233, index 1971, FHIR-28018. The varied restart arrival is 788, reader 324, index 440, FHIR-28028. Check `involvedAtPreflight` and `preflightVersion` before interpreting a successful repeat. An existing participant can skip the parent write.

| Observation | What to check |
| --- | --- |
| `post 422 reference` | The exact missing-or-unavailable FHIR diagnostic occurred after preflight. Recheck the Task and sender in the public snapshot and review any visibility changes. Other 422s stay separate. |
| `post 401 http` or `post 404 http` | Check actor availability or issue visibility respectively. These statuses alone cannot establish revocation. |
| `readComment` or `readTask` | The POST returned 201 and a usable ID. Inspect read visibility or the returned sender, payload, parent and participation. Both reads can fail in one action. |
| `timeout`, `transport` or `invalidResponse` | A failed client observation leaves commit status uncertain. Preserve the evidence and avoid a fresh-key retry. |

Compare POST p95 and failed action counts between overlapping and isolated submissions. `overlap` means another HTTP POST to that same Task was outstanding during submission. `postMs` excludes dispatch lag and peer reads. Neither proves a database lock wait. The report keeps both failed read stages while counting the action once. Older traces lack stage data. Comment metrics contain only fixed labels, status numbers, overlap flags and timing. Opt-in target traces retain the public numeric issue key and synthetic sample details.

Run the fast harness checks with `bun --no-env-file test scripts/engine-capacity*.test.ts`.

## Replay first comments on the original Task versions

A previous load run can make the sampled actor a participant, skipping the parent write on replay. Use the independent [sample extractor](engine-comment-sample.ts) to recover the exact original public revisions. Run with the repository and dependency mounts from [the isolated driver](engine-capacity-host.sh), in the network namespace of the disposable public lab database, with a private writable output directory. The original issue export, its digest and the ordered Task key digest must come from the frozen inputs. Do not derive the expected digests from the files being tested.

```sh
bun --no-env-file scripts/engine-comment-sample.ts "$journey_database" "$issue_heads" \
  "$issue_heads_sha256" "$deck_sha256" "$private/heads" > "$private/result"
```

The deck digest covers the first 2,000 public FHIR Task keys in database MD5 order, one per line including a final newline. The result contains a separate hash of the JSON array of those keys. The extractor verifies the original Task bytes and contiguous histories, retains public support references and includes 400 readers. Review the output and retain the two pins with the run. From the host checkout use the disposable PostgreSQL harness.

```sh
bash scripts/engine-check.sh --comment-replay "$private/heads" "$heads_sha256" "$sample_sha256"
```

[The replay](engine-comment-replay.ts) uses the shared scheduler to select comments from the initial repeated window and the varied restart window. Each cohort runs as one concurrent burst starting on a fresh database. Two HTTP listeners share a Bun process. The reported rate and phase identify the selection window. This test measures neither sustained throughput nor a real restart. Check the receipts, Communications, Provenance, parent increments and participant readbacks before interpreting the result. Keep the full mixed run separate.
