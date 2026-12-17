# Review Connectathon tracks after a Confluence export

Both `bun run ingest run NAME refresh` and `bun run ingest forms NAME` write `reconciliation/runs/NAME/track-review.json`. The decisions live in [session-pages.json](../scripts/confiforms/session-pages.json). The [installer](../scripts/confiforms/install.ts) applies them when loading a site package. The report is a review aid and does not feed the running app.

To review a completed Confluence snapshot separately, run these commands from the Stoke workspace.

```sh
bun scripts/confiforms/review-tracks.ts ../fhir-community-search/exports/confluence/data.db
bun test scripts/confiforms/review-tracks.test.ts
```

The command reads SQLite in read-only mode, prints a JSON report to stdout and summarizes counts on stderr. Differences are review items and do not cause a failing exit code. Keep saved reports with the private export because new page titles may appear. The report never changes the source, reviewed decisions or a running site.

## Read the report

Each row under `events` shows the source capture ID, event page ID, current descendant count and reviewed counts. Track counts use the same page IDs as the installer. Multiple labels for a page count once. The initial six trees contained 181 descendants, with 167 active tracks, one cancelled track and 13 supporting pages.

| Field | What to check |
| --- | --- |
| `changes.added` | Unreviewed pages at any depth, including supporting pages under a track. |
| `changes.missing` | A reviewed ID is absent or marked deleted. Check export completeness before changing a decision. |
| `changes.moved` | A page changed event trees or a track is no longer a direct child of its event. A null `currentEvent` means the page exists outside the reviewed trees. |
| `changes.cancellation` | A track gained or lost a `[CANCELLED]` or `[CANCELED]` marker in the source title. The boolean gives the new state. Check the opening paragraph as well. |
| `candidates` | Unreviewed FHIR pages titled “Connectathon Session Capture” and possible event pages with a later number or year-month. These title matches are hints and may miss differently named events. |

The comparison uses event membership. Moving supporting material between folders within its event and moving a standalone capture between archive folders have no effect. Body-only edits do not trigger the title check.

## Apply reviewed decisions

Edit [session-pages.json](../scripts/confiforms/session-pages.json) after checking the Confluence source. Inspect `pages.body_storage` for track proposals. In this export the plain text sometimes contains only `[macro:toc]` despite a full proposal table in the source. For example, pages 288074788 and 413255255 are tracks without session mappings. Page 498545271 is a cancelled proposal even though its Stoke title omits the marker.

- Key each event by its session capture page ID. Confirm the overview page ID, event number and time zone from source instructions. Captures may live under Track Lead Resources or Previous Connectathons.
- Map source track labels and aliases under `tracks` only when the corresponding page is clear. Option codes can differ by event. Leave ambiguous choices unlinked.
- Use `additional` for verified track pages without matching session options. The directory and the session form use the published track pages, including tracks with zero proposals.
- Record cancelled page IDs in `cancelled`. Put supporting material such as schedules, reports and in-tree capture forms in `exclude`. An excluded page cannot also be a track.
- Re-run the command, inspect the remaining differences and review the mapping changes before the next import.
