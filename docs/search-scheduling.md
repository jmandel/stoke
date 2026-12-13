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
