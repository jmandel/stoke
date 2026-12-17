# Stoke workflow review · December 14, 2026

Two independent reviewers exercised multi-step journeys in Chromium against disposable native PostgreSQL workspaces. We used mixed-access and public fixtures with synthetic accounts, separate browser contexts for collaborators, and both light and dark themes. The phone checks used emulated viewports. No tests wrote to the public demo.

## Findings and changes

| Journey | Reproduced failure | Verified behavior |
| --- | --- | --- |
| Admin → space → members | Group assignment and visibility changes were hard to discover on phones. | Editable spaces surface first. The access panel explains locked imports and distinguishes managers, readers and group membership. Grant, revoke, switch account, and change visibility in both directions. |
| Restricted space → Create | Public-only actions accepted input and failed with HTTP 422. Presence also broadcast a private space key. | Restricted pages remain readable without public presence. Private page authoring is gated, including direct links. Forms and issues only offer supported public spaces. |
| Anonymous reader → comment | Choosing an account reloaded the app and erased typed text. | Scoped readers choose an account before composing. A lost issue comment reply can be retried without duplicating the comment. |
| Issue → propose disposition | A live notice during a failed refresh erased the unsaved proposal. | A transient failure keeps the same account’s current detail visible with a warning and Retry. Denial clears that detail. |
| Editor → autosave | A dropped successful PUT reply left a permanent save error. | A live read confirming the saved draft clears its save error. Blank pages and standard meeting minutes can start drafts. |
| Form → response | Retrying a lost submit after editing answers appeared to save the edits but returned the original response. | Changed answers stay visible with a link to the recovered response. The respondent can explicitly amend where permitted. An optional-only blank draft saves. |
| Issue list → next result → Back | Crossing rows 25–26 lost the original list location. | Back to results restores the page where the preview began. |
| Search → Show more → result → Back | The result list collapsed to the first ten and re-ranked the opened item. | The history entry retains expansion counts, ordering context and scroll for the same account. Results are fetched again under current permissions. This can cost more requests and newer source data can change the list. |
| Analytics → data view → chart | Two pages used the same title with unrelated navigation. The chart picker was hard to find. | One view header connects rows and definitions. Charts opens a searchable gallery. Selecting another chart on the same path updates SQL and the chart. Back and shared links restore the selection. |

## Repeat the checks

Run each command from the repository root. The engine scripts own their temporary databases.

```sh
bash scripts/engine-check.sh --workspace --admin
bash scripts/engine-check.sh --workspace --mixed --admin
bash scripts/engine-check.sh --workspace --browser --wiki
bash scripts/engine-check.sh --workspace --journeys
```

Each passed. The admin review also checked 40 states at 320, 390, 980 and 1366 CSS pixels, including duplicate names, empty groups, locked imports and manager safeguards. The scope was key workflows on emulated screens.

For analytics, point `STOKE_ORIGIN` at a disposable Stoke instance with the December 14, 2026 local analytics export. Run `node scripts/check-analytics-journeys.cjs`. The reference counts depend on this snapshot. At 320, 390 and 1366 pixels we verified chart switching, selection, deep links, SQL and Back. Independent touch checks covered taps and opening an issue from the oldest five. September 2024 had 4,134 ballot link additions, 26 removals and 1,179 distinct issues touched. For Public Health, 256 of 343 pending FHIR issues were at least 1,095 days old. See [Analytics](analytics.md) for scope and counting rules.

## Analytics navigation review

The original **Data → Reports** menu appeared inside a chart. It mixed unrelated queries with the tables used for that chart. **Charts**, **Queries** and **Tables** now open separate searchable lists at the same level. Within a chart, **Rows** shows the result of its SQL. The links under **Inputs** lead to the source tables. We followed three paths through the December 14 snapshot in Chromium at 320 and 390 pixels in dark mode and 1366 pixels in light mode.

| Starting point | What to check |
| --- | --- |
| **Charts** → Ballot feedback by month | Select September 2024. The counts matched the September row of the monthly query. The chart’s SQL returns 511 daily rows across all months. The issue count on each daily row covers the entire month, so summing that column would double count issues. |
| **Queries** → Ballot links over time | Find the same month among 61 monthly results. The built-in SQL groups by month and counts distinct issues. The chart and this query read the same table at different levels of detail. |
| **Tables** → Imported ballot links | Confirm 44,719 rows and six columns. Explore rows previews the first 1,000 records. Switch to the definition to check the Provenance mapping. Each row records an addition or removal. Counting rows cannot establish a vote or the current set of links. |

For a saved query check, use a disposable workspace. Save the following SQL, reopen it from **Queries** on a different analytics page, confirm that the SQL survived a reload, then run it again. We got 44,478 additions and 241 removals on all three screens.

```sql
SELECT action, count(*) AS changes
FROM ballot_links
GROUP BY action
ORDER BY changes DESC
```

**Time to first resolution** appears in both Charts and Queries. We followed the original chart link (`?report=time_to_resolution`), switched to the query (`&query=1`), opened the precomputed table (`&snapshot=1`) and returned to the query. In both phone and desktop layouts the chart's input, the built-in query and the precomputed result each had 13 annual rows. The chart plots years from 2020 onward. Back from the query restored the chart.

**Unsaved SQL** originally disappeared when we ran a new query, opened an input table and went Back. After the fix, Back restored the SQL without running it. We verified this at 320 and 1366 pixels by counting rows in `ballot_links`, opening the table from Inputs, returning, and running the restored query to get 44,719 again. Recovery uses the current tab’s memory. Reloading or closing the tab clears that draft. Saving a query publishes its title and SQL.

## Deployment verification

On December 14 both demo sites served the same runtime archive, identified by the first 16 hex digits of its SHA-256 hash, `d90c439f14d2f5c1`. Run `scripts/engine-release.sh | sha256sum` on the source tree used for release. Check the `x-stoke-build`, `x-stoke-engine` and `x-stoke-scoped` response headers on `GET /fhir/Practitioner/$directory`. These describe the application build and engine mode. Database snapshots, analytics exports and membership contact settings are deployment data.

The public upgrade ran on a restored copy. The source database write counters were checked again with the service stopped before switching. The candidate had 2,201,184 logical resources, 2,230,372 revisions, 161,196 Task listings and 31,397 indexed page outlines. Chromium verified the public demo's analytics navigation at 320, 390 and 1366 pixels. A separate check verified that the anonymous directory request was refused and the public demo administrator received names and affiliations without email or phone fields. The tailnet demo administrator received the contact fields.

### Analytics navigation release e0721e16295f097e

The December 14 follow-up replaced eight analytics client files and the analytics guide in the previous runtime archive. Both sites reported the same new build ID, native PostgreSQL engine and scoped access. The write experiments stayed local.

The same read-only Chromium journey passed on stoke.exe.xyz and Woodear at 320, 390 and 1366 pixels. It followed the ballot link definition to its rows, switched charts, checked the September 2024 counts and the Public Health drill-down, restored a selection after reload and Back, opened the resolution query and chart, then recovered unsaved SQL after inspecting an input table. The live check used a temporary copy of the loopback script restricted to those two origins with a longer wait for downloads. These are functional checks. They do not establish a latency target.
