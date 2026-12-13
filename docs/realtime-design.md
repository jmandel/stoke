# Live synchronization

Imagine a work group editing minutes while a chair resolves an issue in another tab. People see the issue change, see who is in the document and see the scribe type. Each of those experiences makes a different promise.

| Signal | What a receiver knows | Where to recover |
| --- | --- | --- |
| Issue change | A resource version committed | Read the Task and its history |
| Presence | A session recently reported activity | Wait for its next renewal |
| Shared text | An editor sent a change | Rejoin the live document and check the saved draft |
| Publication | A page version committed | Read the published Composition |

Bun delivers all four over one HTTP stream per browser tab. HAPI stores the committed resources. See [workspace architecture](workspace-architecture.md) for the full request path and [permissions](security-model.md) for who may participate.

## 1. The event bus

When HAPI accepts a transaction, Bun invalidates affected reads, updates its derived views and hands the committed changes to the [live router](../src/live/server/index.ts). A failed transaction produces no change event. The [facts builder](../src/live/server/facts.ts) identifies the affected objects, spaces and other attributes used by [topic filters](../src/live/topics.ts).

A comment illustrates why the resource ID alone is insufficient. The resource that changed is a Communication. Someone watching its parent Task also needs to refresh the discussion. A client can subscribe to the object without knowing the IDs of future comments.

### Backstop reader

The [history reader](../src/live/server/backstop.ts) looks for versions written outside the normal commit path. It polls HAPI's system history every four seconds with a five-second overlap. It deduplicates by resource type, ID and version, and waits a poll before reporting an unclaimed version. This gives the normal path time to report its own commit.

Some types, including Binary, AuditEvent, Provenance and Subscription, are deliberately silent. Polling cannot reconstruct missed authorization, restore live typing or guarantee complete delivery after a bulk import. Seed before serving and rebuild derived views after a reset.

### Computed events

The [computed event helper](../src/live/server/computed.ts) can compare a derived value with its previous value. No computed topics are currently registered. The [topic registry](../src/live/topics.ts) is the authoritative list for clients.

## 2. Subscriptions

Create one R4 Subscription at a time with `POST /fhir/Subscription`. Its criteria name the topic canonical. Backport filter extensions narrow what matches. Use PUT on the registration to change filters and DELETE to stop it. The [subscription handler](../src/live/server/subscriptions.ts) validates the topic, filters, channel, owner and token scope.

| Channel and credentials | Storage | When Bun restarts |
| --- | --- | --- |
| SSE without an agent token | Bun memory | The client creates replacement registrations |
| SSE with an agent token | HAPI | Reopen the stream with the existing IDs |
| HTTPS rest-hook | HAPI | Bun reloads the registration |

Stoke implements matching and delivery. Native HAPI subscription delivery stays disabled. A durable registration preserves interest in a topic. It does not preserve a queue of undelivered events.

### Clients

The [browser client](../src/live/client.ts) combines component requests into at most five registrations. A large minutes page with many embedded issue queries can share a single watch for changes to Tasks.

| Watch | Topic | Filter |
| --- | --- | --- |
| Space | `space-activity` | Space keys |
| Object | `object-activity` | Focus references |
| Live lists | `site-activity` | Resource kinds |
| People | `presence` | Space or subject |
| Draft | `doc-update` | Draft references |

Navigation updates the filters. Changing identity rebuilds the registrations. Connected tabs renew automatically. A closing tab attempts deletion and a sweeper reclaims abandoned registrations. Temporary registrations avoid a database write on each navigation.

### The SSE channel

Open the following request with the same credentials used to register. On reconnect pass the last received event ID in `Last-Event-ID`.

```http
GET /fhir/$stream?subscription=id1,id2 HTTP/1.1
Accept: text/event-stream
```

| Frame | Client behavior |
| --- | --- |
| `fhir-notification` | Inspect the R4 backport notification Bundle. Distinguish the initial handshake from an event. Refresh affected data. |
| `heartbeat` | Keep the connection alive without refreshing content. |
| `presence` | Update or expire a participant session. |
| `doc-update` | Pass the message to the shared editor. |
| `subscription-ended` | Drop the expired or deleted registration and recreate it if still needed. |
| `gap` | Reread current resources and reconcile local edits. |

Event IDs are global. A skip between two IDs is normal when other topics are busy. The [replay buffer](../src/live/server/bus.ts) retains up to ten minutes, 5,000 events or 32 MiB, whichever bound it reaches first. The [stream handler](../src/live/server/stream.ts) can disconnect a slow reader. A missing tab registration after a restart returns 404. Recreate it and refresh the visible data.

An agent that must account for every decision should reconcile resource history and transition records. Counting stream frames can double-count overlapping subscriptions or miss events during downtime.

### Delivery limits

A stream accepts up to five registrations. The default limits are 40 live registrations per account and 3,000 anonymous registrations overall, with 1,500 per client address. The address allowance accommodates an entire venue sharing a network. See [subscription limits](../src/live/server/subscriptions.ts) for overrides.

An HTTPS webhook must return a successful handshake before activation. Bun retries failed deliveries with backoff and suspends the registration after six consecutive failures. Check the receiver and reconcile missed changes before resuming. Keep credentials in protected headers as described in [subscription permissions](security-model.md#subscriptions).

## 3. Presence

The [presence client](../src/live/presenceClient.ts) posts a FHIR message Bundle to `/fhir/$process-message`. A subject identifies what someone is looking at. A session distinguishes two tabs belonging to the same person. The reported state is viewing, editing, idle or left.

The [server](../src/live/server/presence.ts) supplies identity and time, then keeps the latest unexpired message per subject, person and session. It replays matching sessions when listeners join or change filters. The browser renews every 20 seconds with a default lifetime of 60 seconds. Leaving removes that session immediately. Closing a laptop can leave its indicator visible until expiry.

Presence circles and cursor labels come from different sources. The shared editor sends cursor positions through Yjs awareness. Neither signal writes attendance to a meeting roll.

## 4. Field edits

For a single issue field, describe the intended change with a patch. A JSON Patch `test` lets the caller protect the old value while allowing unrelated work to proceed. For example, to change a priority only if it is still routine, send this body to `PATCH /fhir/Task/{id}` with `Content-Type: application/json-patch+json`.

```json
[
  {"op":"test","path":"/priority","value":"routine"},
  {"op":"replace","path":"/priority","value":"urgent"}
]
```

A failed test returns 409. Read the new value before deciding whether to retry. The [patch implementation](../src/patch.ts) also accepts a subset of FHIRPath Patch expressed as Parameters. Both paths evaluate the resulting resource under the normal write rules. To resolve an issue, invoke its workflow transition.

## 5. Co-editing

The [editor](../client/wiki/Studio.tsx) and [collaboration client](../src/wiki/coedit.ts) share a Yjs document containing the Markdown and title. Bun keeps the live session in memory. The [message definitions](../src/live/doc.ts) describe four exchanges through `$process-message`.

| Message | What happens |
| --- | --- |
| `join` | The first editor seeds a session from the draft or page. Later editors receive the session's merged state. |
| `update` | Editors batch local changes. Bun merges them into the session and fans them out to peers. |
| `awareness` | Editors send cursor and selection changes. Bun supplies the displayed identity. |
| `checkpoint` | After a successful draft save, the saving editor announces the new base version and content hash. |

The editor with the lowest session ID saves after a pause, periodically during continuous typing and when leaving. The save carries `If-Match` and `X-Stoke-Doc-Lineage`. The lineage identifies which live session produced a saved draft. A later checkpoint from the same session advances the base. An outside edit, including a direct agent update, requires comparing the base, incoming draft and live text. The [merge code](../src/wiki/merge.ts) brings those changes back into the session.

If Bun restarts, a surviving editor can reseed it. A returning editor with a different lineage reconciles unsent text against the new session. A local recovery copy can help after a browser crash. If every live and local copy disappears, only the last successful checkpoint is recoverable. See [editor recovery](editor-recovery.md) for failure cases.

## 6. Publication

The [page model](../src/wiki/model.ts) maps title and Markdown sections onto Composition. A draft has its own stable ID and preliminary status. A reader following the published page continues to see its last publication while editors work.

Publishing first saves the draft. The caller invokes `POST /fhir/Composition/{id}/$publish` with the draft version in `If-Match` and can also guard the published version with `X-Stoke-Page-Version`. Bun credits contributors and records the publisher. The draft stays open. A new keystroke after the snapshot belongs to a future publication.

## 7. Verification

Use [live unit tests](../src/live/server) for replay and routing. The [proxy suite](../scripts/test-proxy.ts) exercises real requests and [browser checks](../scripts/check-coedit.cjs) exercise concurrent editing. Run write tests against a disposable workspace. In particular, distinguish seeing text in a peer's editor, recovering it from the saved draft and seeing it in the published reader.
