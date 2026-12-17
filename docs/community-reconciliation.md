# Reconcile people once, replay the decisions on import

A Stoke profile represents one Practitioner. A source account represents an attribution. Several accounts from one system can map to one person. Source activity keeps its own IDs. Two Jira users writing comments at the same instant still produce two comments after a merge. The person’s page and references can point to one Practitioner without rewriting the source archive.

For field changes and moves, [reconcile supplemental Jira history](community-event-attribution.md) against these same keys. Keep review proposals separate from approved bindings.

## Private rehearsal

[Collect observations](../scripts/community-sources.ts) from a frozen community export. Use Confluence user keys, Jira account keys when available, separate board and committee namespaces, and directory IDs scoped by affiliate. A source key is the JSON encoding of a pair of namespace and local ID. Jira account keys come from raw records with matching issue key and revision. Resolve case-insensitive usernames within that export. Keep usernames without a recovered key in a separate namespace. A username attached to multiple account keys stops the import. A renamed handle can only point at the same account key after rechecking changed evidence. Display-only authors cannot claim an identity. Keep names, source identifiers, handles and evidence private. The staging database is an offline importer artifact. Stoke clients still use FHIR.

[Scan](../scripts/reconcile-people.ts) using an existing private directory outside the repository, a complete array of workspace people with `id` and `name`, and a board snapshot from the [collector](community-import-plan.md#leadership-photos-and-roles). For a project without board inputs use `-` for the board path consistently. Use a fresh run name each time. Keep the policy database when replacing an export. Never copy the review directory to the public host.

```sh
bun scripts/reconcile-people.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" "$BOARD" first
bun scripts/reconcile-people.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" "$BOARD" reviewed "$REVIEWS"
bun scripts/reconcile-people.ts "$PRIVATE" "$NEXT_DB" "$NEXT_PEOPLE" "$NEXT_BOARD" refresh
```

The first run inventories every source key. The [matcher](../src/port/reconciliation.ts) proposes candidates using display names, spelling and credential variants, initials and historical import handles. These clues can share a common origin. A Jira username generated from a person's name adds little independent evidence. A matching name at the same employer is insufficient for a merge.

| Packet file | Review use |
| --- | --- |
| `jiraReview.json` | Accounts sharing a name, even with multiple possible destinations. Compare contribution dates, specifications, reported issues, comments, change history and shared issue references. No bodies or implicit decisions. |
| `pending.json` | Full outstanding queue, including cases with no suggestions |
| `delta.json` | Outstanding cases new or changed since the previous scan |
| `mergeCandidates.json` | Multiple unresolved keys with the same sole exact-name candidate. These are suggestions. |
| `held.json`, `removed.json` | Deliberately deferred items and keys absent since the previous scan |
| `resolved.json`, `merges.json` | Reviewed records, versions for corrections and actual many-to-one groups |
| `bindings.json`, `reserved.json` | Importer input and inactive Practitioners to provision in the shadow environment |

A person or a reviewer agent can return a JSON array of decisions for the import steward. Copy the opaque `source.key` and `version` from the packet. Include reviewer identity and evidence for each decision. This example uses synthetic values.

```json
[
  {
    "key": "[\"jira.hl7.org\",\"prior-account\"]",
    "version": "copy-from-packet",
    "action": "link",
    "target": "p-existing",
    "reviewer": "steward-id",
    "reason": "Account owner confirmed the old and new usernames in the reviewed migration record."
  }
]
```

* Use `link` once for each source account, including each old Jira account. Use the same target ID for an agreed merge. If no suggested candidate fits but independent evidence identifies an existing Practitioner, supply the exact checked `targetName` with its ID.
* Use `reject` for a particular wrong candidate. Use `hold` to defer the unresolved identity until the evidence or available targets change. Review a subsequent decision using the new packet version.
* Use `new` for an identified person with no existing account. It reserves an opaque ID without a login. Other sources can link to that ID from the resulting review packet. An approved alias keeps the reservation even if the first source disappears or is split off.
* For a split, `reopen` just the mistaken source key, then link it to a different target in the next packet. Corrections append to the original history. Stage corrected attributions on a fresh rebuild before changing any serving data.

The private `policy.sqlite` tracks review history separately from the last scan. By default, changes to source names or handles, or to the selected target name or presence, invalidate the affected link. Reviewed roster contacts use the rules below. Roster or organization changes alone leave the identity decision intact. Rejection applies only to the reviewed evidence. Stale batches roll back. A missing source does not delete its historical decision. The registry assumes continuity of stable source keys. Reused usernames spanning different humans need interval-specific evidence and must be held until that is modeled.

## Replaying officer attributions

### Carry chair decisions forward

Keep the closed private `inputs/policy.sqlite` and the corresponding `inputs/leaders.json` together. Use this same pair for the reconciled import and both site builds. The ledger stores identity decisions and reserved Practitioner IDs. The profile input carries contact-specific display names, account targets and enrichment. Keep evidence and working copies outside the checkout and outside the published site.

* When accepting a reviewed pair, compare the previous ledger history and existing profile mappings with the active inputs. Preserve later decisions if the review started from an earlier copy. Use the accepted ledger directly. Reapplying a batch that created a person could allocate a second ID.
* On refresh, run the standard build with the new exports. Review new sources, genuinely changed identities, holds and removals. A reviewed link follows the source system, contact ID and Practitioner ID. Roles, terms, organizations and work groups can change independently. For an already linked HL7 directory, board or leadership contact, differences such as accents, apostrophes, trailing credentials or a middle initial can match the reviewed name. This never links a new source by name. Jira and Confluence retain their own attribution checks.
* A reserved person can have an undated roster role while awaiting an account. Keep the same reservation on the next import. A reviewer can still reopen a mistaken link. Check the regenerated appointments separately before granting simulation permissions. File digests identify a release and catch accidental substitutions. A new export will have new digests.

Use the same review ledger for committee contacts. In a private rehearsal, start from an isolated SQLite backup of the current `policy.sqlite` and the matching review packet. Keep that backup outside the repository. A report of likely matches is input to review. Never append proposals to `bindings.json` or load the report as decisions.

1. For each reviewed officer, check the `hl7.org/leadership` source key and packet version against the evidence. Record `link` with the reviewed Practitioner ID and exact target name or `hold` without a target. Include reviewer, rationale and a private evidence locator for each. A shared directory ID or a similar name alone cannot establish identity.
2. Apply that batch once. Subsequent scans use the same private ledger without resubmitting earlier decisions. Use the full source inventory and target list on every run. Pass each fresh packet directly to the [role rehearsal](community-roles.md).

```sh
umask 077
bun scripts/reconcile-people.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" "$BOARD" reviewed "$DECISIONS"
bun scripts/reconcile-people.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" "$BOARD" replay
for run in reviewed replay; do
  bun scripts/community-roles.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" "$PRIVATE/$run" "$UNITS/review.json" "$run-roles" "$DECLARATIONS"
done
diff -qr "$PRIVATE/reviewed" "$PRIVATE/replay"
diff -qr "$PRIVATE/reviewed-roles" "$PRIVATE/replay-roles"
```

These comparisons assume unchanged inputs. Omit the final declarations argument if there are no explicit membership claims. On a new export, inspect the delta, removed keys and holds. A changed roster can move the office while preserving a person's attribution. A conflicting identity or missing target withholds the affected link. Missing source keys disappear from the packet but retain their history. The ledger tracks identity evidence and suggested candidates. Adjudicate separate evidence such as competing accounts with different spacing explicitly.

## Applying decisions

For a private shadow rebuild, stage the inactive Practitioners from `reserved.json` before pointing `STOKE_REVIEWED_PEOPLE` at the latest `bindings.json`. [Confluence](../scripts/port-confluence.ts) and [Jira](../scripts/mirror-jira.ts) then use [reviewed source keys](../src/port/reviewedPeople.ts). An unreviewed named account or changed destination stops that import. Unkeyed vote text cannot assign a person. The legacy path remains available without this setting. The public seed rejects private mappings.

The rehearsal consumes attribution decisions only. It cannot authenticate a login, establish membership, combine access grants, transfer ballots, or perform an in-place merge of preexisting accounts. Recorded decisions are operator-supplied input, without cryptographic reviewer authentication. Agent suggestions should be reviewed before running an authorized import. Protect the original database and policy backups. The profile preview still uses a separate private snapshot. Production migration also needs effective-dated identity bindings, permission review, historical correction handling and full reference checks across the other importers.

## Linking an old byline to a reviewed profile

A reviewer can approve a **public navigation** from an inactive Confluence account to a current, reviewed Community profile. The browser replaces the old profile URL so Back returns to the minutes. Directory searches can still use the old account label. The FHIR author, event history, picker identity, sign-in and grants stay unchanged. The original author remains visible in private activity audits.

1. In the private [build root](community-build.md), freeze `inputs/public-heads.ndjson`. When its person records contain only IDs and activity flags, also supply `inputs/profile-practitioners.ndjson` with the full current public Practitioner heads. Account IDs, versions and active flags must agree across both snapshots.
2. If the current resources have lost the imported identifiers, supply `inputs/confluence-practitioners.ndjson` with the original public Practitioner heads from that import. Use the same NDJSON shape for all files, with `scope` set to `public`, `key` set to `Practitioner/<id>`, numeric `version` and a JSON **string** as `body`. The [checker](../scripts/community-navigation.ts) matches the exact Confluence user key recorded by the importer. Retain the full heads privately. Do not reconstruct IDs from names, handles or slugs.
3. For a first review, create `inputs/profile-navigation.json` containing `[]` and run a fresh private build. Keep the candidate file `runs/<run>/profile-navigation.json` private. It includes source keys, page counts and approval stamps. The manifest reports repeated identifiers, ambiguous matches, already-correct targets, missing evidence and empty placeholder accounts separately. An `Unknown` account without a page byline is withheld.
4. For each pair approved for disclosure on **both sites**, copy its `from`, `to` and `stamp` to the input array with `action` set to `publish`, plus `reviewer` and `reason`. Rebuild under a new run name. Only approved public ID pairs reach the overlays. A hold, split, changed head or changed source decision invalidates the old approval. Removing an approval removes the link on the next build. The build does not deploy anything.

For an approved byline on a profile with a role, listing and distinctive name, run `node scripts/community-author.cjs "$R" "$SITE" "$MINUTES_PATH" "$PROFILE_ID" "$RECORDED_ID"` against that release. The read-only browser check verifies the original link, destination, Community search and Back at two widths.

## December 15 rehearsal

Scanned 1,732 Confluence keys, 2,740 Jira usernames, 1,061 scoped directory identities, 199 leadership contacts and 23 board entries against 3,860 workspace Practitioners. The 5,755 source identities include overlaps. 82 observations had several exact-name candidates. Twelve pairs of distinct Jira usernames shared a sole exact-name candidate. None of those pairs was merged automatically. This was the first pass, before including mentions and raw account keys.

In a separate private rehearsal, four confirmed observations from different sources were linked to one existing person. An unchanged second scan returned identical binding bytes and zero new review items, with 5,751 observations still open. The [regression tests](../src/port/reconciliation.test.ts) cover two Jira accounts and a Confluence account converging, separate comments, reporter and assignment references, change history, independent corrections, rejection, unstable names and stale review batches.


### Updated private rehearsal

The second pass used the same issue selection and markup parsing as the Jira importer. It observed 2,740 distinct Jira account keys and another 60 mention-only usernames, for 5,815 observations. Switching the key namespace deliberately required a new review of Jira identities. All four existing decisions from the other sources survived.

The broader review surfaced 34 same-name groups, nine with activity on shared issues. Two pairs were linked after inspecting contribution histories, including follow-up on a specific resolution and corroborating work on a narrow specification. An assignment alone does not establish authorship. Bulk changes, shared queues and ballot administration can produce misleading overlaps. Use the source locators to review the actual work.

The [private comparison](community-overlap.md) added 266 reviewed attributions across 124 workspace profiles. Eight earlier links plus these 266 leave 5,541 open observations. Unchanged replay returned identical bindings, zero changed cases and zero repeat proposals. This count describes import observations, not distinct humans. These are agent-reviewed rehearsal decisions, without institutional approval.

The [shared Community build](community-build.md) replays the accepted ledger and passes the resulting packet’s `bindings.json` into the shared profile builder. The separately reviewed leader bindings remain required. Conflicting targets, changed names and ambiguous directory IDs halt generation. A reviewed directory entry alone supplies a FHIR List snapshot and conveys no authority. Woodear uses this isolated preview. No serving Practitioner, credential, grant or ballot has been rewritten.

## Testing account splits and refreshes

The [shared build](community-build.md) runs a [reversibility check](../scripts/community-aliases.ts) with `--audit`. For each reviewed Practitioner with multiple Jira account keys it keeps one key in place and reassigns the others to separate, same-named test targets. The trial uses an in-memory ledger clone. The check replays decisions without resubmission, restores the original bindings and verifies a changed source handle invalidates the affected link. It compares the actual Jira importer’s reporter, assignee, comment, transition history and mention projections for the affected accounts at each stage. Unrelated accounts are unresolved in this check. No simulated target is exported.

`review/aliases.json` reports coverage. The R101 export had two pairs of accounts on 67 issues, covering 41 reports, 15 comments, 117 change records and three mentions. None of those accounts was an assignee. A synthetic three-account test covers assignment, unrelated actors and name drift. These are checks of source attribution before loading. They do not change existing FHIR history, transfer privileges or exercise runtime merge administration.

### Replaying historical author corrections

A private build optionally consumes the [approved decision export](../scripts/community-case-source.ts) at `inputs/source-decisions.json` alongside full current public Practitioner heads in `inputs/profile-practitioners.ndjson`. Use a trusted export from the same frozen review and profile snapshot. The offline importer has no connection to the case service. The export and private manifest are its trust boundary. Never substitute an edited list of proposals or hand-written decisions.

Run the usual Community build with a fresh run name. It fingerprints both inputs, checks each decision against the exact source key, resolved review version, original target, source names and handles, and the full versioned Practitioner digests on both sides. The build seals the decisions and the selected profile witnesses in `review/`. Its manifest pins those files together with `resolved.json` and `bindings.json`. Keep that packet and manifest together outside site output. A changed or incomplete packet stops replay.

The pinned Jira intake reads the identity run automatically. Standalone importers continue to use `STOKE_REVIEWED_PEOPLE` pointing at that run’s `review/bindings.json`. Keep the original bindings intact. Only historical source credit uses the overlay.

* Confluence uses the explicit user key for page creators, last editors and comment bylines. Ordinary mentions keep their reviewed account.
* Jira uses matching raw evidence for comment bylines and supplemental field or move authors. The historical bulk path requires the exact raw comment key for a changed credit. Use a fresh shadow for a full replay. A suffix refresh can attribute new comments without replacing previous comments. The reviewed mirror refuses destructive history replacement and refuses to act as a corrected commenter through interactive replay.
* Current ownership, reporter, transition actors, mentions, directory associations, credentials, memberships, vote identities and authority continue to use their original mappings.

A corrected Jira or Confluence comment carries one `Communication.extension` at `https://stoke.exe.xyz/fhir/StructureDefinition/credited-author`. Its `valueReference` identifies the credited Practitioner for display. The original `Communication.sender` controls editing, issue involvement and sender searches. The simulation, Provenance agent, timestamps, recipients and inline quote metadata stay unchanged. A fresh replay with the reversal omits this extension.

A reversal export carries the same original source and target pins and a later approved decision version. Supply that export to a new build against the unchanged ledger. Replay then credits the original target again. A fresh build does not modify previously imported resources or their Provenance. The supplemental event importer checks existing events and stops when attribution differs. It never rewrites those events. Removing the file from a future build cannot stand in for a recorded reversal. Keep the latest complete decision export with the frozen private inputs.

Run `bun --no-env-file test src/port/sourceCredits.test.ts src/port/communityIntake.test.ts src/port/communityUpdate.test.ts src/port/jiraEventActors.test.ts scripts/community-pairs.test.ts` to exercise the replay and rejection cases using synthetic data.
