# Rehearse a Working Group Meeting on the embedded engine

From the repository root, run `bash scripts/engine-check.sh --workspace --wgm pair`. The only argument after `--wgm` is a profile. No destination, credentials, browser, HAPI service or existing database are needed. The [wrapper](engine-check.sh) requires Docker, OpenSSL and Bun.

| Profile | Rooms | Connected tabs | Timed interval | Agenda items | Decisions |
| --- | ---: | ---: | ---: | ---: | ---: |
| pair | 2 | 45 | 36 s | 2 | 1 |
| community | 20 | 450 | 72 s | 40 | 4 |
| sustained | 20 | 450 | 180 s | 100 | 10 |
| quarter | 20 | 450 | 90 min | 3,000 | 300 |

The [workspace harness](engine-workspace.ts) starts disposable PostgreSQL, a FHIR HTTP adapter on a random loopback port and the ordinary Bun proxy on 127.0.0.1 port 18880. That port must be free. The wrapper waits for its own proxy to report the exact upstream before running the [existing WGM driver](load-wgm.ts). Leave time for the seed, stream joins and issue creation before the timed interval and final draft verification afterwards.

The [synthetic seed](engine-wgm.ts) adds 450 named attendees, one co-chair recorder, three spaces with 84 wiki pages and 480 triaged issues to the decision fixture. Each room uses a separate 48,344-character minutes page in the same space. Alternating rooms have two or three active editors and twenty followers. The shorter profiles reuse follower accounts across rooms. The quarter uses 450 distinct participants and a shared recording identity for workflow actions. The driver makes a real new issue for every planned vote and moves it through the FHIR feedback workflow. Everyone in a room opens the agenda issue. One in ten participants in the 20-room profiles also searches or browses wiki pages.

The protocol clients run on the same host as the services. This measures live delivery, saves, room convergence, searches and transitions on a small public corpus. It excludes browser rendering, wide-area network latency, real imported history and confidential access rules. Comments and attachment lists are queried but start empty. Use the separate `--workspace --browser --wiki` journey to test publishing.

The proxy logs text alongside the driver's JSON records. Keep the complete output. Check the exit code, the number of verified rooms, expected and observed peer deliveries, replica divergence, incomplete schedules, pacing misses and cleanup errors. Timing failures count even if every final draft matches.
