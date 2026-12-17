# Replacing Ballot Desktop

**Functional requirements and proposed FHIR R4 design.** [Field observations and governing sources](ballot-desktop.md) · [What Stoke can read today](ballot-evidence.md) · [Architecture](workspace-architecture.md)

A voter should be able to sign up for three ballots in one visit, attach a negative to an existing issue while reading it and later see exactly what they submitted. A coordinator must be able to reproduce the result from the roster and the votes at close. A co-chair needs a list of issues still awaiting action. All three start in Issues → Ballots.

## The words on screen

| Term | Meaning | Example |
| --- | --- | --- |
| Ballot cycle | A named collection with a common schedule. January, May and September are the regular cycles. | January 2027, Jira code `2027-Jan`. Voting can begin in December. |
| Ballot | One specification, scope and round of review within a cycle. Each has a stable ID. | The ballot identified by [BALDEF-2032](https://stoke.exe.xyz/browse/BALDEF-2032) |
| Voting pool | The eligible roster for that ballot. HL7 also calls it the consensus group. | Includes registered people who never return a vote |
| Registration | One voter’s enrollment in that pool under a specific appointment. | Voting for an affiliate |
| My submission | My overall response under that registration, including any item votes. | [BALLOT-23740](https://stoke.exe.xyz/browse/BALLOT-23740) is a submission |
| Item vote | The position a voter attaches to one feedback issue under that submission. | Affirmative on X but negative on Y |
| Work group vote | A motion deciding how the group will handle the feedback. | Resolving X leaves my item vote intact |

Use **Sign up** for enrollment, **Open for voting** for casting a vote and **Reconciliation** for handling objections. Say “January 2027 · 3 accepting signups” when windows differ. Avoid “the open ballot” as a name for the cycle.

## 1. Create and publish a cycle

Ballot staff create a named cycle with a stable external code, regular or out-of-cycle designation, announcement, signup and voting windows, timezone and governing policy edition. Start with the previous cycle's settings and empty participation records. Preserve the published name. Show an **Out of cycle** badge for a separately designated cycle or ballot. Never infer it from the month when voting occurs. The Jira snapshot includes 21 definitions under six codes outside Jan/May/Sep. Preserve those codes and check the designation against Desktop.

Staff add or import ballots in a table. Each row needs the exact specification and version, scope, level, responsible groups, stable ballot code, links to the package and feedback tracker, and any special dates. Validate duplicate identifiers, deadlines, package availability, enrollment requirements and policy exceptions before publishing. Preview which ballots a change affects. Changing the defaults updates inheriting drafts. Published schedules require an explicit amendment with reason, actor, old and new dates, affected registrations and notices.

Usually all rows share dates. Allow a different signup window, delay, extension, postponement or cancellation per ballot. Display exceptions beside the affected rows. The [January 2027 listing](https://www.hl7.org/BallotDesktop/index.cfm?view=tally&ballotcycleid=572) showed 19 standard schedules, three later starts and three postponements on December 14. Confirm source identifiers before assigning an exception to a cycle. Keep the cutoff, administrative close and certification distinct. Enforce exact instants on the server, with opening inclusive and cutoff exclusive. Show Eastern time and the user's local equivalent. Test both daylight-saving boundaries.

## 2. Sign up and see what is due

The cycle link opens a searchable list with **All ballots**, **My ballots**, and **Accepting signups**. Each row shows the short specification name, level, exception dates, my capacity, my submission status and one next action. Keep postponed and closed ballots discoverable. Link a ballot directly from the list, issue, deadline or personal inbox.

Select eligible rows, choose capacity and interest once, adjust exceptions per row, review and confirm. Show why a row is unavailable and where to resolve membership, designation or payment. Keep individual, organizational, affiliate and approved nonmember routes distinct. Ballots have no signup limit. Check each voter’s appointment independently. Return a receipt per ballot, including failures and previously accepted rows. Retrying cannot consume a second seat. Allow leaving within the permitted window. Subsequent rounds may carry eligible registrations forward under the applicable rule. Preserve the reason and source round.

After signup show **Registered · No vote returned**. A person can browse a specification and file ordinary feedback year-round. Enrollment never follows from reporting an issue or being on a mailing list.

## 3. Vote while reading an issue

When one open ballot applies, show a compact action beside **Ballot feedback**, for example **Jan 2027 · Add my vote**. With several candidates, ask for the ballot, showing the specification and scope only where needed to distinguish them. If none applies, keep the regular issue experience. A deep link from a ballot can explain a missed deadline or eligibility problem without exposing anyone else's registration.

1. Resolve the actor's registration, matching release and issue, eligibility of the issue state, allowed choices and any existing vote. Recheck at commit. A change request may carry a negative. Offer only permitted choices for other types.
2. Show the item choice and resulting overall position before saving. Allow an eligible voter to use somebody else's existing issue. Preserve the reporter, assignee and workflow state. On new feedback reuse the existing filing form, with an optional explicit vote. Never infer a vote from a label or Selected Ballot.
3. Confirm with **My vote** and a link to **My submission**. Editing or removing an item must show any consequence for other choices. A failed vote after issue creation leaves an unambiguous issue link and a retry for the vote only.
4. Offer selection from the issue workbench for bulk voting within one ballot. Preview excluded rows and reasons. Apply the same rules as single-item voting, including the current Jira restriction on using one issue across multiple ballots for the same voter.

## 4. Manage my submission and Vote Same As

Show the overall position, whether returned, deadline, voting capacity, source if following and all linked issues with item positions and dispositions. A remaining negative on Y keeps the overall response negative after X is withdrawn. Permit an unqualified affirmative, abstention or return to no vote where allowed. Separate removing a vote before close, retracting an unresolved objection and withdrawing after disposition. Keep the original return and subsequent changes. The last withdrawn negative must follow the applicable tally rule, including conversion to affirmative where required. Never apply a blanket fallback to abstention.

[HL7's coordination guide](https://confluence.hl7.org/pages/viewpage.action?pageId=19136742) describes **Vote Same As** on a submission. Both voters need registrations for that ballot under the same organization or affiliate. The source needs a returned vote and the follower must have no item votes. The export contains 13,627 populated source references. That establishes ballot-specific links. It cannot establish whether a separate standing preference exists upstream.

* Offer **Use my previous choice** as a convenience. Preview eligible ballots together, show exceptions, and require the voter to confirm the selected rows. Never silently follow on future ballots. Reject self-links, chains and cycles. Require explicit confirmation to stop following before voting independently.
* Show the current source position as a preview until close. On a source change, refresh the preview. If the source becomes ineligible or returns to no vote, flag the affected submissions, notify their owners and require resolution under the recorded policy. Never invent an affirmative or abstention.
* Freeze each effective submission with the source version and copied item positions at close. Count each entitlement once. Subsequent withdrawals are independent. Preserve the original link for audit.
* A verified organizational key contact sees a compact table for their own organization, grouped by ballot, with representative, capacity, registration, independent or following whom, return status and blockers. Limit this projection to permitted coordination facts. No access to private comments or voting choices through this role. A key contact cannot choose another person's source, vote or withdraw for them. A formal proxy requires separate evidence and procedure.

## 5. Close, reconcile and certify

Freeze the eligible roll and original returns at cutoff. Record the policy version, interest breakdown, participation numerator and denominator, treatment of unsupported negatives, quorum, approval calculation and exceptions. Show no return separately from abstention. Keep source tallies next to calculated differences until staff approve them. Comment-only, retirement and reaffirmation need their own permitted paths, including ballots without a Jira project.

Open outstanding feedback as a normal workbench query. Show one row per issue with the unresolved item votes behind it. Record dispositions through the existing work group workflow. Track individual notices, delivery, written replies, verbal confirmation with minutes and deadlines, appeals, recirculation, reballot and final report versions. Link each final figure back to the frozen inputs and subsequent authorized adjustments. Use the [rule matrix](ballot-desktop.md#which-rules-belong-in-the-workflow) for each ballot kind. Confirm outstanding policy choices with HQ before certification. The demo cannot send official notices or cast official votes.

## How the records fit together

Use R4 resources and the same tracker workflows as the imported evidence. These are proposed profiles. Keep source IDs as business identifiers. Preserve an uncertain match for review without connecting it to a live entitlement.

| Fact | FHIR representation and authority |
| --- | --- |
| Cycle | A profiled Basic with name, code, kind, source identifier, timezone, default Periods and announcement reference. A cycle exists before any ballot is added. |
| Ballot | BALDEF Task referencing the cycle, exact package DocumentReference, specification canonical and version, responsible Group, effective signup and voting Periods, policy version and any approved exceptions. Use businessStatus for process detail. Persist the schedule in force at publication. |
| Identity and capacity | Practitioner for the account holder, Organization for an organization or affiliate, [PractitionerRole](https://hl7.org/fhir/R4/practitionerrole.html) for each verified appointment. Use practitioner, organization, code, active, period and source identifier. Record the source and verification with Provenance. Keep different terms and capacities separate. |
| Right to participate | Trusted membership or nonmember approval, designation and any seat allocation feed the enrollment decision. A restricted QuestionnaireResponse records the actual person, capacity, authority reference and version, interest class, ballot, effective dates and outcome. A new decision supersedes a previous one without erasing it. Derive the ballot's actual Group roster from accepted registrations. Store one membership per entitlement, referencing PractitionerRole when acting for an organization. |
| Submission and items | BALLOT submission Task per accepted entitlement, referencing the BALDEF and registration. Link an optional Vote Same As reference to a submission on that ballot. Each item is a child Task via partOf with a votes-on reference to its feedback Task. Uniqueness covers the registration and issue. Apply additional cross-ballot checks at commit. |
| Close and evidence | A restricted snapshot List references exact versions of the eligible roster, returns and applicable policy. Store calculation inputs and results with the signed-off report in versioned DocumentReference and Binary. Record notices and responses with Communication. Publish only approved projections. |
| Action | A versioned Questionnaire describes the action. Its QuestionnaireResponse and Provenance identify the decision, actor, represented organization, any Device, time and affected versions. Save changes atomically. Record attempted and denied sensitive operations in the restricted audit trail. |

### Who gets the extra controls?

The directory can help resolve a person. Its listing combines individual members and assigned voting contacts. A matching employer, email domain, display name or directory row cannot grant privileges. Bind accounts by verified identifiers. Only a trusted authority feed or designated staff with documented evidence can issue, correct or end these roles. Leave ambiguous matches pending. Use explicitly synthetic appointments in the demo.

| Verified capacity | Read | Act |
| --- | --- | --- |
| Visitor | Published schedules, material and released results | Ordinary feedback under existing tracker rules |
| Voter | Own eligible capacities, registrations, submissions and eligible source choices | Register self and manage own responses within the active ballot rules |
| Organization or affiliate key contact | Limited coordination view for that organization | Review coverage and designate eligible representatives within their organization’s allocation. A seat with an active registration is locked. |
| Designated voting representative | Own designated seat for the relevant organization | Register and then vote in that capacity. Serving as key contact grants no voting seat. |
| Work group co-chair | Authorized feedback and reconciliation queue | Record WG dispositions and assigned reconciliation work. Cannot act for a voter. |
| Ballot staff | Assigned pools, eligibility evidence, notices and close records | Manage schedules, approve exceptions and run authorized close or certification actions with recorded reasons |

A person may hold more than one role. Preselect the only valid capacity and show it beside the action. If there are several, require an explicit choice. Changing the selected organization never changes existing submissions. On expiry or revocation remove live authority promptly, preserve historical proof and refer disputed active seats to staff under the governing rule.

### Follow one request through Stoke

A representative opens a public issue. Stoke returns its public content plus a separately authorized action list. **Add my vote** shows the eligible ballot and capacity. The server returns the proposed overall result. A confirmation references the exact versions the voter saw.

1. Bun authenticates the human or delegated Device. Resolve trusted roles and periods, permitted containers and any delegation. Intersect them. A client-supplied organization, role, clock or requested scope carries no authority.
2. The engine's [scoped read](../src/engine/store.ts) limits rows before search, ranking and counts. Separate public definitions, restricted staff evidence and private submissions. Assign stable access keys per protected collection or submission, with child votes inheriting the submission boundary. Resolve memberships into grants. Changing a representative invalidates the access epoch without rewriting the records. Serve the limited organization summary through a purpose-specific projection. Never grant a key contact read access to every underlying submission to produce that summary.
3. Accept commands through the ballot workflow. Lock or version-check the ballot, registration, competing seat allocations, submission and affected issue. Recheck authority, cutoff, eligibility and effective versions in the committing transaction. Fail closed on a stale grant or conflicting change. Retry an identical request idempotently. Reject equivalent unauthorized writes through direct PUT, PATCH, batch, transaction and generic tracker transitions.
4. Return the saved versions and updated choices. After commit, refresh affected views. Recheck access before sending live events or replaying history. Cover included references, attachments, autocomplete, counts, caches, agent tools and SQL on FHIR exports. Public Parquet receives only approved published data. Private records stay outside the public discovery corpus.

Propose separate delegations for reading one's ballot, preparing a submission and reading an organization's coordination view. Bind each to the relevant ballot or organization, user and expiry. Existing issue, space, form and ordinary account tokens do not confer ballot authority under this proposal. Start with a voter-confirmed submission for binding actions and let agents prepare and explain the choices. Confirm any delegated casting policy with HQ.

## Delivery and documentation

| Milestone | Working result and evidence | Documentation shipped with it |
| --- | --- | --- |
| 1. Browse | Import cycles, ballots and packages. Verify the January split and an out-of-cycle example against source IDs. Expose missing matches. | Link this glossary from the architecture overview and Issues help. Maintain one [source mapping](ballot-evidence.md). |
| 2. Register | Staff can schedule exceptions. Voters can enroll in bulk. Concurrent eligible voters both register. Repeating one voter’s signup creates only one registration. | Publish profile examples and field ownership in the FHIR guide. Add trusted role sources, grants, revocation and demo limits to the security model. |
| 3. Vote | Add weight to existing issues, preview overall position, manage following and stop following. Exercise multiple capacities, a closing deadline and a revoked role on desktop, Android and API. | Generate UI help and scoped agent examples from the same action definitions. Include readable failures and retry examples. |
| 4. Reconcile | Reproduce a real historical close, follow source changes, withdraw one of two negatives, replay notices and compare the final tally with HQ. | Publish the tally formula, versioned policy fixtures, audit links and reporting boundaries. Test links, examples and scope denial with each release. |

Keep the architecture's current behavior separate from this proposal. Retire the separate simulation when these paths agree. Confirm the authoritative key-contact and voting designation source, who may see coordination status, exception procedures and official certification with HQ before using real protected records.

### Concurrent registration checks

On an isolated PostgreSQL instance, run `bash scripts/engine-check.sh --ballot-race` to exercise two workers sharing the same ballot records. Distinct eligible voters must both succeed. Concurrent retries by one person must leave one active registration. Check amendments and designation changes against current state before accepting signup. The appointment identifies whom the voter represents. The number of people already registered never affects eligibility.
