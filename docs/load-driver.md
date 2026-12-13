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
