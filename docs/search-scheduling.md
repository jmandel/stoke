# Search scheduling

The [request scheduler](../src/searchConcurrency.ts) limits concurrent expensive searches so a burst of issue lists leaves capacity for edits and point reads.

## Native PostgreSQL preview

**An issue list now waits up to eight seconds for a response, including any retry.** The
[server](../src/engine/store.ts) allows four seconds to get a search slot.
If the queue times out, it returns HTTP 503 with `Retry-After: 2`. For an
active FHIR GET, the [browser](../src/fhir.ts) waits 2–2.2 seconds and retries
once. The issue list shows “Search busy. Retrying…” during that wait and the
second attempt. Its eight-second timer begins when the list starts its read.
It covers the queue, network, SQL and response transfer across both attempts.
Rendering and work before the request starts add to the click-to-result time.
Other searches can still wait 10–10.2 seconds for two full queue timeouts
plus backoff, in addition to network and execution time. Cancellation or an identity change stops
the pending retry. This retry path never replays writes.

### What users see today

| Surface | After the last attempt fails |
| --- | --- |
| [Issue tracker](../client/issues/Issues.tsx) | A failed refresh retains rows for the same query and identifies them as the last successful search. A failed new query shows an error and Retry. Only successful empty results show “No issues match”. |
| By status | “Counts unavailable” with Retry. |
| [Quick search](../client/search/QuickFind.tsx) and [full search](../client/Find.tsx) | All-types search keeps successful groups and names the failed ones. Retry restarts the search. |
| [Loading more](../client/discovery.ts) | Existing hits stay visible. A 503 shows a generic HTTP error and Retry attempts the same continuation. Expired searches offer a fresh start. |

### What the load test tells us

The [native scheduler](../src/engine/search/admission.ts) limits expensive
searches per worker's database pool. By default, five of ten request connections
can run scheduled searches. `STOKE_ENGINE_POOL_SIZE` sets the pool size.
`STOKE_ENGINE_SEARCH_LIMIT` can lower the ceiling of half the pool, rounded
down. Waiting searches hold no connection. Point reads, writes and cursor
continuations bypass this queue.

In two local R144 runs on December 16, 2026, the [driver](../scripts/engine-capacity.ts)
offered 40 mixed user actions per second for 12 seconds across 400 identities.
One action can trigger several requests.

| Pool size | Search slots | Failed actions | Median | p95 |
| ---: | ---: | ---: | ---: | ---: |
| 4 | 2 | 45 of 480 | 348 ms | 4,854 ms |
| 10 | 5 | 0 of 480 | 19 ms | 248 ms |

Both settings changed together and the second run reused a warmer database.
The [HTTP benchmark](engine-capacity.md) omits browser retries and rendering.
These runs establish neither the best limit nor sustained capacity on the demo host.

### Browser regression check

Run `node scripts/check-issue-search-retry.cjs` from the workspace root with
Bun, Chromium and Playwright installed. It builds the current client and
intercepts every request. A 503 with a one-second retry delay is followed
by success, another 503 or a stalled request. The check covers manual Retry,
retained rows, cancellation during backoff, successful empty results and the
shared deadline. It prints elapsed times for the simulated cases. Use the
HTTP benchmark separately for database capacity.

### Follow-up checks

1. Vary one setting at a time on deployment hardware. Repeat cold and warm runs under sustained load. Track queue time, SQL time, failures and edit latency separately.
2. Measure live clicks to usable results or visible errors with the issue-list budget. Evaluate retry feedback and deadlines on the remaining search surfaces.

## HAPI admission policy

After cache coalescing, Stoke maintains FIFO order separately for small suggestions and ordinary queued searches. A small suggestion asks for up to 24 entries, a projection (`_elements`) and a substring in an issue summary or page or form title. Offsets, explicit totals, included resources and full-text queries disqualify it. Other sorted Task searches and substring searches still queue in the ordinary lane. Point reads, attendance and writes bypass both lanes.

Each free slot can admit a request from either lane. While both have work, **at most six suggestions pass before the next ordinary search starts**. This covers two typical palette actions. The count is shared across slots. A newly arriving list can use all available capacity when suggestions are idle. The scheduler never interrupts a running query. Abandoned callers and the four-second queue timeout still apply. After the oldest waiter in either lane has waited one second, both lanes follow arrival order until the backlog clears. This limits overtaking under heavy load. Searches can still time out.

## Reusing subsequent pages with HAPI

Stoke leaves the first 50 results alone. When the user continues, it asks HAPI once for a block of 200 full entries. Pages 2–5 share one block and pages 6–9 share the next. The reused entries come directly from HAPI in the original order. Their JSON keeps decimal precision. Stoke reconstructs the self, next and previous links for the requested offset and 50-row page.

Only exact tracker and workflow-state filters sorted by modification time with an ascending ID tiebreaker and an accurate total qualify. Extra parameters, other page sizes, non-aligned offsets, no-store requests and explicit Prefer headers use the normal path. Unfamiliar upstream bundles and out-of-range pages retry the ordinary request. Blocks live in the same bounded cache as other reads. Matching updates in the same state invalidate them because the sort order or contents can change. State transitions invalidate both the old and new state, including in-flight cache fills. Inspect `searches.windowsBuilt`, `windowsReused` and `windowsRetried` in `/ops/stats`.

See the [window implementation](../src/taskSearchWindow.ts). Run `bun test src/searchConcurrency.test.ts src/taskSearchWindow.test.ts` to check scheduling, eligibility and invalidation.
