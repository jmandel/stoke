# What Stoke can recover about HL7 ballots

The local exports support a useful **history of ballot references** on real feedback. To reconstruct an electorate, a member’s choices or a certified outcome, we still need the underlying records. This distinction matters to [PRD §7](stoke-prd.md#7-organizational-balloting) even for a disposable demo.

## Reproduce the audit

Run `bun scripts/ballot-evidence.ts` from the repository. Add `FHIR-35153` to inspect one issue’s history IDs, dates and link directions. The script opens the Jira and Confluence exports read-only, excludes restricted records and checks for missing FHIR issues, duplicate search results and truncated changelogs. Set `STOKE_EXPORTS` to override the exports directory. Figures below describe the local snapshot checked December 12, 2026.

- Jira contains FHIR (53,269), PSS (1,087), UP (786) and HTA (166). Both BALDEF and BALLOT are absent. The June 8 Jira snapshot also lacks both projects.
- Public Confluence text mentions 164 distinct BALDEF keys on 222 pages. For example, page 154996102 references BALDEF-2284 and BALDEF-2457 for successive rounds. A citation can support navigation. It cannot establish the current round, its scope or who enrolled. The attachment catalogue contains filenames for spreadsheets but lacks their contents.
- Jira’s global issue type metadata identifies Ballot Definition (10707) and Ballot Submission (10601) as ordinary issues and Ballot Vote (10602) as a subtask. That supports the [three-record model](stoke-balloting.md). The actual parent and definition links remain unverified for every BALLOT key in this export.

| Evidence in FHIR feedback | Consequence for import and display |
|---|---|
| Selected Ballot (10902) holds one value on each of 8,592 issues. A single key occurs on as many as 121 issues. One selected issue has no recorded vote link. | Keep the existing [exact field filter](../client/process/Ballot.tsx). Label it “Same Selected Ballot value”. Its results cannot establish every issue in a round. |
| Across 15,085 issues with vote link events, 6,494 have no current selection. No overlap between the 44,427 distinct targets and 1,802 historical selection keys. | Preserve both kinds of reference independently. Read all four history values including raw `from` and `to` for Selected Ballot. Display strings alone yield just 399 keys. |
| 38 targets appear on multiple feedback items over time. On 197 issues at least one target was both added and removed. FHIR-35153 has 40 events for 28 targets. No FHIR search result contains `issuelinks`. | Retain source issue, history ID, item position, direction, time and target. Deduplicating by BALLOT key alone loses evidence. A removed link supplies no reason for removal. |
| Outstanding Negatives (10702) is a category on 4,769 issues, including 375 marked Withdrawn. Duplicate Voted Issue (14907) appears on 70. | Keep source fields for discovery. Infer neither voter counts nor individual withdrawals. A work group’s Resolution Vote is independent. |

## What to request for a faithful replay

The numbers below are Jira custom field suffixes found in global metadata. None of these fields have populated values on the exported FHIR issues. Global status and field lists cannot supply project transition rules or permitted options.

| Source | Required evidence |
|---|---|
| BALDEF | Round identifiers, code hierarchy (11704), category (11604), location (11706), specification and subset, opening and closing instants (10900/10901), state history and applicable rules. |
| BALLOT submissions and Ballot Desktop registration export | Submission-to-definition relation, external submission ID (11707), identity mapping, organization, entitlement and amendments including nonvoters. Preserve Vote Same As (11603) and Vote - Ballot (10519) history. Verify the external ID against the registration file. |
| BALLOT vote subtasks | Parent submission, feedback link history, Vote - Item (10521), changes, withdrawals, reasons and attribution. |
| Round reports | Compare the original close record with eligible, affirmative, negative and abstain totals (11606–11609), later reconciliation reports and recirculation reasons (11701). Preserve Desktop’s role in the process. |

## Tests grounded in HL7’s own process

The HJ space contains historical test runs on pages 97454842, 97471307, 104569209, 104571239 and [104574648](https://confluence.hl7.org/pages/viewpage.action?pageId=104574648). These are test scenarios from 2021. Treat them as regression candidates and check current policy before enforcing them. Cite the page and scenario as well as the case number since TC-66 is reused.

- **Eligibility.** TC-6, 14, 16, 21, 24 and 68–69 cover distinct subsets, voter import and amendments, scope and timing. The [process guide, 19136734](https://confluence.hl7.org/pages/viewpage.action?pageId=19136734) describes overlapping rounds, issue state and one vote per person per feedback item across ballots. Test overlapping definitions and a proposal on a still-triaged issue.
- **Ordinary participation.** TC-25–30, 33–34 and 63 distinguish permitted positions by feedback type, voting on another person’s issue and contributing without voting. Registration checks belong on the ballot action.
- **Last comment.** TC-47 leaves Abstain versus No Vote unresolved. The process guide specifies Abstain after the last comment is removed. Keep this distinct from an untouched registration and record the rule version used for a simulation.
- **Closing and correction.** TC-52, 57 and 58 distinguish copying linked positions at close, undoing close and unlocking for reconciliation. The [coordination guide, 19136742](https://confluence.hl7.org/pages/viewpage.action?pageId=19136742) describes same-organization or affiliate participation and independent withdrawals after close.
- **Reconciliation.** TC-43–46 and 50 distinguish retraction before disposition from withdrawal after disposition, with separate open and locked cases. TC-59–60 cover reporting and recalculation. [Administration, 19136740](https://confluence.hl7.org/pages/viewpage.action?pageId=19136740) describes the registration exchange and cutoff before administrative close. [Reconciliation, 76153170](https://confluence.hl7.org/pages/viewpage.action?pageId=76153170) describes the spreadsheet attached to the definition and transferred to Desktop.

Until primary records are available, use clearly labelled local fixtures for the missing round, submissions and votes. Exercise them against real public feedback without attributing simulated choices to actual members. A hard reset can recreate those fixtures without changing the meaning of the imported history.


## Inspect the imported record

The demo keeps link additions and removals as FHIR Provenance on the feedback Task. The source timestamp, history ID and linked Jira key survive independently of the Selected Ballot field. Each event identifies Jira as the source system. It makes no assertion about voter identity. The link history appears under History on the issue.

Run `bun scripts/import-ballot-links.ts --check` to compare every tagged event with the authorized snapshot. The seed and refresh commands import missing events and check the result. To preview the difference manually, omit the flag. Use `--apply` on an existing demo after mirroring the Jira Tasks. A stored event that conflicts with the snapshot is reported for inspection.
