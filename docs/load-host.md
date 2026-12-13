# Isolated Stoke load target

`scripts/load-host.sh` deploys the committed server and frontend to the existing **stoke-load.exe.xyz** test VM. It binds a separate Bun service to 127.0.0.1:8799. The VM's previous service on port 8000 stays in place. Both use the same load-test HAPI FHIR on 127.0.0.1:8080 and its local PostgreSQL database. A write through one proxy is visible to the other after caches refresh. Use one proxy for each run and record which one.

The first workspace baseline used commit `1fb23de`. The VM had 2 vCPUs, 3.8 GiB RAM, no swap and approximately 3.2 GiB of free disk. HAPI counted 55,985 Tasks, 2,396 Compositions, 2,462 Practitioners, 38 Groups and 142 Questionnaires before testing. The existing data comes from earlier load rounds, including generated activity. This differs from a fresh seven-space workspace seed. Check data-dependent routes against this target before timing them.

## Deployment

From the development worktree on a Linux machine with Bun, Git, SSH and rsync, run these commands separately as needed. Coordinate restarts with the load driver.

```sh
scripts/load-host.sh check
scripts/load-host.sh deploy
scripts/load-host.sh status
```

`check` installs from the lockfile and builds both entry points in local scratch space. `deploy` repeats the check, transfers only runtime code and dependencies, then starts the service. It uses committed HEAD, independent of pending edits. To stage in advance, then run or roll back to that build, specify the same commit for both commands.

```sh
STOKE_LOAD_COMMIT=1fb23de scripts/load-host.sh stage
STOKE_LOAD_COMMIT=1fb23de scripts/load-host.sh start
```

The deployment uses a transient user unit called `stoke-workspace-load.service`. Restart with `start` after a VM reboot. `scripts/load-host.sh stop` stops only the workspace test proxy. The active revision is in `~/stoke-workspace-load/current/BUILD` on the VM. Staged releases remain available under `~/stoke-workspace-load/releases`. The script reuses unchanged files via hard links. If startup fails, check the unit journal on the test host before retrying.

```sh
ssh stoke-load.exe.xyz 'journalctl --user -u stoke-workspace-load.service -n 30 --no-pager'
```

The server uses production bundling and demo sign-in, its own VM-local session secret, and no outbound subscription hooks or binary sweeper. Deployment never copies a local database or authentication file. It does not apply HAPI configuration changes or reload seed data.

## Connectivity

For a local smoke check, use a free loopback port and an SSH tunnel. Use the load driver's tunnel when it is already running. Record the network path with throughput and latency results.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18799:127.0.0.1:8799 stoke-load.exe.xyz
```

In a second terminal, check the shell, agent guide, application metrics and FHIR proxy.

```sh
for path in / /llms.txt /ops/stats '/fhir/Task?_summary=count'; do
  curl --max-time 10 -fsS -o /dev/null -w '%{http_code} %{time_total}\n' "http://127.0.0.1:18799$path"
done
```

Use the private tunnel for load runs. The public host's existing port 8000 serves the previous application. Do not follow redirects to external systems or log resource bodies.

## Keeping check-ins responsive during a cold search burst

We ran four [mixed attendance tests](load-driver.md#combined-browsing-and-live-attendance) on December 13 UTC. For each build, restart only the test proxy with `STOKE_LOAD_COMMIT=<revision> scripts/load-host.sh deploy`, leave HAPI running, and run `load-rolls.js mixed` on the same 2-vCPU VM using the [loopback setup](load-driver.md#weeklong-minutes-with-issue-work). We allowed six seconds for startup, launched an 85-second observer and started the driver two seconds later.

Each check-in used to retrieve the previous response, search HAPI for a schedule by canonical URL, then write a FHIR transaction. At peak load, the three waits compounded. A WGM schedule has a unique canonical containing its resource ID and a fixed version. Starting with `18e3984`, Stoke reads that exact Questionnaire through its existing write-invalidated cache. HAPI calls attributed to 300 marks fell from 911 in the [original run](wgm-traffic.md#quarter-change-with-browsing-and-attendance) to 633.

A burst of cold sorted issue lists and substring searches also coincided with delays for unrelated reads and writes. We compared how many of these expensive searches to admit at once. Identical concurrent requests can share a single search. Peak HAPI concurrency includes **all** upstream requests. Timings are milliseconds. Visibility starts with the PUT and ends when a viewer receives the updated roll, including the 600 ms refresh delay. Skipped starts count the browsing journeys the driver missed out of 3,000 scheduled.

| Build | Search slots | HAPI peak | PUT p95 | Visible p95 | Browse HTTP p95 / p99 | List p95 | Issue suggestions p95 | Skipped starts | CPU steal |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `18e3984` | unlimited | 95 | 1257 | 2375 | 387 / 1096 | 1122 | 418 | 79 | 5.3% |
| `8d7e446` | 2 | 11 | 58 | 706 | 38 / 1466 | 2030 | 825 | 26 | 5.4% |
| `6c8968a` | 4 | 20 | 152 | 794 | 71 / 3121 | 3569 | 1342 | 45 | 7.2% |
| `48d7abc` | 2 | 10 | 64 | 705 | 34 / 2371 | 2604 | 1118 | 9 | 5.6% |

Every run verified all 300 marks, all 4,500 deliveries, and the complete roll on every tab. No browsing request failed. On `48d7abc`, 7,475 browsing reads and 4,500 roll refreshes in 60.44 seconds amounted to 198 reads/s alongside five check-ins/s. The generator and application shared the VM. These timings exclude network transit and browser rendering.

We chose one concurrent search per available processor on this shared host. It protected attendance, issue detail and page reads. **The tradeoff is slower cold lists and suggestions** while many distinct searches queue. The 85-second CPU averages hide short periods of higher contention. VM scheduling varied and HAPI remained warm across runs. A different server layout could favor another limit.

The queue covers sorted Task searches and `:contains` searches on Task, Composition and Questionnaire on the ordinary GET cache path. It leaves writes and lookups by ID alone. It does not cover custom operations, POST searches or a proxy with its read cache disabled.

In the last two builds, a search that waits four seconds to start gets a retryable FHIR OperationOutcome (HTTP 503, Retry-After 2 seconds). That is a limit on queue time alone. Stoke drops queued work as soon as **all** coalesced callers disconnect. An upstream request already running may still complete and populate the cache. Background refreshes have no caller and use the same queue deadline. The tests in `src/searchConcurrency.test.ts` cover disconnection, an active second caller, release on failure and expiry.
