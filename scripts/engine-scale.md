# Native engine scale rehearsal

Run the smoke case before using the full dataset. Capture standard output as JSON and keep the progress log on standard error. Both cases require Bun, Docker and an existing local `postgres:16-alpine` image.

```bash
bash scripts/engine-scale.sh smoke
bash scripts/engine-scale.sh full
bash scripts/engine-scale.sh full disk
```

The wrapper starts its own PostgreSQL cluster on a random loopback port. The default PGDATA uses a 3.5 GB tmpfs. The optional disk run uses an anonymous Docker volume and requires 8.5 million KiB available. Both keep WAL enabled. The volume shares the host page cache. A private directory under `~/hobby/.agent-scratch/engine` holds the portable archive. The source database is dropped before creating the restore destination. The wrapper removes the container and archive on exit.

## Workload

The smoke case uses 1,100 Tasks and 940 Compositions. The full case uses 55,000 Tasks and 47,000 Compositions. Both include one tracker, 50 Groups and 128 Practitioners. Every seventeenth Task and Composition is private. Each Task carries an identifier, tracker, work group, owner, date, status and description. Composition sections hold synthetic minutes, with a longer page every 20 entries. Repeated text compresses well. These fixtures measure resource cardinality and search behavior. They omit imported histories, attachments and real-world skew.

1. Stream resources through the engine in transactions of up to 256.
2. Analyze tables and run public reads and sorted lists. Check totals and the complete ordered first page against independently computed expected IDs. During a separate pass, run the public analytics extractor on one connection while a second loops through a point read and filtered search. Verify the expected visible counts, IDs and order. The overlap timing includes the last read pair and excludes Parquet encoding.
3. Rebuild beside the active index. Halfway through staging, edit eight already scanned pages in one transaction. A database trigger on publication records the beginning of the final transaction. Its row's PostgreSQL commit timestamp gives the end. This interval includes the guard acquisition, final reconciliation, counts and switch. It estimates a writer pause without competing writers.
4. Repeat the queries with the previous generation retained. Back up authoritative history, destroy the source database and restore to a fresh schema. Check revision counts, old and new page titles, index totals and a fresh projection of every term. Repeat the queries.

## Reading the measurements

- Times use milliseconds. List timings include the engine's exact total, ordered cursor snapshot and materialization of up to 50 resources. Each call uses a fresh Engine on a shared database connection. This avoids accumulating abandoned cursors. There is no browser or HTTP server. The first sample is reported separately. The next ten samples in full mode give the discrete median and maximum. Smoke uses three subsequent samples. The first call can already benefit from warm caches.
- Database size uses `pg_database_size` at phase boundaries. WAL measures cluster insert position deltas, including background work. The `max_wal_size` target of 256 MB controls recycling and cannot cap total WAL generated.
- PostgreSQL block reads and hits use per-database counter deltas. Reads fetch 8 KiB blocks into shared buffers from tmpfs. They cannot predict physical drive latency. Temporary bytes include SQL sort spills. Bun's maximum resident set is cumulative across phases on Linux. The final stderr lines report PGDATA usage and container memory peak where cgroup v2 provides it. Container memory includes tmpfs.
- Compare runs under similar CPU load. One synthetic run cannot establish production throughput, physical storage latency, high-concurrency writer limits or WGM capacity.

## What the rehearsal changed

The first smoke run passed. The initial full run loaded and published all 102,179 resources and wrote the archive, then slowed during recovery. The operator stopped the run while PostgreSQL was repeatedly checking 64-key batches against a growing index. The old code verified terms while building the table and then verified them again. Restore now loads the full table, refreshes planner statistics and compares each source revision to its terms once in contiguous key ranges. Terms and revisions carry their source scope through bulk insertion. Both smoke runs passed. Restore time dropped from 5.80 to 2.92 seconds and the separate audit dropped from 2.38 to 0.44 seconds.

In the original PostgreSQL plans, even a single revision read built a hash of visible resource keys. The space filter used the parameter code for the index scan but evaluated the digest above the row security filter. The revised schema puts the owner scope on both revisions and terms, enforces consistency with composite foreign keys and indexes a stored digest. The runs also differ in host load and other code changes. Compare the [recorded measurements](engine-scale.baseline.json) as end-to-end observations. The measurements cannot isolate the contribution of each change.

## Recorded full run

PostgreSQL 16.16 and Bun 1.4.4 ran on an AMD Ryzen 5 3600 Linux host. The run used the owner scope and digest changes on `bc42edd` with the archive and generation changes in `413df3c`. The restore destination also had an unused nullable occurrence column on terms. This run measured 102,179 heads, 1,091,716 active terms and 102,187 immutable revisions.

The final publication transaction lasted 197.7 ms. The archive contained 209.8 MB of NDJSON. Restore succeeded after dropping the source, including the eight edits and their previous versions.

Container peak memory reached 1421 MiB including the tmpfs database. The source and restore databases never coexisted.

| Phase | Seconds | Database MB | WAL MB | Blocks read | Buffer hits | Temp MB | Bun peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Load | 96.75 | 642.9 | 990.0 | 59,040 | 28,026,702 | 0.0 | 169 |
| Initial queries | 4.95 | 642.8 | 0.0 | 183,621 | 442,251 | 48.6 | 172 |
| Build and publish | 98.09 | 978.2 | 1084.3 | 171,005 | 30,557,759 | 0.0 | 172 |
| Queries with prior slot | 6.84 | 978.1 | 0.0 | 712,127 | 390,869 | 48.6 | 172 |
| Archive | 5.56 | 978.1 | 0.7 | 26,148 | 405,719 | 0.0 | 182 |
| Restore and reindex | 129.58 | 548.7 | 960.7 | 90,079 | 25,013,955 | 0.0 | 182 |
| Verify again | 20.31 | 548.7 | 2.4 | 89,720 | 797,015 | 0.0 | 182 |
| Queries after restore | 5.02 | 548.7 | 0.0 | 270,961 | 378,035 | 48.6 | 182 |

The following timings are discrete median / maximum milliseconds after discarding one first sample per query.

| Query | Public matches | Initial | Prior slot retained | After restore |
| --- | ---: | ---: | ---: | ---: |
| `Task?_sort=-authored-on&_count=50` | 51,764 | 176.4 / 224.9 | 268.9 / 281.4 | 194.0 / 215.9 |
| `Task?space=Group/g1&_sort=-authored-on&_count=50` | 1,035 | 79.1 / 84.4 | 137.8 / 146.3 | 79.2 / 87.6 |
| `Composition?_sort=-date&_count=50` | 44,235 | 150.4 / 163.4 | 160.6 / 182.1 | 144.1 / 153.0 |
| `Composition?author=Practitioner/p1&_sort=-date&_count=50` | 347 | 25.3 / 28.6 | 40.6 / 45.9 | 26.5 / 30.2 |
| `Task/issue-1` | 1 | 1.0 / 1.9 | 0.8 / 1.0 | 1.1 / 1.5 |
| `Composition/page-1` | 1 | 1.0 / 1.7 | 0.9 / 1.0 | 0.8 / 1.2 |

Point reads improved from about 41 ms in the initial implementation to about 1 ms. The largest remaining latency here is building a complete sorted snapshot for broad searches. Retaining the previous index coincided with slower filtered Task lists and more block reads. A useful next comparison would isolate the effect of slot-leading indexes while keeping row policies, exact totals, and snapshot semantics identical.
