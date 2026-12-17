# R128 · Identifying changes before the generation 5 cutover

**Offline experiment, December 16.** A PostgreSQL snapshot and a temporary inventory identified a small set of changes while writers continued. The final comparison still reads every source heap. On this fixture it avoided fetching most out-of-line revision bodies. Keep the [shipped upgrade procedure](../src/engine/generations/README.md#catching-up-an-isolated-generation-5-restore) for an actual migration. The prototype has no installer, importer or production write path.

The [R105 export](engine-capacity.md#r105--woodear-generation-5-backup) read 2,230,301 revisions. Five more arrived in the [later rehearsal](engine-capacity.md#r124--later-source-snapshot). The current [catch-up code](../src/engine/archive/advance.ts) authenticates complete old and new streams and checks the destination twice. The [release adapter](../src/engine/generations/release5.ts) also checks historical objects, space history and the full index. This experiment addresses source change identification only.

## A short final interval on the same source

1. Prepare and verify the isolated restore while the source serves traffic. An existing archive does not contain PostgreSQL row locations. For the last interval, take a fresh authenticated online baseline and synchronize the offline target to it. Start the snapshot guard as late as possible. Keep delivery disabled on the target.
2. On the trusted source, open a read-only repeatable-read transaction, disable silent row filtering with `SET LOCAL row_security=off`, acquire `ACCESS SHARE` on every portable relation, and call `pg_export_snapshot()`. The full baseline exporter and inventory builder must each [import this snapshot before their first query](https://www.postgresql.org/docs/16/sql-set-transaction.html). Two independent repeatable-read transactions can see different commits. The archived exporter currently opens its own snapshot, so this requires integration.
3. In the inventory session save the database and release identity, relation OIDs and file numbers, resource heads, revision locations, receipts and outbox in temporary tables. Commit that session's staging transaction and keep the connection. Keep the [exporting transaction](https://www.postgresql.org/docs/16/functions-admin.html#FUNCTIONS-SNAPSHOT-SYNCHRONIZATION) open through the final comparison. Check that the sources are ordinary heaps with the expected schema. Scope the inventory to one installation and database.
4. Drain writes and delivery. Use a fresh read-committed transaction in the inventory session. Acquire the write gate and all source table locks before reading the final state. Abort on lock failure. Hold the fence through the handoff or keep the service stopped. In the six-stream fixture the lock sequence was

```sql
LOCK TABLE write_gate IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE resource, revision, receipt, outbox, event_consumer, event_delivery
  IN SHARE MODE NOWAIT;
```

The Woodear archive had four streams. Omit both delivery tables only if absent from both cuts. Reject incomplete or changed delivery schemas. The table locks also cover maintenance and delivery writes outside the application gate. PostgreSQL documents the [lock conflicts](https://www.postgresql.org/docs/16/explicit-locking.html#LOCKING-TABLES).

5. Compare every head by key, scope, version and deletion flag. Compare revision **locations** by logical key and version. These are the two phases of the revision query, executed in different transactions in the same session.

```sql
-- During preparation, in the imported snapshot
CREATE TEMP TABLE prior_rev AS
  SELECT key, version, tableoid AS heap, ctid AS loc FROM revision;
ANALYZE prior_rev;

-- After taking the fence and checking relation identity
SELECT coalesce(a.key,b.key) AS key, coalesce(a.version,b.version) AS version,
       CASE WHEN a.key IS NULL THEN 'append'
            WHEN b.key IS NULL THEN 'lost' ELSE 'touch' END AS action
FROM prior_rev a FULL JOIN revision b USING (key,version)
WHERE (a.heap,a.loc) IS DISTINCT FROM (b.tableoid,b.ctid);
```

A [physical row location](https://www.postgresql.org/docs/16/ddl-system-columns.html) changes on update. The live old snapshot prevents [vacuum from reclaiming visible old versions](https://www.postgresql.org/docs/16/routine-vacuuming.html#VACUUM-FOR-SPACE-RECOVERY). This inference expires with that snapshot. Discard the inventory on lost connection, expired snapshot, changed installation, relation replacement, table rewrite or failover. Require a successful fresh import of the original snapshot token after comparison. A location alone is unsafe across restarts. Storage corruption and changes outside PostgreSQL require independent validation.

6. Reject lost heads or revisions, gaps, backfills, invalid tombstones and moves into or out of protected administration. Compare the old and new body bytes and UTC microsecond timestamps of every touched old revision under the two snapshots. Normal space moves can update the scope of all historical rows. The target must apply the new scope to those rows. Keep all intermediate revisions of changed objects, including a Binary created and deleted within the interval.
7. Compare receipts and outbox in full, allowing only additions. Read all final registrations and pending deliveries, including retry counts. Drain active leases. Preserve acknowledgements even without a FHIR edit. During replay suppress duplicate fan-out as in the current advance procedure.

## Disposable PostgreSQL 16.16 results

The private fixture used the shipped base tables, revision scope constraint and event installer in a fresh networkless container with one CPU, 448 MiB memory, 32 MiB shared buffers and a RAM-backed data directory. Each run began with 8,192 synthetic heads and revisions. Seven warm rounds rotated the three methods. Times are medians in milliseconds after lock acquisition, including local client round trips. The full control serialized and hashed every SQL row on the server. Both candidate paths compared metadata, checked anomalies and hashed selected rows. These measurements exclude copying a backup, applying changes, target checks and production I/O.

| Synthetic description | Revision heap / table bytes | Online inventory ms | Full row hashing ms | Header comparison ms | Recorded keys ms |
|---|---:|---:|---:|---:|---:|
| 384 bytes, inline | 4,792,320 / 4,833,280 | 24.81 | 63.86 | 28.97 | 20.43 |
| 3,072 bytes, out of line | 761,856 / 34,775,040 | 21.49 | 254.07 | 23.68 | 15.60 |

Temporary head and revision tables occupied 1,064,960 bytes before indexes in each run. The full-size cost depends on heap layout, key widths, join spills, competing storage and cache state. The control used SQL row serialization for all columns. The production NDJSON exporter remains unmeasured here.

* A transaction started before the baseline and committed after a younger writer. The baseline stayed consistent even when imported after the younger commit. The final scan included both writers, excluded a rolled-back edit and found the lower sequence allocated by the late writer. A maximum sequence or timestamp cutoff would have missed it.
* Both candidates produced four changed heads, five new revisions, one touched historical revision, five added receipts and five added outbox rows. Per-row SHA-256 comparisons of the reconstructed six portable streams against an independent full read matched in both directions, including acknowledgements, attempts, registration edits and deleted Binary history.
* The gate refused an active writer. The fence blocked later head and delivery updates. Ordinary vacuum ran with the guard open. Truncation, rename and full vacuum were blocked. After guard release the snapshot expired and separate relation replacement, full vacuum and truncation changed the identity checks.
* The fixture rejected a reserved-scope move, missing intermediate revision, altered historical timestamp, removed revision, inconsistent tombstone, changed receipt, missing outbox entry and active lease.

## When recording keys is preferable

A guard lasting hours can interfere with vacuum across the database. Four update rounds over 2,048 synthetic rows, each followed by ordinary vacuum, grew a 622,592-byte heap to 3,112,960 bytes with the guard open. The control stabilized at 1,245,184 bytes. This demonstrates retention under churn. It does not predict growth on a specific installation.

For a long preparation interval, favor recording dirty keys in the same transaction as each mutation. The fixture explicitly inserted those records from cooperating synthetic writers. It measured the reader only. It compared the same receipt and outbox streams in full. The independent comparison detected an extra unrecorded historical edit that the key-only reader missed. Before relying on this approach, prove coverage for every write path, including administration, historical rows, deletes, imports and DDL. Recheck complete history for touched keys against the authenticated baseline. Keep the entire set from before the baseline until the next verified cut, or rotate sets under a writer fence. A sequence watermark alone is insufficient.

The next rehearsal should measure source heap reads, temporary space, writer overhead, vacuum retention and the **whole fenced interval** on a populated clone. A release path would also need an authenticated delta tied to both cuts, destination isolation and drift checks, exact old-version preconditions, changed-object verification, projection and access checks, retry after lost commit response, and a tested rollback. The existing stream digests cannot be updated from a few changed rows. Retain full verification unless an independently reviewed equivalent is demonstrated.
