# Durable scoped delivery

Run `installEvents(db)` after initializing the engine schema and before serving writes. The separate [migration](install.sql) installs a trigger on outbox inserts. Committing an engine transaction queues a notice for each registered consumer interested in that resource type. A failed write leaves no pending work. This mechanism only sees writes that insert an outbox record. Bulk seed operations require snapshot synchronization.

Use one durable consumer per trusted downstream subscription revision. The consumer ID binds the owner, destination and filter revision. Never reuse an ID for a different destination. Keep active subscription definitions, credentials and access policies in their respective authorities. These queue records are internal infrastructure. The browser and engine_reader role have no access to leases, outcomes, retry times or counts.

```ts
import { installEvents, registerConsumer, deliverOne, unregisterConsumer } from "./src/engine/events";

await installEvents(db);
const id = "subscription-42-v3";
await registerConsumer(db, { id, actor: "chair", kinds: ["Task"] });

const outcome = await deliverOne(db, id, {
  resolveAccess: async (tx, actor) => resolveLiveSubscriptionAccess(tx, id, actor),
  send: async notice => deliverToBoundDestination(id, notice),
});
```

The host supplies both functions in the example. The resolver runs inside a fresh repeatable-read transaction on every attempt. Verify the live subscription, actor, delegation and expiry there, then resolve the current access policy. Return null for an inactive subscription. Throw if the authority is unavailable. The worker switches to engine_reader and looks up the specific revision under row security. A denied revision, inactive principal or changed actor consumes the notice without sending it. No saved grant or content payload travels through the queue.

The sender gets only `{id, key, version, deleted}`. Deduplicate durably by id, ignore older versions after observing newer ones and fetch content with fresh credentials. Delivery is at least once. After sending successfully, return only when the destination has accepted the notice. Throw for transient errors. Set a transport timeout shorter than the lease, which defaults to 30 seconds. Authorization reflects the check immediately preceding dispatch. Revocation cannot retract a notice already in flight. A disconnected or delayed transport must recheck before subsequent delivery.

## Operations and recovery

- Poll `deliverOne` from trusted workers. Use bounded concurrency and wait briefly after `idle`. The result can also be `delivered`, `suppressed` or `lost` if the lease is no longer valid. An exception schedules exponential retry up to a five-minute delay when the database is reachable. Lease expiry covers process loss.
- Workers skip locked entries. An older unacknowledged revision blocks later revisions of that same object for one subscriber. Other objects and subscribers continue. No global commit-order promise is made.
- Registering the same ID, actor and filters on restart retains the queue. Registration starts with future publisher snapshots. Reconcile against an authorized snapshot after registration to close gaps from overlapping writes. `unregisterConsumer(db,id)` drops that consumer's pending work. A permanent delivery failure requires operator action.
- The [operator backup](../recovery/README.md) preserves immutable registrations and the outstanding delivery set at the outbox snapshot. Restore into an empty event registry, reconcile with live subscriptions and resume with current access checks. Leases expire at restore. Archives predating queue support require a separate resync. Replaying every retained outbox record can duplicate acknowledged notices.
- Fanout is per matching durable consumer. Browser tabs should use the shared live router. The first migration does not implement topic predicate evaluation, endpoint authentication, queue retention, wake-up signals or automatic reconciliation. Review those integration points and measure write amplification before enabling it for a shared service.

Run `bash scripts/engine-check.sh` for isolated PostgreSQL tests. The crash test exits a Bun worker during delivery, advances the database lease deadline and verifies that recovery emits the same notice ID.

## Open browser tabs

The isolated mixed workspace uses [refreshHub](refresh.ts) for picked demo accounts on authenticated SSE connections. The write transaction calls PostgreSQL `pg_notify` with a scope digest. PostgreSQL dispatches it on commit and discards it on rollback. The local database is a trusted boundary. A digest can be guessed and does not grant access.

The proxy shares one listener across tabs, resolves current membership per person, and sends an empty `gap` only to readers of an affected private scope. The existing client refetches through the scoped FHIR routes. No private resource, ID or change sequence enters the public event log. The proxy also checks for time-based expiry every 30 seconds. An opaque access stamp changes when the visible scope set changes. The browser reloads to discard cached results. This can interrupt an unsaved edit. The mechanism cannot recall data already delivered to a browser.

A database reconnect refreshes restricted viewers. A browser stream reconnect prompts a fresh read. Consumers needing delivery guarantees use the durable queue described above. The [browser rehearsal](../../../scripts/engine-access-browser.cjs) opens a private issue, waits for a delegated decision, then verifies the unavailable state after a separate roster transaction.
