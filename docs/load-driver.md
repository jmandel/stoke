# Measuring Stoke reads

Use the isolated copy on `stoke-load.exe.xyz` port 8799 and the dedicated `stoke-loadgen.exe.xyz` VM. The runner accepts a fixed profile and has no destination option. The FHIR namespace in search parameters identifies a coding system. All HTTP requests go to the loopback relay. Redirects fail and results contain aggregate measurements only.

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
