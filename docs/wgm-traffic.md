# Sizing a working group meeting

For a 400–500 person in-person meeting I would test 300 connected people, 100–200 actively navigating, and a separate minute when 300 people check in. [HL7 counted 461 attendees in Atlanta](https://hl7news.hl7.org/2025/01/17/update-from-headquarters/) and [371 in person plus 47 remote in Pittsburgh](https://hl7news.hl7.org/2026/01/07/update-from-hq/). Connectathon counts are separate. The numbers below assume one Stoke tab per person. An issue tab alongside minutes adds a connection and may add presence traffic.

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

These results support the normal browsing estimate. A full quarter-change test still needs synchronized arrivals, attendance writes, subscription traffic, different group sizes, co-editing and a cold cache. The 200 reads/s planning target has not been established as capacity.
