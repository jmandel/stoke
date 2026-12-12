# Balloting in Stoke

Design note · December 2026 · Companion to [Designing Stoke around the work](stoke-thesis.md)

**A ballot has to answer two questions in opposite directions.** A work group asks, “Which concerns must we address, and who is still waiting?” A ballot coordinator asks, “How did each eligible voter vote on this specification?” A single issue can involve many voters. A single voter can cite many issues. The tally needs one overall result per voting entitlement.

## The structure behind the screens

```text
Ballot cycle
  └─ Definition (BALDEF) — specification, scope, level, voting window
       ├─ Submission for voter A (BALLOT) — one overall position
       │    ├─ Vote (BALLOT sub-item) — negative ────────→ FHIR-X
       │    └─ Vote (BALLOT sub-item) — negative ────────→ FHIR-Y
       ├─ Submission for voter B (BALLOT)
       │    └─ Vote (BALLOT sub-item) — affirmative ─────→ FHIR-X
       └─ Submission for voter C (BALLOT) — no vote yet
```

FHIR-X and FHIR-Y live in the feedback tracker. They can predate the ballot and outlive it. Their reporter can be someone else entirely. A WG's recorded vote on how to resolve X is a fourth fact, separate from the definition, submission and individual comment vote.

Suppose the WG agrees to fix X. A can review the disposition and withdraw the negative on X. **A is still negative overall because of Y.** B's position on X remains affirmative. C still belongs in the participation report. The original negative belongs in the record at close. None of these facts can be recovered from X's current resolution.

This example follows HL7's [Jira Ballot Process](https://confluence.hl7.org/pages/viewpage.action?pageId=19136734) and [coordinated submissions guide](https://confluence.hl7.org/pages/viewpage.action?pageId=19136742). The names describe the documented logical structure. The export does not contain the underlying BALLOT and BALDEF projects to verify every parent link.

## What the export actually shows

Across all 53,269 FHIR issues, I compared current fields with the raw Jira search responses and their changelogs.

| Observation | Consequence |
|---|---|
| 8,592 issues have Selected Ballot. Each has one value. The 1,601 distinct values are BALLOT keys. | Retire the interpretation “1,601 ballots” in R25. We have references, not a count of ballot definitions. |
| 15,085 issues have ever had a voted-on-by link event. 6,494 of them lack a current Selected Ballot. 5,981 have multiple distinct linked BALLOT keys. FHIR-35153 and FHIR-35155 each have 28. | The field cannot enumerate the vote relationships. Historical links include removals. Twenty-eight keys need not mean 28 current voters. |
| The 44,427 distinct voted-on-by keys and 1,802 keys in Selected Ballot change events have **zero overlap**. | Consistent with submission keys versus vote sub-items in the same project. Verify the issue types and parents before relying on that interpretation. |
| Outstanding Negatives contains 3,570 STU, 760 Normative, 64 Informative and 375 Withdrawn values. | The 4,769 populated fields are neither a voter count nor a count of open negatives. |
| No raw FHIR issue in these search results includes an `issuelinks` field. | [Replay](../src/workflow/replay.ts) mapping Selected Ballot and ordinary links cannot provide the missing ballot records. Preserve the history evidence separately. |

Method for reproducing the link counts in the read-only Jira export: decompress `raw.body` for `kind=search`. For each FHIR key, collect distinct keys from Link history items whose fromString or toString exactly matches `^This issue is voted on by (BALLOT-[0-9]+)$`. There are 44,478 destination and 241 source matches. Compare with current customfield_10902 and BALLOT keys in Selected Ballot history items. These are historical observations. They establish neither polarity nor active membership.

## Where the rules belong

Keep the everyday interaction simple. The voter sees **Include in my ballot** on eligible feedback, with an explanation of eligibility and a preview of the effect on their overall vote. The work group sees **Reconcile** on its queue. The coordinator sees a roster, dates, counts and exceptions. Behind those screens, implement a shared ballot process with explicit rules.

| Stage | What Stoke must preserve or enforce |
|---|---|
| Prepare | Import the authorized roster including nonrespondents and external IDs. Record the exact specification, eligible pages or artifacts, ballot level and dates. Support a ballot on a subset of a publication. |
| Cast | Check registration, effective window including approved exceptions, ballot state, issue state, scope and feedback type. The guide restricts negatives to change requests and limits a voter to one ballot association per feedback item across ballots. Detect conflicting submissions on the server. Creating feedback alone never casts a vote. |
| Calculate | Preserve explicit no vote, abstain and affirmative choices. Active negative comments dominate, otherwise affirmative comments can determine the result. Do not treat removing the last comment as equivalent to never voting. Explain the rule and the contributing items. |
| Coordinate | An eligible organizational voter can choose to follow another eligible submission under the documented conditions. Preserve who chose this, resolve it at close and keep subsequent voter actions independent. A copied spreadsheet or shared login cannot establish that authority. |
| Close | Distinguish open-period unvote, post-close retraction or withdrawal, and final lock. Capture original submissions and issue text at close even if text or dispositions later change. Preserve authorized exceptions with actor, reason and time. |
| Reconcile | Give the WG one row per feedback item with expandable individual positions. Record the disposition once. Separately track voter notification, outstanding objections and responses. Keep unresolved feedback, unwithdrawn negatives and unapplied changes as distinct filters. |
| Report | Reproduce both the at-close and final reconciliation packages. Reconcile participation and totals with Ballot Desktop. Support the applicable normative recirculation path and retain its electorate, outcomes and relation to the earlier round. |

Sources include the [administrative process](https://confluence.hl7.org/pages/viewpage.action?pageId=19136740), [feedback guide](https://confluence.hl7.org/pages/viewpage.action?pageId=19136736), [reconciliation package instructions](https://confluence.hl7.org/pages/viewpage.action?pageId=76153170) and [HL7 co-chair training, pp. 31–38](https://info.hl7.org/hubfs/2025%20Co-Chair%20Training/Navigating%20HL7%20Processes%20for%20Work%20Group%20Co-chairs.pdf#page=31). These describe procedures. Confirm governing rules by ballot class and cycle before enforcing them, especially threshold denominators, proxy authority, extensions and the consequences of cancelling a vote.

## What this changes in the design

**Give a relationship its own record when different people can change it independently.** An ordinary hyperlink is enough to cite a guide. A vote needs an identity, actor, authority, date, history and rules of its own. The same test explains one review per WG on a PSS and a separate participation response per system at a Connectathon.

A concrete FHIR option to test is one Task for administering a ballot, a child Task per voting entitlement and a child Task per comment vote, with `partOf` pointing to the submission and `focus` pointing to the feedback Task. Keep original external identifiers. Use transition responses for the actual choices and reasons, including a human-readable record of changes. Keep scope, electorate and policy version fixed for each round, with explicit amendments. Keep administrative records out of the general issue queue. A Task per vote costs more than a repeated answer. Test it against simultaneous withdrawals, history, authorization and tally queries before committing.

Questionnaires can collect choices. Cross-record eligibility, uniqueness, close and tally rules need server enforcement. One accepted write must update the position consistently or leave it unchanged. Produce counts from authoritative records and make every aggregate traceable to its inputs. Give agents the same eligibility explanations and a read-only reconciliation preview. Preparing a submission, formally casting it and acting as an organizational proxy are distinct grants.

**First milestone: shadow one completed ballot.** Obtain authorized definition, submission, vote and status histories, roster and official close and final reports. Match every report row and count in both directions. Exercise an unvoted issue, an abstainer, shared feedback, an organizational link, a withdrawal with another negative remaining and an exception. Until that succeeds, keep Ballot Desktop and the existing voting process authoritative. A mirror can support investigation without claiming a complete tally.
