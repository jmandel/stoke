# Reviewed authors on supplemental Jira events

The [Jira event importer](../scripts/import-jira-events.ts) uses the same [reviewed bindings](community-reconciliation.md#applying-decisions) as the primary issue import when `STOKE_REVIEWED_PEOPLE` is set. This covers Scheduling and Request in-person changes and original status moves that the ordinary workflow replay could not represent. Historical ballot links keep their source-system agent.

## Check coverage offline

Use the frozen private export, its latest reviewed packet and the matching workspace people array of `id` and `name`. Include any newly reserved Practitioners that will be staged in the private rehearsal. `STOKE_EXPORTS` names the directory containing `community.db`.

```sh
STOKE_REVIEWED_PEOPLE="$PRIVATE/$RUN/bindings.json" \
STOKE_EXPORTS="$(dirname "$COMMUNITY_DB")" \
bun scripts/import-jira-events.ts --diagnose-people "$PEOPLE"
```

This mode only reads local files. It reports aggregate coverage and exits before the FHIR checks or transactions. A successful diagnostic can have blockers. Review the distinct `unreviewedAccounts` in the [private reconciliation process](community-reconciliation.md#private-rehearsal). Investigate ambiguous usernames or invalid bindings against the current export and Practitioner list. The latter includes changed source observations, missing or renamed targets and invalid destination IDs.

When present, `rawEvidence.missing` and `rawEvidence.conflict` count events requiring source review. They can overlap with linked or unreviewed counts. Reviewed imports require the matching raw issue revision, history ID, event kind and author key for each named account. Missing or contradictory evidence stops the import before any transaction. A username observed on another issue cannot substitute for this evidence. Display-only events stay unlinked.

In the December 15 private rehearsal, 37 of 9,947 field edits linked to eight Practitioners. The remaining 9,910 edits and all 106 supplemental status moves needed reviews for 285 distinct source accounts. No ambiguous handles or invalid bindings appeared. The diagnostic counted zero merged Practitioners within this subset. The [synthetic tests](../src/port/jiraEventActors.test.ts) exercise two distinct Jira accounts converging on one Practitioner.

## What replay preserves

The [actor adapter](../src/port/jiraEventActors.ts) updates only the event's Provenance agent. Source history IDs and field item positions still distinguish events. A reviewed account produces a Practitioner reference and an import marker so subsequent refresh checks recognize imported activity. Preserve a usable source display. A reviewed account without one displays “Jira account”. A name alone stays display-only. Missing or address-shaped display evidence defaults to “HL7 Jira” when there is no account.

A private reviewed import checks current Practitioners, raw revision and restriction evidence, and every supplemental author before issuing transactions. A missing decision for a keyed actor stops the import. Existing records with different attribution or a missing import marker stop verification. Carry corrections through a fresh shadow rebuild. The importer never overwrites history to repair a binding. Unconfigured legacy imports retain their existing behavior. Public seeds reject private bindings.

The tests compare event targets, metadata and protected tracker read decisions before and after attribution, and inspect a simulated import transaction. They do not certify production access. This step grants no membership, sign-in or voting rights and changes no Task or access policy.

## Prioritize the next private review

Append an unused filename in an operator-owned private directory outside the repository to the diagnostic command. For example, use `--diagnose-people "$PEOPLE" "$PRIVATE/actor-coverage.json"`. The [coverage collector](../src/port/jiraEventCoverage.ts) groups field edits and supplemental moves by source key. It keeps up to three event locators per key and reports missing or contradictory raw author evidence at the same issue revision and history ID. Unknown and ambiguous observations remain separate. Protect this file as carefully as the bindings. A source key can itself contain a contact address.

Compare the source keys against the current private scan. Inspect existing links as well as new candidates. A matching raw history key verifies the source actor only. Hold conflicting histories, namesakes, service accounts and cases with only name evidence. Review proposed links using the [ordinary reconciliation format](community-reconciliation.md#private-rehearsal). Replay on a fresh private policy copy and check that every earlier binding survives, an unchanged repeat produces no delta, and event coverage stays identical.

In a separate rehearsal on the same snapshot, all 10,053 events matched a raw actor key. The eight previously linked Jira actors had corroborating profile evidence. Of 285 remaining actors, 234 had proposals with distinct existing destinations. These included 58 direct Jira handle matches, 162 corroborated Confluence handles and 14 Connectathon profiles where the matching wiki account created a track page listing the same named lead. Each required agreeing names, stable source keys and collision checks. The proposals concern Jira attribution only.

The trial increased linked events from 37 to 7,793. It left 2,242 field changes and 18 moves across 51 accounts for further review. Two apparent service or administrative identities accounted for 1,763 of those events. The original policy was unchanged. Matching evidence and rehearsal results do not certify a human identity or permit an account claim.

## R89 · Historical accounts and people

Two further private review rounds tested nine proposals and then 29 more. The latter cover 265 field changes and four moves. Seven reproduced Jira profile IDs, 19 matched keyed Confluence profiles and three had additional track leadership evidence. All 2,566 checked requester and assignee references for these destinations agreed with the reviewed Jira keys at matching source revisions. These references can reflect the same historical display-name heuristic. Treat them as evidence of where the importer put the work. Human identity and account claims require separate evidence.

The trial retained all 544 earlier bindings. The new private copy has 573 bindings across 409 destinations. In this subset, 280 actors account for 8,161 linked field changes and 99 linked moves. Role resources stayed byte-identical. The coordinator ran the diagnostic again against the frozen export with stricter [source checks](../src/port/jiraEventCoverage.ts). Account coverage and aggregate outputs matched exactly. The checks compare the original handle and display as well as the key. A flattened author with a missing username can no longer bypass review when the matching raw event has a keyed or named account.

| Remaining cases | Accounts | Events | Next evidence |
| --- | ---: | ---: | --- |
| Bot label | 1 | 1,671 | Confirm whether the source represents software |
| Administrator label | 1 | 92 | Establish who controlled the account over time |
| Placeholder | 1 | 1 | Recover the original source if possible |
| Destination already used by other keys | 5 | 17 | Confirm aliases or separate the historical claims |
| Divergent profiles or labels | 3 | 10 | Obtain an authoritative mapping |
| No supporting Task claim | 2 | 2 | Find independent authorship evidence |

All 1,793 events remain blocked. Preserve their original evidence privately. A bot label alone cannot establish a software agent. An administrator label cannot identify a particular human or prove that the account was shared. For confirmed nonpersonal sources, the next design step is an explicit reviewed source attribution on Provenance, separate from person bindings and credentials. The current strict importer has no such exception. No account merges, sign-in changes, role grants or production imports followed from these trials.

## R101 · Current export and prior decisions

The [shared build](community-build.md) now runs the same [event selection](../src/port/supplementalJira.ts) as the importer during an audit. It reuses the Jira rows already read for reconciliation, including raw actor evidence. Find aggregate counts in `manifest.json` and the account-level evidence in the private `review/eventActors.json`. Never copy this review packet to either site. Missing decisions appear as blockers even on a successful build. Strict import still requires complete coverage.

The current export and the R89 trial have byte-identical event coverage packets. Across 9,947 field changes and 106 status moves, the current ledger links 1,667 events to 23 accounts. The earlier 8,260 count was from a different private review ledger. Copying that ledger would discard newer decisions, including a hold affecting 44 events.

| Current evidence | Accounts | Events |
| --- | ---: | ---: |
| Already linked | 23 | 1,667 |
| Replayed on an isolated copy | 219 | 3,188 |
| Multiple candidate people | 13 | 443 |
| Needs separate historical evidence beyond the name | 23 | 2,898 |
| Explicit hold | 1 | 44 |
| Target already claimed | 1 | 20 |
| No earlier link | 13 | 1,793 |

To reproduce the isolated comparison, start with an audited baseline. Examine the earlier recorded decisions against the full current packet. For this trial we retained only prior links with unchanged review version, exact source evidence, one matching target with the same name and legacy handle signals, and no existing decision or destination claim. Require distinct targets. Preserve the reviewer and rationale. Rehearse those decisions on a separate copy of the current policy, then build again with no decisions. Compare both runs and the exact staged decisions.

```sh
bun --no-env-file scripts/community-compare.ts "$BASELINE" "$TRIAL" "$STAGED"
```

For a batch consisting solely of keyed Jira accounts this checks identical raw coverage, the increase in linked events by kind, the corresponding decrease in blocked counts, every prior binding and all profiles and roster rows on both sites. The trial restored 3,127 field changes and 61 moves, for 4,855 linked and 5,198 still blocked. All 229 profiles on each site were unchanged. These results establish reproducibility of historical attribution only. The trial remains isolated pending review of the underlying evidence.

## R120 · Rechecking Jira accounts against current bindings

Five of the 219 old trial links already had the same destination in the sites-114 policy. They cover 54 field changes and 11 moves. Applying the entire old trial would reuse out-of-date decisions. The [continuity checks](community-continuity.md) and the current event evidence divide the other 214 cases as follows.

| Evidence | Accounts | Treatment |
| --- | ---: | --- |
| Exact Jira handle and name on the matching historical Jira Practitioner, no competing claim | 17 | Reviewed separately for attribution. These cover 35 field changes. |
| Confluence account with independent key evidence and activity on a shared issue within 30 days | 32 | Review the pair of source keys together. These cover 517 events. |
| Other Confluence candidates with competing claims or insufficient corroboration | 41 | Keep open. |
| Other conflicts or insufficient evidence | 124 | Keep open. |

The private check compared two new scans byte for byte. It replayed source observations, history keys, the current practitioner inventory and the latest ledger against all 10,053 selected events. For each of the 17 Jira-only cases the historical target ID was the literal Jira handle with the importer prefix. Each had exactly one observed name and handle, matching history, and no contrary requester reference among authored issues. This includes inactive accounts. These decisions concern historical attribution only. They confer no access or sign-in rights.

Accepting one of the 32 cross-system suggestions would invalidate the outstanding suggestion for the other source key. Review both sources together, record the decision for each and regenerate continuity. Never promote the unfiltered trial or publish the private evidence.

The sites-120 private policy now incorporates those 17 reviewed links. Two builds preserved the earlier 436 decisions, all 233 profiles per site, directory entries and role records. The ledger now has 443 links and ten holds. Across 10,053 historical Jira events, 4,151 field changes and 29 moves have a linked actor. The remaining 5,873 events depend on 243 unreviewed accounts. The next review covers the 32 pairs above.

Replaying the existing issue intake against sites-120 at the original review time changed only the identity manifest digest. All 70 transactions, including 55 new issues and edits to 16 existing issues, and the attachment hold were unchanged. The [database run](community-full-rehearsal.md#r120--existing-edits-in-the-placement-transaction) used the original sites-114 digest. Future runs must use the matching intake digest for their actual policy.

## R121 · Reviewing both sides of 32 matches

The 32 paired candidates had one account key per product. Each pair shared a literal handle and full name. Both the Confluence key and its username were identifiers on the same historical Practitioner. None had another claim or a shared-account indicator. The Jira-only continuity check could not establish the match on its own because there was no matching Jira Practitioner ID. A reviewer considered the two records together.

Across the pairs, all 4,501 Jira creation references agreed with the recorded requester. Three cases had only one issue in common with a wiki page. Two others had only one Jira creation witness or no same-day overlap. The dates and common issues supported the review. Matching activity alone would also identify unrelated people.

Use a single reviewed batch with both current source versions and the same destination per pair. Verify both keys before accepting either. The [comparison tool](../scripts/community-compare.ts) now checks paired additions using the ordinary three arguments. It requires an unclaimed destination, matching names and handles, unchanged prior bindings, and unchanged profiles, listings and roles. Only the Jira key contributes to the Jira event count. The guarded wiki-first trial and the combined trial agreed. All 955 unrelated continuity suggestions remained eligible.

The two full builds preserved all 233 profiles per site and the ten previous holds. Together the pairs explain another 508 field edits and nine moves. In total, 4,697 of 10,053 events resolve to a Practitioner. Of the rest, 5,356 events still depend on 211 unreviewed Jira accounts. These decisions establish historical attribution only. They cannot activate accounts, bind logins or grant rights.

## R129 · Another 29 paired accounts

The coordinator and identity reviewer checked both keys of each pair against the frozen historical Practitioner. Each shared a literal name and login, with both the Confluence key and username on the destination. All 16,029 applicable requester checks and 1,510 assignee checks agreed. We excluded 840 cases created on behalf of someone else.

For 26 pairs there were multiple common issues and pages and at least one close date match. Three needed individual review. One person created a page and its sole referenced issue on the same day. Another had a competing initials-only candidate with a different full name, identifier and login. For the third, a separate display string without an account key remains unclaimed. Neither alternate was linked. Work history corroborated the keyed matches. It conveys no membership, login or decision authority.

The private ledger retained its 517 earlier events and appended both sides of all 29 pairs. The first repeat run stopped during reconciliation. A fresh replay in a new directory matched the first successful build across 233 profiles, 1,424 entries and 278 roles per site. All ten explicit holds remained. The new import baseline contains 565 links, ten holds and 5,240 open observations. The 58 new links explain 2,195 additional field changes and 33 additional moves. In total 6,925 of 10,053 historical events resolve, with 3,128 remaining across 182 accounts. No live records changed.

At the original import instant the updated policy and the trial with 46 additional issue routes produced the same intake report except for the two input manifest hashes. This includes the 70 transactions, 55 new issues, 16 updates to existing issues and the held attachment. The separate placement packet from R125 remains frozen against its original inputs.
