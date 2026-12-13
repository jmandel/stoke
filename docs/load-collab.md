# Simultaneous wiki editing in Chromium

Run from the worktree root with a seeded rehearsal stack, Bun, Node, system Chromium at `/usr/bin/chromium` and `playwright-core` on the Node search path. Use `scripts/workspace.sh --rehearsal serve` if the seeded rehearsal proxy is stopped. Leave the proxy running throughout the test. The harness writes only to the local rehearsal app on port 18879 and blocks external browser requests.

```sh
export TMPDIR="$HOME/hobby/.agent-scratch/stoke-load-driver"
mkdir -p "$TMPDIR"
export NODE_PATH="$HOME/hobby/.agent-scratch/load/node_modules"
node scripts/load-collab.cjs suite
```

The `suite` profile runs the existing `check-coedit.cjs --rehearsal` test first. This covers small screens, a disconnected writer's local recovery, concurrent changes during review, clipboard tables and reopening the published page. Then 2, 4 and 8 editors work on new pages. Choose `ramp` for only these three groups with JSONL output or `pair` for one two-editor pass. A nonzero exit indicates failure.

Each group starts with one synthetic FHIR-I agenda. Each editor gets a separate Chromium browser context and distinct seeded rehearsal identity. For larger groups the test adds simulated directory identities to the two demo accounts. It records aggregate timings and version numbers. It closes the browsers and deletes the test draft and page using their current versions, then checks that neither is current. HAPI retains version history and provenance.

## Assertions and measurements

1. **Join and presence.** Every context must show the full count of editors. Each user moves to a separate topic. All other names must appear on visible cursor labels in the viewport without vertical overlap. Check the circular presence avatars up to the header's four-avatar limit.
2. **Concurrent typing.** Each editor inserts a unique token on a separate line, then all insert at the same final position. Each burst waits for identical text in every context. Every token must occur exactly once. The ordering of simultaneous insertions can vary between runs.
3. **Durability.** After all users see Draft saved, the preliminary Composition must contain the converged text and the published Composition must still contain the original agenda. Review and publish through the UI, then verify the resulting FHIR text and open the reader in a fresh anonymous browser context.
4. **Cleanup.** Look for a cleaned event for each group. The test leaves the original imported pages untouched.

All times are milliseconds. `peerMs` measures from the first animation frame containing the writer's token to the first frame showing it on each other editor. These contexts run on one machine. `localFrameSpreadMs` measures how close together the insertions were observed locally. `allPeersMs` includes dispatch and the wait for all frames. `checkpointMs` runs from the second burst through save confirmation and the draft read. `publishMs` includes review, publish and navigation. `verifiedMs` also includes FHIR comparison and a new browser context.

Use repeated runs and compare like-sized groups. Delays include scheduling on this machine. The timing excludes WAN and SSH relay effects. This checks short bursts and durable convergence on one small document. Do a separate sustained test before estimating long-session capacity.

## Investigating a slow or failed run

Keep the development bundle stable and avoid parallel tests against the same HAPI when measuring. The readback and failure records include a `transport` array. Each event reports elapsed milliseconds since fixture setup, an editor number, a phase and a route category. Compare the draft response, publication response and reader navigation. Look for a return to the editor during a development rebuild, a client exception, a version conflict or a missing response. The harness gives publication navigation 15 seconds and shared checkpoint confirmation 30 seconds. It fails on timeouts without an automatic retry.

A development run during other work produced a 13.05 second shared save in the pair stage and a publication navigation timeout in the four-editor stage. Both stages cleaned up. The first instrumented rerun passed at all three group sizes. The original failure predated the navigation instrumentation, so the cause remains unresolved.

## Local rehearsal sample

The integrated suite on 2026-12-13 UTC passed the existing recovery test and all three groups below. Each group saved one draft, published version 2, matched the reader and removed the fixture. These are observations from one run.

| Editors | Join ms | All peers on separate lines ms | All peers at one point ms | Checkpoint ms | Publish ms |
| --- | --- | --- | --- | --- | --- |
| 2 | 1245 | 130 | 127 | 1924 | 395 |
| 4 | 1438 | 131 | 128 | 1923 | 391 |
| 8 | 2205 | 152 | 146 | 2453 | 393 |
