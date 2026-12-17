# Review fresh directory and workspace matches

The [offline helper](../scripts/community-overlap.ts) looks for a private directory listing, one or two source accounts and a single workspace Practitioner that may describe the same person. It produces grouped attribution proposals for a reviewer. It never records a decision, changes Stoke, grants access or verifies a login.

Use the same frozen private export and complete workspace people file as the latest [reconciliation scan](community-reconciliation.md#private-rehearsal). In this example the scan is named `refresh` and the new report is `overlap-refresh.json` inside the private root.

```sh
bun scripts/community-overlap.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" refresh overlap-refresh
```

The root and scan directory must be owner-only and outside the repository. The helper reads the export in read-only mode, checks packet totals against pending, held and resolved observations, and refuses to overwrite an existing report. It prints aggregate counts only. Keep the report private even though the evidence text omits contacts. A required source key can itself resemble an address. Never copy the report into the public seed.

## How a group qualifies

* Join directory contact details by position within the snapshot. The address must belong to one scoped person only. A shared organization contact disqualifies it. Case variants count as collisions. Each Jira or Confluence handle must match exactly after trimming.
* Require one stable Jira account key, one Confluence user key or both. A username-only Jira observation, an extra account in the same namespace or another source account pointing to the same name or legacy handle blocks the group.
* Compare full names after Unicode normalization, lowercasing and removing whitespace. Require a multiword directory name and one matching profile, corroborated by the [legacy handle check](../src/port/reconciliation.ts). Namesakes, conflicting accounts and multiple candidates stay with ordinary review. One alternative based solely on an initial and family name is flagged for inspection.
* Require all observations to be open with their original unreviewed versions. Held, changed, rejected, reopened and resolved cases cannot qualify. Skip profiles already targeted by a binding in this scan. A new account for an already reviewed person needs separate review.

## Review and repeat

Inspect each group's `target`, exact `targetName`, evidence and versioned `sources`. A source marked `explicit` lacks this target among its ordinary candidates. A `weakAlternative` warrants comparing the competing profile. Confirm identity independently, especially for recycled mailboxes or spacing differences. When uncertain, leave the sources pending.

The report has no action or reviewer and cannot serve as a decisions file. For accepted sources only, prepare a separate [review decision](community-reconciliation.md#private-rehearsal) per source with the exact key, version, target and target name, action `link`, reviewer identity and a contact-free rationale. Rerun the private scan and compare the resulting links. On subsequent snapshots repeat the helper against the current packet. Prior decisions remain in the separate policy database.

The [matching logic](../src/port/communityOverlap.ts) checks names and keys against the packet. Reconciliation versions omit directory contacts. A changed address therefore requires a fresh check against the current frozen export even if the version stayed the same. The helper cannot detect a removed account's history outside the current packet.

Run `bun test src/port/communityOverlap.test.ts` for [synthetic cases](../src/port/communityOverlap.test.ts), including competing targets, inconsistent addresses, earlier decisions and private file handling.

## Audit what still appears twice in Community

Run [the duplicate audit](../scripts/community-duplicates.ts) after a reviewed overlay. It calls the browser's [directoryIndex](../client/communityDirectory.ts) with empty filters so a listing and office already linked to one profile count once. Input files are frozen, authorized copies. All processing is offline.

* Use the public workspace array of `{id,name}` and the public directory response with `entries` and `roles`. Preserve its snapshot-local IDs and profile links. Never feed in the private contact export.
* Supply one NDJSON [resource head](../scripts/community-resources.ts) per current, undeleted, public Practitioner, issue Task, Composition, Communication and Provenance. Each row has `key`, numeric `version`, `scope` and stringified JSON `body`. Include the resource type and ID. Reduce the remaining body to Practitioner.active, Task.identifier/requester/owner, Composition.author, Communication.sender or Provenance.agent.who. Only literal local Practitioner references count. Check resource totals against the source export independently. A partial export could understate activity.
* Choose a fresh file stem under a private, owner-only directory outside the repository. The console shows totals. Keep the report private because it includes account keys and sample resource references. Snapshot-local listing IDs are useful only with that same directory file.

```sh
bun scripts/community-duplicates.ts "$PRIVATE" "$PEOPLE" "$PUBLIC_DIRECTORY" "$HEADS" review
bun scripts/community-duplicates.ts "$PRIVATE" "$PEOPLE" "$PUBLIC_DIRECTORY" "$HEADS" repeat
cmp "$PRIVATE/review.json" "$PRIVATE/repeat.json"
bun test scripts/community-duplicates.test.ts
```

The report groups displayed names by lowercasing and keeping letters and numbers after Unicode NFKD normalization. It also counts case-insensitive exact matches. These broad comparisons can conflate unrelated people. The `unknown` queue keeps each Unknown account separate. Each current issue requester, message sender and page author contributes once per resource and person. Assignment and provenance counts remain separate because someone can be assigned work without contributing, and agents can include importers. Within each tier, inspect the largest contribution counts first. Agent and assignment counts break ties. The private report includes one deterministic example per field. Verify it against the source account key, historical names and independent evidence before making any [separate review decision](community-reconciliation.md).

### R93 rehearsal

The shipped directory with 198 reviewed profile links and 3,860 workspace accounts yielded 4,766 people. The frozen R92 activity snapshot contained 1,523,767 public heads, including all 3,860 accounts and 400 additional load-test accounts outside the directory. The audit counted only references to directory accounts for ranking. Two runs gave byte-identical reports.

Excluding Unknown, 358 groups shared a case-insensitive display name. Broader comparison identified 481 groups across 1,023 rows. The 542 rows beyond one per group are a review workload. They do not establish how many accounts should merge.

| First review | Groups | Contribution references | What to check |
| --- | ---: | ---: | --- |
| Office and a contributor | 83 | 47,135 | Check appointment identity separately from authority. The top ten groups cover 22,430 references. |
| Other groups with multiple contributors | 131 | 12,492 | Compare stable source IDs and authored examples for every contributor. |
| Other directory overlap with a contributor | 251 | 57,266 | Look for independent evidence tying the listing to the account. |
| Workspace only with one contributor | 8 | 864 | Check old account handles and imported bylines. |
| Office without a contributor | 2 | 0 | Recheck the roster and term evidence. |
| Agent evidence only | 1 | 0 | Check whether this was import activity. |
| Neither office nor measured activity | 5 | 0 | Keep separate pending better evidence. |

Across these tiers, 319 groups were pairs with one account, 144 involved multiple contributors including 13 with an office, and four involved an account already linked to directory facts. Inspect existing decisions before adding aliases. All 852 Unknown accounts were inactive and had zero measured references across 161,576 issues, 110,671 messages, 31,755 pages and 1,215,505 provenance records. This supports considering a default directory filter for inactive unnamed accounts. Deleted versions, private resources, embedded mentions and other kinds of participation were outside this audit. Preserve the accounts and any historical attributions.

## Review unresolved offices after a shared build

Use the [officer review](../scripts/community-officers.ts) on a private [Community build](community-build.md) with the refresh or replay plan covering both the activity audit and migration rehearsal. The build must include the full private directory, reviewed unit homes and frozen public heads. A refreshed build uses its own captured database. The report contains personal data, including source keys that can resemble addresses. Keep everything under the private root, outside either site's output.

```sh
umask 077
BASE="$RUN"
OUT=$(mktemp -d "$ROOT/runs/office-review-XXXXXX")
cp "$ROOT/runs/$BASE/officers.json" "$OUT/checked.json"
```

Inspect `checked.json` with the corresponding ranks in `duplicates.json` and the source observations in the build's `review/` folder. A reason indicates a hold. A stamp indicates evidence for human review. Neither changes a binding.

* Check one directory listing and its corresponding roster entry. The mailbox must be unique unless the [organization contact checks](#organization-contacts) pass. An outside login claiming the address always blocks the proposal. A different login and mailbox can still qualify for review. Check the actual appointment and authored content independently.
* For each inactive account, check both keyed Jira and Confluence observations, matching login, consistent full name and unique legacy handle target. Check at least two page credits in the officer's reviewed home. For two aliases require two pages in common and inspect the contribution history of each. Coauthorship alone cannot distinguish aliases from colleagues.
* Leave active accounts, conflicting identities, prior decisions and weak evidence with ordinary review. Choose a destination explicitly for each accepted proposal. Record a private JSON array in `choices.json` with one object per selection containing the report's `stamp`, a `target` from its `links`, a `reviewer` and a specific `reason`. Omit unresolved cases. A changed stamp requires another review.

Recompute the evidence before staging. Rehearse the decision array against an isolated copy of the closed ledger. Set `SNAPSHOT` to the build's `community.db` for a refreshed run, otherwise use `$ROOT/inputs/community.db`.

```sh
bun --no-env-file scripts/community-officers.ts "$ROOT" "$BASE" "$OUT" staged "$OUT/choices.json"
mkdir -m 700 "$OUT/ledger"
cp "$ROOT/inputs/policy.sqlite" "$OUT/ledger/"
bun --no-env-file scripts/reconcile-people.ts "$OUT/ledger" "$SNAPSHOT" \
  "$ROOT/inputs/people.json" "$ROOT/inputs/board" chosen "$OUT/staged.json"
```

For a downstream check, use a separate private build root with the same frozen inputs, the trial database snapshot and a copy of the trial ledger. Compare the new review bindings with `ledger/chosen/bindings.json`. Compare both directory projections and the migration outputs against the starting run. Keep adoption separate. Attribution proposals neither retarget existing bylines nor merge live accounts or grant access.

### Organization contacts

An organization can publish the same address as one of its representatives. In the officer queue only, `organization contact ignored` means the address provided no identity evidence. Exactly one Person and one Organization must use it, with the same issuer, affiliate code and exact organization name. Require a unique organization listing and a matching organization context on the Person observation. Two people sharing an address stay on hold.

Require one inactive destination, exact names across all four sources and the profile, and the [literal Confluence login corroborated by a keyed Jira account](community-continuity.md#review-boundaries). The pinned `inputs/confluence-practitioners.ndjson` must independently attest the same original, unique Confluence user key, username and name on that destination. Missing original records, masked handles, extra aliases, roster suffixes, prior decisions and inadequate home bylines stay on hold. A reviewer must verify the office and bylines before choosing the four source links. No organization record is linked by this decision.

On the R108 snapshot, four of 52 previously excluded groups meet these checks. They cover 1,032 contribution references including 102 bylines in reviewed homes. The other 48 remain excluded. This check produced no ledger entries. Run `bun test scripts/community-officers.test.ts src/port/communityContinuity.test.ts src/port/communityOverlap.test.ts` to verify the review boundaries.

### Rechecking accepted organization contacts

After adoption the duplicate queue no longer shows the four linked observations. Ordinary reconciliation checks normalized source names and handles and the destination. It cannot detect lost home-space bylines or a missing original Confluence key.

Use the officer staging command above to preserve the `shared-officer-v1` marker in all four decision reasons. It records hashes of the first two page keys in the first reviewed home, alongside the original evidence stamp. Do not edit the generated reasons. An explicit hold or an ordinary officer selection does not receive this marker. Existing unmarked decisions are unaffected.

On every build with active marked decisions, include `units/review.json`, `public-heads.ndjson` and `confluence-practitioners.ndjson` in the input fingerprints, including on fast plans. Before projecting profiles, `verifyOfficerLinks` starts with the ledger, checks all four bindings and repeats the original evidence checks in memory with only the accepted decisions set aside. It requires the same original key, login, destination, source versions and both recorded bylines in a qualifying home. New pages may change the queue order. They cannot substitute for the reviewed pages.

If a check fails, stop publication. Compare the marked decision group with the original private review and current source observations. Restore missing exports where possible. If a binding requires correction, use the [private reconciliation process](community-reconciliation.md#private-rehearsal) to reopen all four records together and review the evidence before recording replacement decisions. A partial reopening still fails. Verification writes no decisions and confers no rights.

### R95 rehearsal

Of 83 office collisions, 33 had enough evidence for review. Among 50 holds, 26 had shared or missing mailboxes and one had a mailbox claimed by a different account. The rest involved competing or prior targets (4), existing profiles or multiple officers (5), missing or repeated listings (6), account mismatches (3) and insufficient authorship (5).

The private trial selected 17 cases covering 14,430 contribution references, including one pair of contributing aliases. Repeating the staging produced the same 70 proposed links. Reviewed profiles rose from 198 to 215, office collisions fell from 83 to 67 and compact-name groups from 481 to 465. The pair of aliases remains visible twice until the historical records are migrated. The shadow role projection gained 17 listing records and 19 descriptive roles. Sixteen additional reviewable cases remain unselected.

### R96 decisions

Fifteen reviewed groups account for 60 accepted source links and 11,688 historical contributions. Two proposed groups were withheld. One includes an additional ambiguous alias. Another would combine two contributors and a masked handle. Keep the ten affected source keys on hold until the evidence changes or a reviewer reopens them. The [officer review](../scripts/community-officers.ts) accepts an explicit `action: "hold"` with the case stamp, reviewer and reason and no destination. Replaying the closed ledger produced 334 links, ten holds and no changed or removed sources. The updated private queue contains 16 candidates and 52 holds. Historical attribution does not certify voting authority or access.
