# Shared draft recovery

A dropped network connection leaves the editor open. Keep typing in the existing tab. When the network returns, Stoke reconnects the live stream and rejoins the shared Yjs document. Wait for **Draft saved** before relying on the server copy. Review and publication require a connection.

If you close the tab while disconnected, reopen the same page for editing with the same identity in that browser. **Review local changes** compares the recovered text against the current shared draft. Use **Merge into draft** to share the result. If a peer edits during review, refresh the comparison first. Discarding a copy leaves the shared draft untouched. If several tabs closed with unsaved changes, use the timestamped **Local copy** selector to compare each one. Review and merge each copy separately. **Copy text** copies the selected backup’s original Markdown, including changes you have not merged.

## What survives

- A checkpoint writes a draft FHIR Composition. Sharing a keystroke with peers does not by itself create a saved version.
- The editor checks for changes every 250 ms, throttles recovery writes to twice a second and takes an extra copy when the document becomes hidden. A sudden crash can lose the latest keystrokes. Recovery depends on local storage. A warning appears if the browser cannot save the copy. Clearing browser data or changing devices can lose it.
- Each editing session gets a separate local copy for that identity and draft. New edits stay recoverable while you are reviewing older changes. A merge first saves the combined text locally, so a full storage quota leaves the source intact. Reopening also detects unsaved text from the previous single-copy format.
- Browsers with Web Locks keep active tabs out of the recovery picker and prevent two windows consuming the same copy. On browsers without Web Locks another open editor’s backup can be visible. Close the other editor before recovery there. The picker discovers copies when you open the editor.
- A restored back-forward cache entry keeps its existing document. A full reload opens from the server and uses the review flow when there is a pending copy. The app still requires a connection to open a page from scratch.

## Transport

A browser network change prompts a new subscription handshake. Rejoining sends the current Yjs state and version vector. A failed join retries independently while the stream is live, backing off from one to fifteen seconds. Doc requests time out after twelve seconds. The client tracks which connection sent each batch so a late acknowledgement cannot remove edits queued after a reconnect. Draft save failures have a separate five-second delay before automatic retry.

## Verify recovery across tabs

Run `node scripts/check-editor-tabs.cjs` with playwright-core and Chromium installed. It serves the workspace bundle and a test minutes page entirely through browser request interception. It requires no server. The test opens multiple tabs under one account, edits independently, closes the writers, then checks a phone-width recovery dialog, fresh typing, a full quota, stale comparisons and a merge of both copies.

## Verify on an isolated rehearsal

Use the existing seeded rehearsal database with the demo identities and FHIR-I space. Start a dedicated proxy in one terminal. Production mode here controls bundling only and avoids dev reloads during network tests.

```sh
scripts/workspace.sh --rehearsal up
NODE_ENV=production scripts/workspace.sh --rehearsal serve
```

Confirm the proxy points at loopback port 8197 and listens on 18879. In another terminal with playwright-core and Chromium installed, run the following from the same checkout.

```sh
bun test src/live/client.test.ts src/wiki/merge.test.ts src/wiki/recovery.test.ts
node scripts/check-coedit.cjs --rehearsal --reconnect
node scripts/check-coedit.cjs --rehearsal
```

Both scenarios create a unique page and delete the page and draft in cleanup. The first holds an acknowledgement of a real edit, takes one browser context offline, edits in both contexts, drops the first reconnect join, types again, then releases the old acknowledgement. It verifies convergence, the persisted draft and cleanup of the recovery copy. The second closes the disconnected editor, saves a later peer change, reviews the merge while another edit arrives, publishes the merged page and opens it again.

The tests use different browser contexts on one host. Mobile-sized Chromium checks cover layout, not operating-system eviction on a real phone or WAN latency.
