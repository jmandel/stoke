# What should survive a Confluence import?

**Keep the result people depend on. Give them a shorter way to produce it.** A copied template can generate thousands of identical controls. That tells us where a change would reach people. It tells us little about how many people wanted those controls.

I would start by watching someone take attendance across several sessions and someone else prepare an agenda from outstanding work. Both jobs reveal where a page needs structure. Neither requires turning every page into a form.

## 1. Make an attendance list work in two directions

**What the export shows.** Of 20,806 ConfiForms field definitions, 18,643 are checkbox groups. On 603 pages in 51 spaces, 17,941 checkbox groups have a Q0–Q5 marker in their label. Q0 occurs on 483 pages and Q5 on 506. Outside FMG and TSC, 456 of 590 pages across 49 spaces have 35 such fields. Of those pages, 599 mention attendance in the title and 602 also have entry editing, a response table and a table filter. See page 513542144. Another attendance plugin appears on 390 pages, 372 in one space. Those plugin calls supply no parameters.

**Work group meetings.** Each group manages its own attendance. Someone can move between groups even within a quarter. Some groups take minutes on one page all week, others split them by session. Page boundaries and attendance boundaries vary independently. On 467 of the 603 pages the form has exactly 35 quarter fields. 506 pages include Q5. Repeated fields may reflect copying a template. They cannot tell us how many sessions ran or who attended.

**Interaction.** Keep the compact editable roll for calls. For a working group meeting, open a group’s attendance from its minutes. Show today’s quarters with the current session in view, a way to correct earlier marks and a link to the week. The recorder can switch to the people in one session. A week of minutes can show the roll once. Separate pages can show just their session from that same roll. A personal view can gather a participant’s entries across groups. It should always name the group on each change.

**FHIR mapping.** Use a Questionnaire for a group’s actual sessions at an event with stable item identifiers. Keep one QuestionnaireResponse per participant for that group and event, with a Practitioner subject. Record partial presence and optional time details per session. Missing answers mean unknown. Keep the same session identifier if the title or meeting room changes. A Composition can reference the whole roll or select one session. Existing call minutes use a shared response per roll and snapshot it at publication. [Working group attendance](workspace-build.md#working-group-meeting-attendance) currently stays live after publication. Freezing an official week would require pinning the response versions and schedule.

**Acceptance test for both people and agents.** Record part of Tuesday Q2 in FHIR-I and part in another group. Leave exact times blank. Confirm both recorders see partial attendance. Correct the second entry after someone else edits Tuesday Q3. Fetch the current response, compare the affected answer and retry with If-Match only when the target is unchanged. Verify that Q3 and FHIR-I are untouched. A scoped agent should be able to discover the sessions, read, mark, correct and verify the same records through FHIR. Show each group’s write outcome separately and keep the actor distinct from the attendee.

A Zoom agent could suggest matches and arrival times. It cannot establish elected office, closed-group membership, voting eligibility or quorum. Test a late arrival, two people with the same name and a manual correction after the agent posts.

## 2. Put creation beside the list it feeds

On 100 of the 158 pages with a page-properties report, authors also placed a create-from-template button. On 27 FHIR pages, a properties report sits inside Table Plus inside Table Filter. Connectathon 44 is one of them, page 498537691. Across the estate, 2,305 creation buttons use a current-date token and 1,791 use a space-key token.

**Try in Stoke.** On an event page, a track directory can offer “Add track” with the parent and template already chosen. A lead publishes a child page. Its ordinary properties supply the directory row. A coordinator filters the directory or changes visible columns without editing the track. The same arrangement works for minutes by date. A list author should choose the template and destination explicitly. A complex query rarely identifies a unique parent.

The port currently removes creation buttons and unwraps the table controls. Preserve their intent when a template and parent can be identified. A generic New page dialog loses that context. Keep freeform report-outs and ordinary page trees.

## 3. Keep a decision distinct from gathering votes

A status control sits inside page properties on 2,086 pages, including 1,317 in TSC and 127 in FMG. Only 150 of the 2,086 pages also contain a vote macro. See 515409324 and 91993832. A status could reflect a meeting, an e-vote on another page or staff entry. Co-occurrence cannot tell us which.

**Try in Stoke.** Let a decision cite an issue, a published motion, a voting sheet or a source document. A directory can show outcome and date from that record. Keep the actual authority to change an issue in its workflow. A batch of questions with common rules can share a Questionnaire and a response per voter. The chair should be able to refer one item to a call while completing others. An archived form with no results cannot establish approval.

## 4. Preserve the scope of an agenda

- **Issue queries.** There are 5,275 Jira query macros. 2,332 mention a filter equality. Of 349 distinct numeric filter IDs found this way, only eight appear in the exported filter map. The seven demo spaces account for 96 matched and 284 unmatched numeric references. A match only proves the definition exists. Translation can still fail. Check page 441520961 for a working example.
- **Action lists.** Of 439 task reports, 285 specify labels and 49 specify pages. Stoke now resolves live branches and labels. See 81024621 for two reports scoped to page trees. When the original filter needs missing data, the page explains why the report is unavailable. See 66942299. A checklist is weak evidence of an assignment. Only 8,346 of 382,218 task elements contain a user reference, which itself could be a mention.
- **Discussion.** 4,689 pages reference both Jira and Zulip. An agenda can arrive as a pasted query or a shared link without a saved filter. Keep the query, scope, sort and visible columns in a shareable view. Offer a fixed list of issue revisions when recording what was actually considered.

**First repair.** Show unavailable or partially translated lists where readers encounter them. Preserve the original reference. Offer a preview before accepting a broader query. Count unavailable lists separately from successful queries with zero rows.

## 5. Treat plugin behavior as evidence to investigate

| Evidence | What to preserve or verify |
| --- | --- |
| 607 publication-request macros across 42 spaces, all without parameters. 159 PSS macros across 38 spaces. | Repetition could mean the same entry point was copied. Do not create 607 publication requests. Trace a submission to its destination first. See 413051775. |
| 59 ConfiForms automation rules across 36 pages, including 44 email sends and nine web requests. Eight FHIR pages have rules. | Identify the recipient, trigger and intended result. Test an attributable notification or follow-up task locally. Never replay external effects on import. See 510234559. |
| 3,219 inline comments on 541 pages, 470 marked dangling. | Keep an orphaned discussion readable with its original selection. Offer explicit reattachment. A fuzzy match can move criticism to the wrong sentence. |
| 8,958 file previews on 3,859 pages. 3,707 attachment records have a version above one. | A decision may depend on the revision of a document. Distinguish “current attachment” from “file reviewed”. Metadata alone cannot reconstruct the file. |
| 97 SQL-query macros on 61 pages and 41 SQL macros on 40 pages. | Inspect the reports' audiences and outputs. Prefer a named read-only dataset when a FHIR search cannot answer the question. Preserve the dependency without executing imported SQL. |

## How to reproduce

Run `python3 scripts/audit-confluence.py` against the December 2026 local exports. It uses read-only SQLite connections and reports counts and representative page IDs. The population is 47,307 current pages across 152 spaces after exclusions. The 149,869 recorded macros appear on 26,811 pages. Macro counts, distinct pages and page intersections measure different things. Nesting uses parent sequence IDs. Title patterns and JQL matching are heuristics. These are configuration counts, without click logs, earlier page versions, submitted plugin records or a complete attachment archive.

For implementation, see `src/port/confluence.ts`, `src/port/jql.ts`, `src/blocks/checklist.ts` and [the build evidence](workspace-build.md). Existing imports should remain readable even when there is no safe way to recover the original behavior.
