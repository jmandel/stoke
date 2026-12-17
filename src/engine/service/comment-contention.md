# Comment retries under contention

Run the [focused regression](comment-contention.test.ts) from the repository root with Bun and Docker.

```sh
bash scripts/engine-check.sh --focus src/engine/service/comment-contention.test.ts \
  src/engine/service/comments.test.ts src/engine/comment-references.test.ts \
  src/engine/access/admin.test.ts src/engine/roles/comments.test.ts
bun run typecheck
```

The check creates and removes a disposable PostgreSQL 16 instance. Two loopback HTTP listeners in one Bun process run the scoped FHIR handler with the workflow login. The test holds both Task rows until PostgreSQL reports six blocked workflow connections. Each Task gets a first comment from each reader and a duplicate request with the original idempotency key.

## Replaying the observed 422

The synthetic Tasks use the FHIR tracker, Security space at version 2 and the [R84](../../../docs/engine-capacity.md#r84--replaying-the-failed-comment) reader and issue pairs, reader 233 on FHIR-28018 and 324 on FHIR-28028. Neither reader starts as a participant. Each first comment must therefore write the Task and validate its references.

| Independent fixture | Public preflight | Observed HTTP and storage results |
| --- | --- | --- |
| Public Tasks and public Group | Passed | Six 201s, four comments, four receipts, eight Provenance records and sixteen outbox events. Both Tasks advanced from version 1 to 3 with both participants. |
| Public Tasks seeded with a restricted Group | Failed with 422 | All six returned 422 with “Missing or unavailable reference”. Both Tasks remained at version 1. No comments, receipts, Provenance or events were added. |

Only reader 233 could read the restricted Group. That individual grant could not make the reference valid for a public Task. The test sends diagnostic posts after deliberately seeding an inconsistent fixture. A capacity run must stop on failed preflight and retain the sample and permissions. The discarded VM's exact failure cause remains unknown. This check covers a sufficient failure condition on synthetic data and makes no full-corpus throughput claim.

## Revocation while a request waits

A separate test queues a lost-response retry and a new comment behind two Task locks. It commits a Practitioner deactivation or removes the restricted read policy before releasing those locks. Before the fix the retry returned the stored 201 in both cases. [The writer](comments.ts) now takes shared locks on the author's public record and, for restricted issues, the existing decision guard after locking the issue and any edited comment. A concurrent change forces a fresh authorization attempt before receipt lookup or mutation. Both requests now return 401 after deactivation and 404 after policy removal, with no additional discussion writes. Changes to unrelated authority evidence can also cause a restricted comment to retry.

The combined local run passed 18 tests with 198 assertions and TypeScript.
