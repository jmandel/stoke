# Search links and browser history

## Contract

The URL describes a view. Opening a bookmark reruns it against current data with the recipient’s access. “My” means the person opening the link. Links contain neither a saved result set nor an acting identity.

* Open a result, launch a search from another screen or drill into a different collection with a normal link. Back returns to the prior results.
* Refine the current results in place. Search text, tabs within the results, facets, sort and page update the current address. Clear removes the relevant parameters. Back skips the intermediate values.
* Use the existing Zustand workspace route. Read `href` and derive the filters from it. Use `go(path, true)` or `<Link replace>` for refinements. `replaceFilters` merges edits with the current address, including edits from delayed inputs. For query-only changes this helper preserves the resolved path, history state and fragment. A space home can have a public address of `/s/KEY` while the workspace is reading `/pages/id`. The list's data key should depend on the inputs needed for the request, so filtering an already loaded list never triggers another download.
* Keep drafts, unsent commands, voting choices, authority selections, transient pickers and private contact lookups local. Search links can appear in browser history or server logs. The contact check catches common phone and email patterns and cannot classify every sensitive phrase.

## Coverage

| Surface | Shareable state | Intentionally local |
| --- | --- | --- |
| Community | People or organizations, ordinary text, membership, leadership, source, unit and role | Contact lookups and return focus |
| Person profile | Reported issues via `?issues=reported`, assigned issues by default | Current link and scroll position on Back |
| Spaces, pages and templates | Text, pinned view, label, ordering and page where applicable | Switcher text, expanded branches, archive and member dialogs |
| Published pages | Comments, versions or linked issues panel, thread filter, mentioned issue page, each live list’s sort and page, applied issue conditions | Draft and restricted table filters, unsent comments, unapplied conditions and contact lookups |
| Connectathon | Track text, missing kickoff and participant role | Signup edits, meeting links and contact lookups |
| Find, issue lists and calendar | Existing result URLs with in-place refinements | Quick search suggestions and unsubmitted expressions |
| Issue previews | Selected issue, page offset and page size. Back focuses the latest preview on the original page or the starting row if still available | Selection for bulk actions and return focus |
| Home and Inbox | Home issue tab, Inbox section, request direction, text, receiving group and completed filter | Mentions expansion depth |
| PSS and ballots | Review tab, ballot cycle, list filter, text and round. The round link retains its list context | Signup selections, votes and unsubmitted commands |
| Forms | Directory text and My forms | Response edits and owner-only controls |
| Meeting attendance | A session from minutes, the selected day and the day or whole-meeting roll | Marks, notes, participant lookup and recorder selection |
| Space administration | Spaces or groups and list text | Policy and membership editors, including user lookups |
| Agent access | The `/agents` route | Token controls and expansion of expired or revoked tokens |
| Analytics | Dictionary text and resource type, history mode, work group filters, import review and existing chart links | Menu searches and unsaved workbench state |

## Wiki behavior

A panel change keeps the reader mounted. The document, signed-in account, version, citation and commands still select a new reader. The editor and insert previews keep their own state. Home and quick search remember the latest refinement of a visited page or page directory once. Explicit historical versions remain separate.

Track directory text and the missing kickoff toggle use `track` and `missingKickoff=1`. A `trackRole` link opens participants and keeps a stale role clearable. The page panel uses `activity`, with `threads` for discussion and `mentionsPage` for linked issues.

Published live lists are numbered from 1 in reading order, main column before aside. For example, `?list1=priority+%3D+High&list2Sort=-1&list2Page=2` applies one issue condition to the first list and requests page two of the second, ordered by its first column descending. Column numbers keep configurable headings out of links. The row page is clamped to visible rows. Sorting and paging operate within the loaded rows. Each reader re-runs the underlying authorized query. A link cannot add directives such as `follow` or `show`.

These positions refer to the chosen document version. Reordering blocks or columns changes the meaning of a link to the latest revision. Use a version link for a particular layout. A historical page still runs its live lists against current data. Bookmarking a filter does not preserve exact scroll coordinates or unlimited scroll depth. Use a separate return-position mechanism for long feeds. Never encode server continuation tokens in copied links.

## Meeting attendance

A minutes link such as `/forms/wgm-fhiri?session=2026-11-02-q1` opens that day’s roll and highlights the quarter. Picking another day clears the quarter. For example, `?day=2026-11-04&roll=whole` shows the whole meeting with Wednesday selected for check-in. The roll can also be `day` or `hidden`. Back returns to the minutes in one step. These changes keep unsaved edits in the open form. Reloading or leaving the form can discard those edits.

Without a day or session the form opens on the reader’s local date if scheduled, otherwise the first day. A missing quarter, unknown date or conflicting day and session requires the reader to choose a valid day before entering attendance. The check-in control embedded directly in a page keeps its own local editing state.

## Checks

Run `bash scripts/engine-check.sh --workspace --browser --wiki` on a development machine with Docker and Chromium. Append `--mixed` to exercise scoped access. The [attendance check](../scripts/engine-attendance-navigation.cjs) opens fixture minutes, changes days with an unsent note and checks Back, Forward, reload and an invalid quarter at 1366 and 390 pixels. It blocks attendance submissions. The wider wiki suite writes only to its disposable fixture. Run `bun test client/forms/attendanceView.test.ts` for session and date validation and form identity.

Run `bash scripts/engine-check.sh --workspace --browser --workbench` with or without `--mixed` for the [issue preview check](../scripts/engine-workbench.cjs). A fresh browser opens the copied preview. The original browser steps across a page boundary, goes Back and Forward, reloads and checks keyboard focus at both widths.

Run `bun test client/filterParams.test.ts client/wiki/readerFilters.test.ts` for address handling, reader identity, page bounds and recent visits. Run `node scripts/check-filter-navigation.cjs <demo-origin>` and `node scripts/check-list-links.cjs <demo-origin>` against a seeded private demo in Chromium. Append `--wiki` to the second command with the full import. It exercises Connectathon 44 and a CDS page with two issue lists at 1366 and 390 pixels, including Back, Forward, reload, unsent fields, pasted contacts and an invalid directive. These checks do not submit comments, change permissions or cast votes.

Run `STOKE_DISCOVERY_URL=<origin> node scripts/check-discovery-back.cjs` against the imported site. Open a second-batch result, change viewport width and go Back. The browser restores focus and position from a tab-local destination after repeating the search. If the destination disappears or the tab reloads, only the scroll position remains. The check simulates a temporary failure and an access denial in Chromium. A retry retains rows already retrieved on this visit. An access denial clears the replay.

Run `STOKE_PROFILE_URL=<origin> node scripts/check-profile-issues.cjs` against the imported demo. At 390 and 1366 pixels open a profile through a Community search, switch to reported issues, follow a deep issue link with the keyboard and return twice with Back and Forward. Check the original issue, focus, scroll position and Community query. Load the bookmarked address directly and switch back to the default without creating extra history entries.

## R131 · Navigation on both sites

Both sites on `0dd6608ade3adfe3` passed the filter, profile issues and discovery Back journeys. The [author journey](../scripts/community-author.cjs) also checked the original unresolved account bookmark and two imported bylines at 390 and 1366 pixels. A missing author has no profile link. A named publisher can still receive credit. The original unavailable bookmark offers a route back to Community.

The local candidate adds `capacity=any|representative|key-contact|voting-representative` to People. The optional `when=upcoming|past|all` changes the current-period default. Changing the role clears the period. The [browser test](../scripts/community-representation-browser.cjs) uses synthetic responses at both widths. These filters still need a check on a populated deployment.
