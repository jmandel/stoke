# Sizing a working group meeting

Plan for **450 people following live minutes in 20 rooms**. In the [shared issue scenario](#every-participant-opens-every-issue), 50 write, 400 watch, and all open each issue their group discusses. Forty-five also browse the wiki. A separate [quarter change](#quarter-change-with-browsing-and-attendance) concentrates 300 check-ins in one minute. An issue open here means a view. One person opening a link and the whole room following it have different costs.

The busiest test still exposed slow cold searches. Check-in reached 705 ms p95 from submission to visibility while issue lists took 2.60 s p95. In the 72-second in-session run with wiki browsing, issue detail took 14 ms p95. Both timings use loopback on the load VM and exclude rendering. We have yet to measure a full session across the network.

For context, [HL7 counted 461 attendees in Atlanta](https://hl7news.hl7.org/2025/01/17/update-from-headquarters/) and [371 in person plus 47 remote in Pittsburgh](https://hl7news.hl7.org/2026/01/07/update-from-hq/). Connectathon counts are separate. The initial quarter-change model assumes one Stoke tab per person. An issue tab alongside minutes adds a connection and may add presence traffic.

## What the historical exports show

Run `bun scripts/wgm-traffic.ts` against the December 12 snapshot. It covers 55,308 issues across all exported Jira projects (FHIR, HTA, UP and PSS) and 47,307 current pages across 152 eligible Confluence spaces. Exclude restricted records and the board space. Compare Monday through Friday local time with the median of four Monday–Friday windows two and three weeks either side. Adjacent weeks can include preparation, follow-up, holidays and other events.

| WGM | Jira events | Nearby median | Peak minute | Jira authors | Observable wiki events | Spaces |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [Atlanta, Sep 2024](https://hl7news.hl7.org/2025/01/17/update-from-headquarters/) | 1,405 | 1,446.5 | 30 | 118 | 771 | 55 |
| [Virtual, Jan 2025](https://hl7news.hl7.org/upcomingevents/list/?eventDisplay=past&tribe-bar-date=2025-08-11) | 1,788 | 983 | 37 | 111 | 891 | 53 |
| [Madrid, May 2025](https://hl7news.hl7.org/event/may-2025-working-group-meeting-and-hl7-fhir-connectathon/) | 2,138 | 702.5 | 45 | 99 | 990 | 53 |
| [Pittsburgh, Sep 2025](https://hl7news.hl7.org/2026/01/07/update-from-hq/) | 1,645 | 1,438.5 | 48 | 96 | 593 | 52 |
| [Virtual, Jan 2026](https://dev3.hl7.org/events/workgroupmeetings.cfm) | 2,203 | 1,263 | 42 | 119 | 676 | 60 |
| [Rotterdam, May 2026](https://info.hl7.org/may-2026-wgm) | 1,683 | 1,496.5 | 216 | 95 | 670 | 49 |
| [Rockville, Sep 2026](https://info.hl7.org/member-toolkit/events) | 1,807 | 1,427 | 20 | 108 | 600 | 48 |

The median week had 1,788 Jira events affecting 871 distinct issues. The median of the seven event-to-baseline ratios was 1.27. A Jira event is an issue creation, one changelog history group or a comment. Several events may follow one action. Peak minute means one clock minute. Bulk edits can dominate and some activity may be unrelated to the WGM. The four projects exclude BALLOT. Author counts use nonempty usernames.

The Confluence count includes page creation, the last visible edit for a revised page, comments and attachment creation. The snapshot omits intermediate saves and pages subsequently deleted. Attachment creation can include automated uploads. It cannot establish attendance, read volumes, draft saves or plug-in check-in traffic. A page created in advance and edited again after the WGM can contribute zero. Never add the two systems' author counts to estimate attendance.

The busiest 90-minute window in each week had observable wiki activity in **10–14 distinct spaces**. The busiest fixed 15-minute Jira interval had **9–12 distinct authors**. These are separate maxima. Quiet readers, group meetings without a save, and parallel sessions in one space are invisible. Conversely, an active space may have no one at the meeting.

One account generated 216 of 216 events in Rotterdam’s busiest minute and 48 of 48 in Pittsburgh’s. Simulate bulk operations separately from the arrival of people at a new session. The seven peak five-minute Jira totals were 38, 51, 50, 59, 52, 319 and 41 in chronological order.

## Model for a quarter change

- In session, 100–200 active readers making a navigation every 15–25 seconds at 2.5 FHIR reads per navigation gives **10–33 reads/s**. The 2.5 comes from the tested mix, with overhead for bootstraps, searches and comments.
- A cold opening of a test minutes page containing one attendance roll made 10–12 FHIR reads in Chromium. At 300 opens per minute this adds 50–60 reads/s, excluding the application shell, assets, subscription setup and stream connections.
- At 300 check-ins per minute allow **5 QuestionnaireResponse writes/s**. One change triggers one roll read per viewing tab. At 10–20 viewers of that roll, allow another 50–100 reads/s before coalescing. The browser groups changes within 600 ms. Assume smaller groups or longer check-in windows for a lower estimate. In a plenary, test a much larger single roll separately.
- Combining those assumptions yields **110–193 reads/s** for a busy minute. Use **200 reads/s plus 5 attendance writes/s** as a test target. Concentrating the same arrivals into ten seconds yields 30 writes/s. Some participants may never open Stoke, and a week-wide check-in could replace several visits.
- 300 active presence publishers at a 20-second heartbeat add about 15 ephemeral messages/s. Track stream delivery and live editing separately. Checkpoint writes, issue votes, reads by agents, visitors outside the meeting and individual network conditions need additional scenarios.

The local three-tab experiment initially showed seven follow-up reads per writer and stale data for the observer. With targeted refresh, two simultaneous check-ins caused just three roll reads across all three tabs. The observer saw both marks. Run `node scripts/check-quarters.cjs --mobile` on rehearsal for a reproducible two-tab check, including an independent observer.

## Load VM observations

December 13 UTC, build `cf4844d`, on the isolated 2-vCPU test VM and dedicated generator. Follow [the read-driver setup](load-driver.md), first with `broad`, then with `quarter`. The latter runs the same validated read mix with 64 readers for 25 seconds then 96 for 30 seconds, after a probe and smoke check. The driver waits 1–2 seconds between journeys and slows as responses take longer. These are short closed-loop measurements. They exclude writes, presence and stream delivery.

| Readers | Requests | Reads/s | HTTP p95 | Proxy p95 | Journey p95 | Journey p99 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 367 | 11.66 | 166 ms | 52.5 ms | 215 ms | 236 ms |
| 32 | 2,957 | 47.92 | 139 ms | 30.2 ms | 215 ms | 305 ms |
| 64 | 2,390 | 88.95 | 256 ms | 139.2 ms | 440 ms | 1,167 ms |
| 96 | 4,490 | 140.67 | 119 ms | 6.4 ms | 196 ms | 239 ms |

Zero failed requests or journeys in these stages. The later stage reused search terms, pages and issue keys. Cache warmth and VM scheduling can shift percentiles. At 64 readers one in a hundred journeys took at least about a second. Over the 80-second observation around the last two stages, CPU work averaged 24%, steal 2.3% and minimum available memory was 1,220 MiB. HTTP timings include the SSH relay. The data on this VM has fewer wiki pages than the shared demo.

Six separate fresh Chromium contexts during the 32-reader stage opened the FHIR-I tree in 916–1,437 ms, opened its first page in 167–301 ms and measured 19–46 ms per search keystroke through two animation frames. Three were 390 pixels wide and three were 1366. No overflow or uncaught errors were detected. The browser probe deliberately excludes subscriptions and writes.

These results support the normal browsing estimate. The attendance and editing tests below isolate two distinct parts of the meeting. A cold start with both happening simultaneously remains untested.

### Quarter change with browsing and attendance

In a separate one-minute run on build `a1376b1`, 300 tabs watched 20 rolls. The driver sent five self-check-ins per second while attempting 50 navigation journeys per second. All 300 records were verified, all 4,500 notifications arrived and all 300 tabs saw their complete roll. There were 7,315 browsing requests and 4,485 roll refreshes in about 60 seconds, or roughly 195 reads/s including drain time. The driver skipped 75 of 3,000 planned journey starts when busy. No completed journey failed.

**The tail was slow.** Median check-in time was 22 ms, p95 was 3.37 s. First visibility on a viewer's roll took 631 ms at median and 5.17 s at p95. Browsing HTTP p95 was 1.11 s. This is a stress result, insufficient to claim comfortable capacity at 200 reads/s. The proxy saw up to 118 concurrent upstream requests. Cache warmth, the shared generator CPU and VM scheduling may affect the result. The two-VM attempts lost the relay, so these figures use loopback.

[Four follow-up runs with a fresh proxy](load-host.md#keeping-check-ins-responsive-during-a-cold-search-burst) tested schedule caching and limits on simultaneous cold searches. On `48d7abc`, check-in p95 was 64 ms and visibility p95 was 705 ms. All 300 marks and 4,500 deliveries were verified. Issue lists and suggestions slowed during the opening search burst.

### Why cold searches still take seconds

On `48d7abc`, 134 sorted issue list misses consumed 32.4 seconds of HAPI time across two search slots. List p95 was 2,604 ms. Issue suggestions had a p95 of 1,118 ms even though their 50 misses averaged just 67 ms upstream. The two routes share a queue.

The load VM ran HAPI 9.0.0 with ten database connections and Lucene full-text search enabled. Read-only PostgreSQL `EXPLAIN ANALYZE` runs using query shapes from `pg_stat_statements` showed where time went. A published FHIR issue list grouped 28,952 matches to return 200 IDs in 120 ms. A `summary:contains=minutes` lookup scanned 56,008 normalized summaries to find eight matches in 13 ms. These timings cover individual SQL statements outside the burst.

1. **Test adjacent page reuse first.** For tracker and state filters sorted by modification date with ID as a tiebreaker, compare ordinary 50-row pages with 200 ordered IDs and 50 full Tasks fetched by `_id` as in `src/orSearch.ts`. Invalidate on matching writes. Verify IDs, order and totals against direct HAPI results, including after transitions. Measure one-page visits separately because the extra fetch may hurt them.
2. **Then test scheduling.** Give small suggestions bounded preference while keeping both slots available to lists when suggestions are idle. Repeat the mixed run with a fresh proxy. Compare list, suggestion and check-in p95 and p99, skipped starts and errors.

## In-session minutes and issue work

Josh's scenario uses 20 work groups. For each group, 2–3 people take minutes and 20 others follow the same draft in edit mode. That makes 440–460 concurrent tabs. Each group considers 100 candidates per hour and resolves 10. One person screens all 100. Everyone in the room opens each issue discussed, including every issue put to a vote. Count the screener once. The number discussed is unknown.

| Issues discussed per group per hour | Issue views per hour across 20 groups | Mean views/s |
| ---: | ---: | ---: |
| 10 (only voted items) | 6,300 | 1.75 |
| 30 (illustrative) | 14,900 | 4.14 |
| 100 (stress test) | 45,000 | 12.50 |

For 450 tabs, views/hour = 2,000 + 430 × issues discussed per group. Each room generates a burst of 22–23 views over 1.2 seconds when a link is shared. The 200 resolution votes per hour are included in those discussions. A view means opening an existing issue with its comments and attachments. The test also queries filtered lists. Each decision uses two workflow forms, proposal and resolution with vote, and checks the saved state and version. Fixture creation is outside the timed interval.

For comparison, count FHIR changelog entries going from Submitted, Triaged or Waiting for Input to either resolved state. In chronological order the seven peak rolling hours had 26, 21, 27, 19, 55, 31 and 25 such transitions. Weekly totals were 163, 193, 256, 189, 283, 185 and 218. These count recorded transitions, which can lag the meeting and exclude outcomes such as deferral. A 200/hour stress rate is 3.6 times the largest observed hourly count. Issue views are an assumption throughout.

[Run the mixed session](load-driver.md#weeklong-minutes-with-issue-work) for 72 seconds. Ten groups have two writers and ten have three. Each of 50 writers appends one five-character batch and moves their cursor every second. Each of the 400 followers sends awareness every five seconds. That produces about 180 incoming messages/s plus two draft checkpoints per second. The server sends a copy to every tab watching that draft. Excluding echoes, each second carries 1,080 typing deliveries and about 2,800 awareness deliveries. The latter are cursor and presence updates.

Each synthetic draft has 48,344 characters. In the eligible export, a title containing WGM or working group meeting and a reference to minutes, plus mentions of Monday and Thursday, identified 206 candidate pages. Median plain-text length was 6,084 characters, p90 was 35,083 and p95 was 48,057. This is a rough size comparison, since the test uses Markdown.

### Baseline with one person opening each issue

Build `a1376b1`, December 13 UTC. The 72-second session used 450 independent Yjs documents and streams on the same VM as Stoke, HAPI and PostgreSQL. There were 20 shared drafts and 70 distinct simulated editing accounts, with separate sessions for followers across rooms. All 20 drafts converged, matched the subsequent FHIR reads and left the corresponding published versions unchanged. All 40 views and four workflow decisions completed. No session errors were recorded.

| Operation | Count | Median | p95 | Maximum |
| --- | ---: | ---: | ---: | ---: |
| Join message | 450 | 17 ms | 34 ms | 49 ms |
| Send typing batch | 3,600 | 2 ms | 7 ms | 79 ms |
| Apply typing batch on a peer | 77,760 | 2 ms | 8 ms | 76 ms |
| Checkpoint and announce | 140 | 53 ms | 138 ms | 200 ms |
| Filtered issue list | 20 | 126 ms | 168 ms | 211 ms |
| Issue detail only | 40 | 9 ms | 36 ms | 58 ms |

The four resolve POSTs took 46 ms at median and 64 ms at maximum. Form population, proposal and verification are separate requests. Over 71 seconds of overlap the VM averaged 36.7% CPU work and 2% steal. Minimum available memory was 796 MiB. The 12,924 live messages in this interval incurred zero HAPI calls according to the proxy route counters.

A previous attempt from the generator VM reached 450 subscriptions but lost the SSH forward under traffic. Peer delays reached seconds on that path. Running locally removes that relay and includes the generator's CPU use. Neither run estimates phone rendering time, remote network latency or hour-long stability. Repeated full-state reconnects during testing also exposed overcounting against the server's shared document budget. The fix accounts for missing Yjs changes on reconnect. Regression tests cover unchanged reconnects and actual exhaustion separately.

### Every participant opens every issue

All three runs verified 20 saved drafts, all 77,760 expected typing deliveries and four recorded resolutions, with no reported errors. With 450 tabs in 20 rooms, sharing links multiplied the 40 issue opens to 900. The protocol driver made three reads per view. **The fresh proxy needed just 120 HAPI calls for 2,700 reads.** Each new issue cost one upstream search apiece for the issue, comments and attachments. The other reads produced 2,579 cache hits and one request that joined a pending lookup. The previously used proxy needed 12 HAPI calls and served 2,688 hits. This reuse depends on participants requesting the same data at nearly the same time.

All runs here used server `a1376b1` and the workload in `86acda5` on December 13 UTC. Each ran on loopback for 72 seconds. “Fresh” means only the Bun proxy restarted. HAPI and PostgreSQL stayed running.

| Operation | Count per run | Used proxy | Fresh proxy | Fresh proxy plus wiki browsing |
| --- | ---: | ---: | ---: | ---: |
| Apply typing batch on a peer, p95 | 77,760 | 12 ms | 9 ms | 7 ms |
| Checkpoint and announce, p95 | 140 | 926 ms | 190 ms | 219 ms |
| Filtered issue list, p95 | 20 | 1,283 ms | 468 ms | 274 ms |
| Issue, comments and attachments together, p95 | 900 | 20 ms | 17 ms | 14 ms |
| Slowest resolve POST | 4 | 1,286 ms | 83 ms | 240 ms |

Some operations stalled together even with a warm cache. During one second of the first run, 13 Composition writes averaged 904 ms, including 881 ms attributed to HAPI. A workflow transition took 1,282 ms, including 1,245 ms upstream. The VM observer recorded 27 concurrent upstream calls at that sample. The proxy served only one of 20 filtered lists from cache over this run. The data supports investigating short periods of contention around saves and searches. It cannot establish the cause of the stall or a repeatable effect of cache warmth.

In the final run, 45 of the 450 participants also looked for wiki pages. They opened 180 pages, 133 distinct. The p95 was 10 ms for loading and locally filtering an outline, 113 ms for the first four parallel palette searches and 30 ms for fetching a page with comments and attachments. The slowest palette search took 523 ms. Of the 360 component searches, 177 hit the cache. All 90 searches restricted to the current author went upstream. The driver used 14 terms and skipped full-text fallback, debounce, macro expansion and rendering.

Over a 71-second interval starting with the first observer sample showing a filtered issue list, the wiki run averaged 39.0% CPU work and 1.7% steal. Minimum available memory was 696 MiB. Of 1,088 HAPI calls during that interval, zero were attributable to the 12,920 live message POSTs. During initial setup, live message POSTs incurred 70 upstream calls. The two runs without wiki browsing averaged 40.5% and 37.9% CPU work over comparable intervals. The short runs establish that the workloads completed together. Sustained load, remote browsers, more varied search terms and overlapping check-ins still need measurement.
