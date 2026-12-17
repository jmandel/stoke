# Rehearse a Working Group Meeting on the embedded engine

From the repository root, run `bash scripts/engine-check.sh --workspace --wgm pair`. The only argument after `--wgm` is a profile. No destination, credentials, browser, HAPI service or existing database are needed. The [wrapper](engine-check.sh) requires Docker, OpenSSL and Bun.

| Profile | Rooms | Connected tabs | Distinct attendees | Timed interval | Agenda items | Decisions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| pair | 2 | 45 | 25 | 36 s | 2 | 1 |
| community | 20 | 450 | 70 | 72 s | 40 | 4 |
| distinct | 20 | 450 | 450 | 72 s | 40 | 4 |
| sustained | 20 | 450 | 70 | 180 s | 100 | 10 |
| quarter | 20 | 450 | 450 | 90 min | 3,000 | 300 |

The [workspace harness](engine-workspace.ts) starts disposable PostgreSQL, a FHIR HTTP adapter on a random loopback port and the ordinary Bun proxy on 127.0.0.1 port 18880. That port must be free. The wrapper waits for its own proxy to report the exact upstream before running the [existing WGM driver](load-wgm.ts). Leave time for the seed, stream joins and issue creation before the timed interval and final draft verification afterwards.

The [synthetic seed](engine-wgm.ts) adds 450 named attendees, one co-chair recorder, three spaces with 84 wiki pages and 480 triaged issues to the decision fixture. Each room uses a separate 48,344-character minutes page in the same space. Alternating rooms have two or three active editors and twenty followers. All profiles use a shared recording identity for workflow actions. The driver makes a real new issue for every planned vote and moves it through the FHIR feedback workflow. Everyone in a room opens the agenda issue. One in ten tabs in the 20-room profiles also searches or browses wiki pages.

Use `distinct` for the short 450-person check. It runs the same schedule as `community` with a separate account for each tab. Both `distinct` and `quarter` reject repeated room identities. The driver reports the observed count in `joined.identities`. Keep `community` for comparisons with earlier runs that shared the same twenty followers across rooms.

The protocol clients run on the same host as the services. This measures live delivery, saves, room convergence, searches and transitions on a small public corpus. It excludes browser rendering, wide-area network latency, real imported history and confidential access rules. Comments and attachment lists are queried but start empty. Use the separate `--workspace --browser --wiki` journey to test publishing.

The proxy logs text alongside the driver's JSON records. Keep the complete output. Check the exit code, the number of verified rooms, expected and observed peer deliveries, replica divergence, incomplete schedules, pacing misses and cleanup errors. Timing failures count even if every final draft matches.

## Imported issue reads

Run `bun scripts/engine-room-bench.ts` with `ENGINE_TEST_DB` pointing to an isolated local PostgreSQL fixture on loopback, database `postgres`. Load the public Tasks and Communications, including the Jira comments. Use a static fixture so the counts checked by each reader stay valid. The script selects the twenty FHIR issues with the most linked comments and checks the identifier lookup, comments, attachment search and four navigator queries. Compare totals and ordered first-page fingerprints across builds using identical data.

Add `--burst` to open one issue with 23 readers, run four different lists together, then open twenty issues with 450 readers split across rooms. These are simultaneous reads with an eight-connection pool. The timer includes pool wait. The driver calls the engine directly with distinct actors and public grants. It skips the proxy cache, browser, network and session grant resolution. A successful burst says nothing about edit convergence or authorization changes during a meeting. Use the timed rehearsal above for shared editing.

### Tracker switching

Run `bun scripts/engine-tracker-bench.ts` against an isolated PostgreSQL database with the current public Tasks and a local HAPI rehearsal on port 8197. It compares HTTP requests with a fully consumed and parsed response. The native cursor and window variants must agree on totals and every returned entry. The HAPI server has its own copy of the data.

December 14 local test, median milliseconds over three warm rotations, open issues ordered by modification time. PostgreSQL 16 used two CPUs and memory-backed storage with 161,196 Tasks. The engine used row-level security with a fixed public grant. HAPI ran without Stoke access control and had different host limits. Neither path measures live grant resolution, remote latency or browser rendering.

| Tracker | HAPI 50 | Cursor 50 | Window 50 | HAPI 500 | Cursor 500 | Window 500 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FHIR | 428 | 87 | 79 | 709 | 194 | 181 |
| HTA | 78 | 14 | 13 | 86 | 13 | 13 |
| CDA | 104 | 36 | 29 | 183 | 50 | 41 |
| BALLOT | 542 | 170 | 114 | 871 | 201 | 172 |

HTA and CDA returned all 81 and 153 matches on the larger request. A separate same-database comparison checked all ordered keys and versions under the old resource join and the scope-bearing tracker index. All four lists matched. For FHIR, fetching the complete 5,256-key list took 146 ms with the original policy and 42 ms with the new index and policy. The new index took 26 ms under the database owner, which bypasses row-level security. This control also skips reader transaction setup.

### Navigation and discovery

Run `bun scripts/engine-navigation-bench.ts --burst` on the isolated loopback database described above. Include current public workspace resources, comments and appointments. Install and populate the page tree to include the outline check. The harness builds a directory from the imported Groups, Practitioners and tracker definitions and runs the client’s global search against the embedded engine and calendar service. It checks stable destinations, consistent cold and warm calendar dates and complete pages under concurrent load. It reports the first call and the median of three repeats in milliseconds. PostgreSQL buffers can already be warm. HTTP proxy overhead, live membership resolution and rendering are outside this measurement.

Each burst uses a new engine instance. One hundred distinct public readers request the same four tracker windows, using eight database connections. The second burst advances the PostgreSQL snapshot with separate transactions, without modifying the fixture. This tests reuse under changing snapshot IDs. It does not measure the CPU or I/O cost of actual edits.

The engine resolves access inside every read transaction. Only public-only grants without a key restriction share bounded hit windows. A match requires identical PostgreSQL snapshot, index generation, grant epoch, SQL and bindings. A changed snapshot prevents reuse even if the write was unrelated. At most 32 windows of keys, versions and optional totals are retained per engine. The caller still reads each revision through row-level security.
