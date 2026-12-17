# Compare HAPI on the synthetic WGM workload

From the repository root, run one of these commands at a time. Start with the pair smoke test. Use Docker Compose with support for `!reset`, OpenSSL, and the repository's installed dependencies.

```sh
bash scripts/engine-wgm-hapi/run.sh pair
bash scripts/engine-wgm-hapi/run.sh community
bash scripts/engine-wgm-hapi/run.sh distinct
bash scripts/engine-wgm-hapi/run.sh sustained
bash scripts/engine-wgm-hapi/run.sh quarter
```

For the matching native run, use `bash scripts/engine-check.sh --workspace --wgm pair` or substitute the same profile. The [profile table](../engine-wgm.md) gives the schedule and participant counts. A quarter runs for 90 minutes plus setup and verification. Keep the console output and exit status. Alternate engines on an otherwise idle host before comparing latency distributions.

## What the test exercises

Use `distinct` for a 72-second meeting with 450 different attendees. The original `community` profile covers 450 tabs with 70 distinct attendees. The driver reports both counts at join time. Check the [comparison and limitations](../../docs/engine-capacity.md#r120--distinct-meeting-participants) before extrapolating to active users.

The [runner](runner.ts) calls the same decision fixture builder, [WGM seed](../engine-wgm.ts), proxy startup check and protocol driver as the native harness. It installs the actual Stoke SearchParameters on a fresh HAPI R4 database before writing the resources in dependency order. The runner checks transaction statuses and confirms the tracker search returns 481 Tasks for the fixture tracker and zero for an unknown tracker. HAPI assigns its own version metadata and update timestamps.

The [Compose overlay](isolated.yml) inherits the pinned HAPI image and Lucene settings from [the deployment](../../deploy/docker-compose.yml). It uses an ephemeral PostgreSQL data directory, a fresh Lucene volume and a dedicated internal Docker network. No ports are published to the host. The proxy and driver share a disposable Bun container with loopback port 18880. They cannot reach a host rehearsal on that port. The wrapper accepts only a profile. Its exit trap removes the randomly named project and its volume.

Compare the driver's JSON records for issue counts, decisions, peer deliveries, checkpoint latency, pacing misses, replica divergence, verified rooms and cleanup errors. The HAPI proxy uses the existing application workflow path. The native proxy uses its engine adapter. The HAPI JVM assumes two processors and a 1 GiB maximum heap. The HAPI run includes a container network hop between proxy and database service. The native adapter runs on the host. This compares the whole protocol path under the same synthetic workload. It does not isolate database execution cost, measure browser rendering or establish production throughput.

## Pair smoke test, December 14, 2026 UTC

The [driver output](pair.jsonl) records one successful HAPI v9.0.0-1 run with Bun 1.4.4. After loading 28 SearchParameters and 1,047 fixture resources, 45 tabs joined two rooms. The driver checked one vote, both final drafts and 3,888 of 3,888 peer deliveries. It reported no retries, duplicates, missed ticks, divergent replicas, incomplete schedules or cleanup errors. Peer p95 was 7 ms across 3,888 observations. Checkpoint p95 was 300 ms across six saves. The two list reads took 59 and 102 ms. The single resolve-change request took 110 ms.

These are smoke measurements from a shared development host. The longer HAPI profiles were not exercised in this run.

## Community rehearsal, December 14, 2026 UTC

One [community run](community.jsonl) completed the 72-second schedule with 450 tabs across 20 rooms. It verified all 20 drafts and delivered all 77,760 expected peer edits. The driver reported 40 agenda items, 900 issue views, four decisions and 180 page opens by 45 participants. No retries, duplicates, pacing misses, divergent replicas, incomplete schedules or cleanup errors were reported.

| Measurement | Samples | p95 |
| --- | ---: | ---: |
| Peer delivery | 77,760 | 7 ms |
| Draft checkpoint | 140 | 72 ms |
| Issue filter | 20 | 97 ms |
| Issue view | 900 | 13 ms |
| Resolve change | 4 | 100 ms |
| Page open | 180 | 20 ms |

The driver exited successfully and Compose removed the disposable containers, volume and network. This is one sample from a shared development host. The four resolve-change observations are too few to characterize tail latency.
