# Search scheduling

The [request scheduler](../src/searchConcurrency.ts) limits concurrent expensive searches so a burst of issue lists leaves capacity for edits and point reads.

## Admission policy

After cache coalescing, Stoke maintains FIFO order separately for small suggestions and ordinary queued searches. A small suggestion asks for up to 24 entries, a projection (`_elements`) and a substring in an issue summary or page or form title. Offsets, explicit totals, included resources and full-text queries disqualify it. Other sorted Task searches and substring searches still queue in the ordinary lane. Point reads, attendance and writes bypass both lanes.

Each free slot can admit a request from either lane. While both have work, **at most six suggestions pass before the next ordinary search starts**. This covers two typical palette actions. The count is shared across slots. A newly arriving list can use all available capacity when suggestions are idle. The scheduler never interrupts a running query. Abandoned callers and the four-second queue timeout still apply. After the oldest waiter in either lane has waited one second, both lanes follow arrival order until the backlog clears. This limits overtaking under heavy load. Searches can still time out.

## Reusing subsequent pages

Stoke leaves the first 50 results alone. When the user continues, it asks HAPI once for a block of 200 full entries. Pages 2–5 share one block and pages 6–9 share the next. The reused entries come directly from HAPI in the original order. Their JSON keeps decimal precision. Stoke reconstructs the self, next and previous links for the requested offset and 50-row page.

Only exact tracker and workflow-state filters sorted by modification time with an ascending ID tiebreaker and an accurate total qualify. Extra parameters, other page sizes, non-aligned offsets, no-store requests and explicit Prefer headers use the normal path. Unfamiliar upstream bundles and out-of-range pages retry the ordinary request. Blocks live in the same bounded cache as other reads. Matching updates in the same state invalidate them because the sort order or contents can change. State transitions invalidate both the old and new state, including in-flight cache fills. Inspect `searches.windowsBuilt`, `windowsReused` and `windowsRetried` in `/ops/stats`.

See the [window implementation](../src/taskSearchWindow.ts). Run `bun test src/searchConcurrency.test.ts src/taskSearchWindow.test.ts` to check scheduling, eligibility and invalidation.
