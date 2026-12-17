# Measuring Stoke reads

The historical targets `stoke-load`, `stoke-load2` and generator `stoke-loadgen` were deleted. Only the local rehearsal is available until isolated targets are provisioned. Keep load traffic off the live sites. The runner accepts a fixed profile and has no destination option. The FHIR namespace in search parameters identifies a coding system. All HTTP requests go to the loopback relay. Redirects fail and results contain aggregate measurements only.

## Rehearse locally

```sh
bun test scripts/load-driver.test.ts
bun scripts/load-driver.ts rehearsal
```

Rehearsal uses the seeded app on loopback port 18879. It probes the dataset and tries each read journey once. Only the generator VM accepts remote profiles.

## Connect the VMs

First verify the test app on port 8799 has its own HAPI and seed. Run the commands from a development shell with authorized SSH access to both test machines. Skip creating the tunnels if these same forwards are already active. Keep both ends bound to loopback.

```sh
set -eu
work="$HOME/hobby/.agent-scratch/stoke-build"
mkdir -p "$work"
ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 \
  -M -S "$work/stoke-load.ctl" -fNT -L 127.0.0.1:18799:127.0.0.1:8799 stoke-load.exe.xyz
ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 \
  -M -S "$work/stoke-loadgen.ctl" -fNT -R 127.0.0.1:18799:127.0.0.1:18799 stoke-loadgen.exe.xyz
ssh stoke-loadgen.exe.xyz 'umask 077; mkdir -p ~/hobby/.agent-scratch/stoke-load-driver'
scp scripts/load-driver.ts stoke-loadgen.exe.xyz:hobby/.agent-scratch/stoke-load-driver/
```

## Measure

Run a target observer concurrently using `scripts/load-observe.py`. Allow extra time for the dataset probe, final requests and user pauses. Record both build revisions and the VM configuration with each result. Use fresh output names for each run.

```sh
ssh stoke-loadgen.exe.xyz 'cd ~/hobby/.agent-scratch/stoke-load-driver && TMPDIR=$PWD bun load-driver.ts ramp' \
  > "$work/driver-$(date -u +%Y%m%dT%H%M%S).jsonl"
```

| Profile | Work |
| --- | --- |
| probe | Discover FHIR triage keys and recently edited pages in the seeded FHIR-I, FMG and FHIR spaces |
| smoke | Probe plus one pass through all six journeys |
| ramp | Smoke plus 1, 4 and 8 users for 20, 40 and 45 seconds |
| scale | Smoke plus 8, 16 and 32 users for 45, 60 and 60 seconds |

An anonymous user's 12-visit cycle includes three issue details, three wiki pages, two triage searches, two global suggestion sets, one page tree and one workspace bootstrap. These requests follow the current React app's GETs in Chromium. Issue and page reads fetch the first comments and attachments in parallel after the primary resource. Dataset discovery limits the working set to 50 issue keys and 50 pages per space. Each user pauses 1–2 seconds between completed visits. This deliberately busy mix is a reproducible test assumption. It excludes page rendering, live subscriptions, writes and co-editing.

Each request has a 12-second timeout. The runner checks HTTP 200, JSON shape, resource types, links and selected search results. Three failed visits in the last 20 stop new traffic. Any failed stage prevents escalation and returns nonzero.

The JSONL stream reports samples every five seconds and an end record per stage. Client latencies in milliseconds include the SSH relay through the developer machine, body download, parsing and validation. The proxy's `Server-Timing` app duration is reported separately as `appMs` when present. Check its sample count. Request bytes measure decoded body size. Journey records measure wall time and request records carry the byte totals. Percentiles use nearest rank on successful samples. Compare failure counts alongside timings. Generator CPU and steal are measured on the client VM. Use observer data for server CPU and HAPI calls. The probe warms the outlines and triage cache. The closed loop backs off automatically when the server gets slower, so these rates do not establish an arrival-rate limit.

Close only the tunnels this run created once measurement has ended.

```sh
ssh -S "$work/stoke-loadgen.ctl" -O exit stoke-loadgen.exe.xyz
ssh -S "$work/stoke-load.ctl" -O exit stoke-load.exe.xyz
```

## Observe and check

With the relay open, run the following from the development machine. The observer reads Linux CPU and memory counters plus the test proxy's route aggregates every second. The CLI rejects a window that crosses a restart. Pass Unix seconds with `--start` and `--end` to isolate a stage. The host sampler includes all concurrent traffic and background work. Driver percentiles only cover driver traffic.

```sh
work="$HOME/hobby/.agent-scratch/stoke-build"
ssh stoke-load.exe.xyz 'python3 - --seconds 200' < scripts/load-observe.py > "$work/host-scale.jsonl" &
observer=$!
sleep 2
ssh stoke-loadgen.exe.xyz 'cd ~/hobby/.agent-scratch/stoke-load-driver && TMPDIR=$PWD bun load-driver.ts scale' > "$work/driver-scale.jsonl"
wait "$observer"
python3 scripts/load-observe.py --report "$work/host-scale.jsonl"
ssh stoke-load.exe.xyz 'python3 -' < scripts/load-check-totals.py
```

Run this optional browser probe from another shell during a stage. It uses the Playwright installation on the generator. The final argument sets the number of pairs of fresh desktop and mobile contexts. The probe only allows same-origin GETs and excludes the live stream. It times two frames after the requested content appears. The input samples dispatch input events in the page and include two animation frames. Time to the first tree includes startup and asset transfer. Request interception disables the browser cache. Chromium touch emulation does not cover the Android system UI.

```sh
scp scripts/load-browser.cjs stoke-loadgen.exe.xyz:hobby/.agent-scratch/stoke-load-driver/
ssh stoke-loadgen.exe.xyz 'cd ~/hobby/.agent-scratch/stoke-load-driver && NODE_PATH=$HOME/lg/node_modules TMPDIR=$PWD bun load-browser.cjs 2'
```

## First workspace runs · 2026-12-13 UTC

The existing load VM has two CPUs and a smaller wiki corpus than the local demo. It supplied 2,354 triaged FHIR issues and three target spaces. Each stage below completed with zero failed requests and zero failed journeys. Counts exclude probes, smoke checks and separate browser visits. Timings are milliseconds.

| Build | Readers | Requests | Req/s | HTTP p95 | Server p95 | Journeys | Journey p95 | Journey p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1fb23de | 1 | 33 | 1.53 | 176 | — | 13 | 201 | 201 |
| 1fb23de | 4 | 248 | 5.96 | 178 | — | 100 | 182 | 231 |
| 1fb23de | 8 | 551 | 11.88 | 155 | — | 221 | 179 | 216 |
| 353ee56 | 8 | 551 | 11.85 | 165 | 6.4 | 221 | 201 | 262 |
| 353ee56 | 16 | 1,489 | 24.09 | 112 | 3.0 | 597 | 163 | 306 |
| 353ee56 | 32 | 2,975 | 48.22 | 116 | 2.0 | 1,191 | 182 | 390 |

The second run warmed the directory and three outlines after startup. Its probe reached the VM after the scans finished. First probe outline times fell from a maximum of 1,512 ms to 80 ms. A visitor arriving during a scan still waits for it. The scans run against HAPI, with no persisted snapshot. Set `STOKE_WARM_GROUPS=off` to disable startup warming or pass comma-separated Group ids. Both builds ran sequentially against the same HAPI. Cache reuse increases during each run. These measurements cannot isolate the effect of a code change.

The second observation window covered 173 seconds including probe and browser activity. The VM averaged 3.0% CPU work and 0.1% steal, with 1,154 MiB minimum available memory and 100 MiB peak proxy RSS. The proxy counted 442 HAPI calls and 5,083 read requests. All 174 observer samples succeeded. Across four fresh Chromium contexts at 32 readers the FHIR-I tree took 1,420–1,467 ms, opening its home took 168–183 ms and input to two frames took 31–33 ms. Every context recorded one long task of 90–98 ms. At idle, the ordering and versions of 75 rows and the total of 53,269 FHIR issues agreed with direct HAPI reads over two offsets and a different sort. Two totals were reused with no retries.

Next measure a larger mix of searches and records, first-time startup costs, edits and simultaneous subscribers. Use a separate disposable dataset for write tests because the older test service shares this HAPI.

## Broader reads · 2026-12-13 UTC

Use `bun scripts/load-driver.ts broad-rehearsal` locally to probe the rehearsal dataset and check each journey. With the tunnel open, use `broad` on the generator for 8 readers over 30 seconds followed by 32 over 60 seconds. Allow at least 125 seconds for the observer. This profile selects up to 200 issues from each FHIR state, every imported page in the three target spaces and 50 suggestion terms. It varies the list state, sort direction and first eight offsets. Checks include exact totals against the discovery sample, page lengths, nonrepeating IDs within each page, modification order and state membership. Use a stable seed while this profile runs.

Against build `353ee56` the probe found 1,735 issue keys and 1,627 pages. At 8 readers 367 requests covered 147 visits with a journey p95 of 236 ms. At 32 readers 2,971 requests covered 1,189 visits, including 297 distinct issues, 297 distinct pages and all 50 terms. No request or journey failed. At 32 readers journey p95 was 191 ms, HTTP p95 125 ms and proxy p95 29.2 ms. Among proxy routes, lists took 163.8 ms at p95, issue suggestions 41.7 ms, page suggestions 29.5 ms and issue detail 8.7 ms.

Across the 125-second observation window, CPU work averaged 11.8% and steal 0.3%. The proxy made 2,347 HAPI calls while answering 3,367 reads including discovery. Of 226 filtered list requests with full fields, 92 hit the read cache and the remaining 134 made one HAPI call apiece. The server reused an accurate total 134 times without retry. Only the current set of filters and sorts was exercised. Historical queries, subscriptions and writes need separate coverage.

## Quarter-change read profile

On the generator use `bun load-driver.ts quarter` with the same relay and observer as `broad`. This runs 64 then 96 closed-loop readers. See [historical WGM activity, traffic assumptions and results](wgm-traffic.md) for what this measures and the remaining mixed-workload tests.

## Combined browsing and live attendance

This test writes only on the disposable load VM. It retains clearly labeled synthetic accounts, schedules and responses there. It reuses 15 test accounts across independent rolls. Subscriptions are deleted on exit and expire after a disconnect. Check the destination of every forward before starting.

Keep the relay on 18799 above. Add two more loopback relays for streams. A single shared SSH connection dropped in the first full test. Use separate SSH connections so one busy relay need not carry both short requests and hundreds of open streams.

```sh
for port in 18800 18801; do
  ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -M -S "$work/load-$port.ctl" \
    -fNT -L 127.0.0.1:$port:127.0.0.1:8799 stoke-load.exe.xyz
  ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -M -S "$work/gen-$port.ctl" \
    -fNT -R 127.0.0.1:$port:127.0.0.1:$port stoke-loadgen.exe.xyz
done
bun build scripts/load-rolls.ts --target=bun --outfile="$work/load-rolls.js"
scp scripts/load-driver.ts "$work/load-rolls.js" stoke-loadgen.exe.xyz:hobby/.agent-scratch/stoke-load-driver/
for mode in smoke mixed; do
  ssh stoke-loadgen.exe.xyz "cd ~/hobby/.agent-scratch/stoke-load-driver && TMPDIR=\$PWD BUN_CONFIG_MAX_HTTP_REQUESTS=640 bun load-rolls.js $mode" \
    > "$work/$mode-$(date -u +%Y%m%dT%H%M%S).jsonl"
done
for port in 18800 18801; do
  ssh -S "$work/gen-$port.ctl" -O exit stoke-loadgen.exe.xyz
  ssh -S "$work/load-$port.ctl" -O exit stoke-load.exe.xyz
done
```

Close the main relay as above. Smoke checks three viewers in one room. Mixed opens 300 anonymous streams across 20 schedules in FHIR-I, waits for handshakes and then runs 50 navigation attempts per second for one minute. The read driver caps concurrency at 64 journeys, reports missed starts and stops on repeated errors. Signed-in participants mark themselves present every 200 ms across successive rooms. Viewers batch notifications for 600 ms before reading the roll. Delivery and visibility timings start when the generator sends a write. Visibility ends on receiving the first roll containing that mark. This excludes browser rendering. Check the pacing record alongside the error totals, 300 verified marks and 4,500 viewer deliveries.

## Weeklong minutes with issue work

### Local rehearsal

Use a disposable, seeded `stoke-rehearsal` with FHIR-I, FMG, FHIR and at least 351 triaged FHIR issues. Keep other writers off that copy for the run. These commands **write synthetic data**. Run them separately.

```sh
scripts/load-wgm-local.sh pair
scripts/load-wgm-local.sh community
scripts/load-wgm-local.sh sustained
scripts/load-wgm-local.sh quarter
```

The wrapper checks the Docker binding of rehearsal HAPI on loopback port 8197, starts a fresh production build of the local proxy on 18880 and closes that proxy on exit. It leaves HAPI running. There is no URL argument. A lock excludes concurrent drivers, and the short runs have a six-minute limit including setup and cleanup. The quarter run has a 105-minute limit. It leaves clearly marked test accounts, issues, pages, drafts and workflow history on the disposable database. Allow a normal exit so the driver can close subscriptions and undo any temporary group membership. A forced stop may leave those changes in place.

`pair` runs 45 tabs in two rooms over 36 seconds, including 45 issue views and one decision. `community` runs the 20-room profile below with browsing. `sustained` extends the same mix to three minutes on the local rehearsal. The driver reopens the just-cached issue through the same search for **each reader in the voting room** after the vote. It rejects stale versions or states. Those reads are reported as `afterVote`, separately from initial views. This checks cache invalidation on reread. The driver does not measure automatic refresh of open issue tabs.

The local `quarter` profile runs for 90 minutes after fixture creation. It uses 450 distinct synthetic participants across 20 rooms. Each room follows 150 issues and decides 15 of them. The driver checks 300 workflow decisions and 3,000 agenda items across the rooms. Minute-by-minute progress includes process memory, edit deliveries and checkpoint counts. The clock starts once the issue fixtures and shared documents are ready. Each group edits its own document. All issue writes target synthetic FHIR Infrastructure issues.

While the stage is running, use `node scripts/load-browser.cjs 3 --rehearsal` with playwright-core and Chromium installed. Each pair opens fresh 1366 and 390 pixel contexts with 60 ms emulated network latency. The probe opens the FHIR-I tree, navigates into a page and back, types a filter, checks the empty state and restores the tree. It excludes live streams and external requests. `dispatch` measures synchronous input processing and `keys` includes two animation frames. Neither measures when the filtered results arrive.

The driver counts each edit once per recipient. It reports duplicate deliveries and retries separately. After a transport failure it can resend the identical Yjs edit, presence update or announcement of an already saved checkpoint up to twice. The leader serializes saves and uses a fresh connection for each draft write and workflow submission. For a failed page or issue GET, it retries a network error or a 503 response once. It waits the indicated number of seconds up to ten seconds, defaults to two seconds and logs a `read-retry` record. It never repeats a vote or a draft write on an uncertain response.

The quarter driver records any editing, presence or checkpoint job starting over two seconds late in `missedMs`. It still executes every job and runs the final integrity checks. Even a single late start causes a failing exit after verification. A delay over 30 seconds stops the quarter early. Shorter profiles stop at the first missed deadline.

Require a zero exit, zero split replicas and incomplete rooms, a matching number of expected and observed typing deliveries (`peer.n`), the expected number of verified drafts, and an empty cleanup error map. The JSON records show milliseconds. The timings cover protocol exchanges and Yjs application on this host.

#### Local rehearsal results · December 13, 2026

The three-minute production build run completed on the shared development host. Fifty editors and 400 followers used 70 test identities across 20 rooms. Every copy converged, all 20 saved drafts matched and all 20 published pages stayed unchanged. The driver closed all 450 subscriptions. Ten decisions were verified, including the new version and resolved state on each voting-room reread.

| Operation | Count | Median ms | p95 ms | Maximum ms |
| --- | ---: | ---: | ---: | ---: |
| Apply peer edit | 194,400 of 194,400 | 3 | 7 | 70 |
| Draft checkpoint and announcement | 340 | 62 | 301 | 596 |
| Filtered issue list | 20 | 18 | 431 | 691 |
| Issue with comments and attachments | 2,250 | 1 | 29 | 2,891 |
| Post-vote issue reread | 230 | 9 | 16 | 16 |
| Four simultaneous palette searches | 225 | 14 | 236 | 3,588 |
| Wiki page with comments and attachments | 450 | 9 | 34 | 2,851 |
| Load and filter an outline | 225 | 8 | 18 | 6,039 |

Twelve fresh Chromium sessions on the same host visited the already built FHIR-I directory during this run. With 60 ms of emulated network latency, median time to a visible tree was 1,048 ms. Median synchronous input processing took 0.5 ms across 84 keystrokes. The directory waits 150 ms after typing before updating results unless the user presses Enter.

A preceding development run stopped after 136 seconds with two transport or response errors. Its slowest completed checkpoint took 10.6 seconds. All expected edit deliveries up to interruption arrived, but final persistence was unverified. The builds and host conditions differed. The repeat establishes one successful run, with no evidence that the timeout is fixed. Measure cold outline reads and storage contention over a full session before estimating capacity.

### Full quarter against the isolated VM

Run [the load deployment](load-host.md) with the server revision to test. Use the same seeded space and tracker data as the local rehearsal. Verify that the test copy has Demo User in its [administrator Group](../scripts/demo-admin.ts). A space membership alone cannot record FHIR resolutions. Check free disk before starting. The quarter writes 10,800 draft checkpoints plus fixture versions and 300 issues with their histories. Allow more than 90 minutes for setup and verification.

The driver runs on the development machine to keep 450 Yjs replicas out of the server's memory. The [relay](../scripts/load-wgm-remote.py) verifies the VM name and deployed revision. It binds local port 18880 and connects to port 8799 on the isolated VM. It compresses batches of TCP traffic every eight milliseconds in each direction through one SSH session. Latencies include those waits, network transit and client processing. The server CPU figures include the remote end of the relay. Independent SSH forwarding channels for hundreds of streams caused disconnects and missed deadlines in this workload.

The VM needs Python 3, `socat` and a user systemd instance. A temporary relay on the VM keeps the HTTP connections open across brief SSH resets. Both ends acknowledge batches in order. On reconnect, the sender repeats unacknowledged batches and the receiver discards duplicates. The driver logs each `reconnect` attempt. Application timeouts keep running. The VM relay exits after 15 seconds without contact. Exercise the transport locally with `python3 -B scripts/load-wgm-remote.test.py`.

Run the pair first to check permissions. Use an uninterrupted terminal for the full run. An observer on the VM records aggregate statistics every second. The driver writes the UTC start time of the timed stage in its `started` record.

```sh
set -eu
umask 077
export STOKE_LOAD_COMMIT=$(git rev-parse HEAD)
work="$HOME/hobby/.agent-scratch/stoke-build"
mkdir -p "$work"
run=$(mktemp -d "$work/wgm.XXXXXXXX")
ssh stoke-load.exe.xyz 'df -h /'
python3 -B scripts/load-wgm-remote.py pair
ssh stoke-load.exe.xyz 'python3 - --seconds 5700' < scripts/load-observe.py > "$run/host.jsonl" &
observer=$!
python3 -B scripts/load-wgm-remote.py quarter > "$run/driver.jsonl"
wait "$observer"
start=$(date -u -d "$(jq -r 'select(.phase=="started") | .at' "$run/driver.jsonl")" +%s)
python3 scripts/load-observe.py --report "$run/host.jsonl" --start "$start" --end "$((start+5400))"
```

An exact sample boundary can have a few deliveries in flight. Check the final `typing` record for 270,000 edits and 5,832,000 peer deliveries. The 10,780 timed checkpoints are followed by one final save and verification for each room. Expect 67,500 issue views and 6,750 post-vote rereads. A transport retry counts even if it succeeds. Check the `replicas`, `verified`, `issues` and `cleanup` records before accepting a run.

#### 90-minute quarter · December 14, 2026 UTC

**All data checks passed. The timing check failed.** On the two-vCPU load VM, 450 participants across 20 rooms completed the 90-minute schedule in 5,400.04 seconds. In minute 10, 108 jobs started more than two seconds late, with a maximum delay of 2.95 seconds. Every job ran. The driver exited nonzero after checking persistence and cleaning up.

The run used server `4153b82`, driver `bac2aa1` and the prototype of the reconnecting relay in `7d96b9c`. It included 50 editors and 400 followers, with 45 also browsing wiki pages. The load VM retained its earlier data and synthetic histories. Browsing focused on FHIR-I, FMG and FHIR. These are protocol measurements with the SSH relay. They exclude browser rendering.

| Operation | Count | Median ms | p95 ms | Maximum ms |
| --- | ---: | ---: | ---: | ---: |
| Apply peer edit | 5,832,000 | 53 | 348 | 3,049 |
| Draft save and announcement | 10,780 | 267 | 2,169 | 4,792 |
| Filtered issue list | 300 | 122 | 1,438 | 3,940 |
| Issue with comments and attachments | 67,500 | 107 | 781 | 4,719 |
| Resolution submission | 300 | 205 | 1,116 | 3,405 |
| Post-vote reread | 6,750 | 69 | 299 | 1,539 |
| Wiki page with comments and attachments | 13,500 | 108 | 700 | 3,781 |
| Outline and local filtering | 6,750 | 56 | 346 | 2,744 |
| Four parallel palette searches | 6,750 | 72 | 754 | 4,234 |

All 270,000 edits arrived at every intended peer exactly once. All 20 rooms converged, all final drafts matched and all published copies stayed unchanged. Every post-vote reread returned the saved version and resolved state. The driver retried 15 presence messages and three edits after transport resets. All 450 subscriptions closed. The relay recovered twice. The late starts overlapped one recovery and a minute when Linux reported 48% CPU steal. The test cannot isolate how much each contributed.

The 5,396 host probes all succeeded. They measured about 1.28 million requests and 74,633 HAPI calls. Guest CPU work averaged 40.5%, steal 12.6% and I/O wait 0.3%. HAPI calls accounted for about 190 ms of the average 274 ms in the proxy for a draft PUT. Draft saves and issue filters had the slowest p95 times in the client. A follow-up should compare these under steadier CPU allocation.

Counting PostgreSQL versions from the timed start through final verification yielded 540 saves per draft, including one final save. The 10,800 Compositions, 600 Task versions, 600 QuestionnaireResponses and 11,400 Provenances used about 91 MB in the version body columns. Cluster-wide write-ahead logging during the run was about 655 MB. This measures write traffic and cannot be used directly to size retained storage.

### Load VM

For a reproducible server-side run use the isolated target directly. This shares its CPU with the generator and excludes network travel. Running from the generator VM via the three SSH relays above is also supported, but heavy traffic has disconnected the forwards. Do not extrapolate loopback latency to the user experience.

```sh
work="$HOME/hobby/.agent-scratch/stoke-build"
mkdir -p "$work"
for script in load-wgm load-rolls; do
  bun build "scripts/$script.ts" --target=bun --outfile="$work/$script.js"
done
ssh stoke-load.exe.xyz 'umask 077; mkdir -p ~/hobby/.agent-scratch/stoke-load-driver'
scp "$work/load-wgm.js" "$work/load-rolls.js" scripts/load-driver.ts stoke-load.exe.xyz:hobby/.agent-scratch/stoke-load-driver/
for mode in smoke session; do
  ssh stoke-load.exe.xyz "cd ~/hobby/.agent-scratch/stoke-load-driver && TMPDIR=\$PWD BUN_CONFIG_MAX_HTTP_REQUESTS=640 bun load-wgm.js $mode" \
    > "$work/wgm-$mode-$(date -u +%Y%m%dT%H%M%S).jsonl"
done
```

Allow 105 seconds of observation per session run. Substitute `load-rolls.js mixed` for the separate attendance test. Wait for each run to finish. Synthetic fixtures remain on the disposable VM. The workflow setup adds the demo recorder to the test copy of FHIR-I if absent and restores membership afterwards with a version check. The 72-second run covers 40 agenda slots. Each room opens two issues. Every participant fetches the same issue, comments and attachments over a 1.2-second interval while remaining connected to the draft. The rooms are staggered. Of the 40 slots, 36 use existing triaged FHIR items. The other four use test fixtures created before timing. Only those fixtures receive proposals and resolution votes. Draft checks require all copies to agree, the final saved draft to match, and the published version to remain unchanged.

The session driver uses one live subscription per tab and Yjs state in Bun. It includes join traffic, typing, awareness, checkpoint writes and announcements. It does not render a DOM, fetch every surrounding page widget or run browser recovery after a disconnect. Shared test accounts represent separate sessions. The service checks normal workflow roles. One leader per document saves every ten seconds and once after convergence.

Run `community` instead of `session` to add wiki browsing. Start each profile with a fresh proxy using the [load deployment procedure](load-host.md) if comparing cache misses. Leave HAPI running. Allow at least 105 seconds for observation. This profile keeps all 450 sessions active. Every tenth tab also drives a wiki journey at 18-second intervals. The 45 browsers split 180 attempts between loading and locally filtering outlines for FHIR-I, FMG and FHIR, and using the signed-in palette. The palette issues four simultaneous searches for issue summaries, page titles, forms and the person's own pages. If a result is available the browser fetches a page, comments and attachments. The driver does not perform full-text fallback or render macros. Timings exclude search debounce and typing.
