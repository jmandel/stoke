# Scheduling cold searches

When several groups arrive together, one global search box can wait behind many unrelated sorted issue lists. The palette makes three small searches in parallel, so the last response sets its visible latency. Giving the whole burst of suggestions equal priority with a single list would roughly reproduce their arrival mix in a cold workspace. A 3-to-1 experiment bore this out.

## Admission policy

After cache coalescing, Stoke maintains FIFO order separately for small suggestions and ordinary queued searches. A small suggestion asks for up to 24 entries, a projection (`_elements`) and a substring in an issue summary or page or form title. Offsets, explicit totals, included resources and full-text queries disqualify it. Other sorted Task searches and substring searches still queue in the ordinary lane. Point reads, attendance and writes bypass both lanes.

Each free slot can admit a request from either lane. While both have work, **at most six suggestions pass before the next ordinary search starts**. This covers two typical palette actions. The count is shared across slots. A newly arriving list can use all available capacity when suggestions are idle. The scheduler never interrupts a running query. Abandoned callers and the four-second queue timeout still apply. The bound guarantees turns, not a completion time when the server is overloaded.

## Local comparison

Run these commands from a checkout with a seeded local HAPI instance on port 8196.

```sh
bun test src/searchConcurrency.test.ts
bun scripts/bench-search-scheduling.ts
```

The benchmark uses GET against loopback only. It runs the admission code directly ahead of HAPI with two slots and supplies the search traffic from the first 3.84 seconds of the [mixed driver](../scripts/load-driver.ts) at 50 journeys per second. Each trial sends 32 different sorted filtered lists and 32 sets of three suggestions. The FIFO control sends every job through the ordinary lane with identical HTTP requests. A short warm-up and reversed trial order reduce first-use effects. All requests miss the proxy cache by construction. HAPI and Postgres may be warm.

December 13, 2026. Local HAPI 8.10.0, 55,310 Tasks and 8,107 Compositions. Results from `8ba17eb` in milliseconds. Each row represents an independent trial. A palette finishes after all three requests complete.

| Policy | List p50 | List p95 | List p99 | Suggestion p95 | Palette p95 | Palette p99 | Total time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| FIFO | 1,759 | 2,875 | 2,964 | 2,814 | 2,857 | 2,874 | 6,764 |
| Six to one | 2,689 | 3,062 | 3,086 | 706 | 714 | 931 | 6,794 |
| Six to one | 2,646 | 2,951 | 3,157 | 636 | 645 | 846 | 6,623 |
| FIFO | 1,669 | 3,026 | 3,099 | 2,963 | 2,974 | 3,048 | 6,868 |

All four trials completed all 128 requests with zero queue drops. Palette p95 fell by about three quarters. A typical list waited about one second longer, while list p95 remained near three seconds. The policy shifts waiting time between visitors. It does not reduce the underlying work. The previous three-to-one policy produced palette p95s of 1,787 and 2,420 ms between FIFO runs of 1,186 and 2,720 ms, with enough runtime variation to make that comparison inconclusive.

This is a short contention test. Its p99 is the observed maximum at these sample sizes. It excludes compression, cache hits, non-search traffic, browser rendering, identity-specific fourth searches, attendance and concurrent updates. Compare with the [load host](load-host.md) before changing concurrency or extrapolating to an entire WGM session.

## Reusing the next pages

The [cold-list investigation](wgm-traffic.md#why-cold-searches-still-take-seconds) suggested fetching 200 ordered identifiers and loading a page of 50 Tasks at a time. With the local dataset, asking HAPI for the identifiers took nearly as long as fetching the full Tasks. For example, a preliminary read of Published took 594 ms for 200 identifiers and 615 ms for 200 full entries. A second search for 50 identifiers took another 83 ms.

Stoke now leaves the first 50 results alone. When the user continues, it asks HAPI once for a block of 200 full entries. Pages 2–5 share one block and pages 6–9 share the next. The reused entries come directly from HAPI in the original order. Their JSON keeps decimal precision. Stoke reconstructs the self, next and previous links for the requested offset and 50-row page.

Only exact tracker and workflow-state filters sorted by modification time with an ascending ID tiebreaker and an accurate total qualify. Extra parameters, other page sizes, non-aligned offsets, no-store requests and explicit Prefer headers use the normal path. Unfamiliar upstream bundles and out-of-range pages retry the ordinary request. Blocks live in the same bounded cache as other reads. Matching updates in the same state invalidate them because the sort order or contents can change. State transitions invalidate both the old and new state, including in-flight cache fills. Inspect `searches.windowsBuilt`, `windowsReused` and `windowsRetried` in `/ops/stats`.

Run `bun scripts/bench-task-search.ts` against the local 8196 rehearsal. This read-only check compares 23 pages from five searches. It verifies exact IDs, order, Task contents and totals against direct HAPI as well as the previous total cache. It also checks link offsets and page sizes. The final page in Waiting for Input contains only 35 entries. Run `bun test src/taskSearchWindow.test.ts` to exercise write invalidation in memory without changing the seed.

One sequential local HAPI 8.10.0 run with the window implementation from `896c91e` built five blocks, reused them 13 times and had zero fallback retries. Times below are sums in milliseconds for the pages **after** the unchanged first page, excluding rendering, network transit beyond loopback, and proxy admission.

| Filter and sort | Matches | Pages measured | Direct HAPI | Previous total cache | 200 IDs + page reads | 200 full entries |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Triaged, oldest first | 2,377 | 2–5 | 868 | 400 | 345 | 258 |
| Published, newest first | 29,317 | 2–5 | 1,984 | 1,250 | 653 | 487 |
| Waiting for Input, newest first | 135 | 2–3 | 417 | 281 | 206 | 179 |
| Triaged, newest first | 2,377 | 2–5 | 814 | 524 | 309 | 278 |
| Published, oldest first | 29,317 | 2–5 | 2,054 | 1,232 | 519 | 466 |

Stopping on page two has a cost. The second Published page, newest first, took 472 ms with the block versus 327 ms with the previous total cache. Each of the next three pages took 5 ms. Page one used the same code in both cases and measured 520 and 486 ms respectively. These individual timings are sensitive to machine load and cache warmth. Read the [load host results](load-host.md) for concurrent traffic.
