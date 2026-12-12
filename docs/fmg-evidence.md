# What FMG approved, and what happened next

**Keep the document, the request for a decision and the decision distinct.** A page can change names during review. A vote can pass with work still due. Two public cases from the December 2026 Confluence export show why.

## IG proposal · one page through two reviews

[Proposal guidance 76162146](https://confluence.hl7.org/pages/viewpage.action?pageId=76162146) calls for an approved Project Scope Statement submitted to the PMO. The project facilitator sends the proposal to FMG for its agenda at least three weeks before the Notice of Intent to Ballot deadline. FMG approval is due by that deadline. The facilitator or sponsor co-chair requests a GitHub repository alongside the proposal through Jira GRR.

* On September 15, [BR&R minutes 491914961](https://confluence.hl7.org/pages/viewpage.action?pageId=491914961) record sponsor approval of APIX, 5–0–0, for the January 2027 ballot. [Proposal 493126825](https://confluence.hl7.org/pages/viewpage.action?pageId=493126825) carries the approval date and minutes link, Project Insight 1942, publishing lead and group fields, scope, related guides and timeline.
* On [October 7](https://confluence.hl7.org/pages/viewpage.action?pageId=498536685) FMG discussed narrowing the scope. On [October 14](https://confluence.hl7.org/pages/viewpage.action?pageId=498539287) it approved the updates unanimously. The page now has the name *Regulatory Workflows and Interactions – pharma*. The [FMG approvals log 474742968](https://confluence.hl7.org/pages/viewpage.action?pageId=474742968) still links to the same ID under APIX.

Keep the sponsor decision attached to the earlier evidence. Capture the revised scope and title for FMG's decision. A shared project number alone cannot establish which text each group approved.

## Publication · approval can leave work open

[IG guidance 40740908](https://confluence.hl7.org/pages/viewpage.action?pageId=40740908) separates reconciliation and any required negative withdrawals, committer build checks, sponsor approval of final content, facilitator review, sponsor approval of the formal request, and a **separate readiness checklist**. That checklist records project, publication type, ballot cycle, realm, code, version, package list, QA exceptions, reconciliation and approval evidence. The facilitator or sponsor co-chair takes the request to FMG. The FMG contact brings it to TSC. Publication by staff follows TSC approval.

[CDS Hooks R3 468259969](https://confluence.hl7.org/pages/viewpage.action?pageId=468259969) illustrates the handoff for a cross-paradigm specification. It does not establish IG-specific prerequisites.

* On October 14 FMG reviewed the build, change log and QA, then approved with caveats including warning cleanup and a terminology exception minutes link.
* The [October 20 TSC e-vote 498542421](https://confluence.hl7.org/pages/viewpage.action?pageId=498542421) offered affirmative, negative, abstain and referral to a call. That poll specified that unexplained negatives counted as abstentions.
* [October 26 TSC minutes 498543963](https://confluence.hl7.org/pages/viewpage.action?pageId=498543963) show referral for discussion, then passage with a package history correction to request during publication. These minutes establish approval only. Actual publication needs its own evidence.

## What Stoke can recover

The expanded local HAPI import includes FMG minutes, the approvals log and all four records missing from the first import. Direct reads confirmed Composition/cf-493126825 in FHIR, cf-468259969 in CDS and cf-498542421 and cf-498543963 in TSC. GRR is outside the four mirrored Jira projects.

There is also a source gap. [Template instructions 66939837](https://confluence.hl7.org/pages/viewpage.action?pageId=66939837) describe a form that appears after publishing. Page 468259969 stores a macro without answers. Imported [FMG 498544269](https://confluence.hl7.org/pages/viewpage.action?pageId=498544269) shows a missing-form notice. Counting distinct public, undeleted pages per macro in `body_storage` gives 37 STU, 19 informative, 6 unballoted STU update and 4 normative publication request pages. These counts say nothing about completion. Recover plugin data or obtain the original submission before claiming field parity.

Follow the [workspace architecture](workspace-architecture.md). Keep narrative in Composition. Link a review Task to the submitted revision and its source minutes. Record new structured answers against versioned Questionnaires. Preserve the motion, caveats, outcome and follow-up owner where known. Show missing evidence explicitly. A missing response cannot tell us whether anyone submitted it.
