# Reviewing imported account continuity

[Generate a private report](../scripts/community-continuity.ts) after a [full reconciliation scan](community-reconciliation.md#private-rehearsal). The question is narrow. Which existing Practitioner looks like the original import of this specific Jira or Confluence account?

```sh
umask 077
mkdir -m 700 "$PRIVATE/continuity"
bun scripts/community-continuity.ts "$PRIVATE/continuity" "$PEOPLE" "$PRIVATE/replay" first
bun scripts/community-continuity.ts "$PRIVATE/continuity" "$PEOPLE" "$PRIVATE/replay" repeat
cmp "$PRIVATE/continuity/first.json" "$PRIVATE/continuity/repeat.json"
bun test src/port/communityContinuity.test.ts
```

Use the complete Practitioner array used by that scan. The script checks packet totals, bindings and reservations and prints aggregates. The JSON contains sensitive source keys, target IDs and names. Keep it private. It contains no decisions. The ledger stays untouched.

## Recording reviewed continuity links

Regenerate older reports first. Only a proposal with a `continuity-v1:` version carries the destination and peer checks. For each independently approved proposal, copy its `key`, full `version`, `target` and `targetName` into a private decision array. Add `"action": "link"`, `reviewer` and `reason` with the evidence locator. Apply a continuity batch separately from ordinary decisions.

```sh
bun scripts/reconcile-people.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" "$BOARD" reviewed "$DECISIONS"
bun scripts/reconcile-people.ts "$PRIVATE" "$COMMUNITY_DB" "$PEOPLE" "$BOARD" replay
cmp "$PRIVATE/reviewed/bindings.json" "$PRIVATE/replay/bindings.json"
```

The importer recomputes eligibility under the ledger write lock. A new claimant, a different peer, a changed source or a repeated target stops the whole batch. A previous link still reserves its destination when the source disappears or changes. Review that history before deciding whether to reopen it. An intentional many-to-one attribution uses a [separate manual review](community-reconciliation.md#private-rehearsal) with the ordinary source version. Never substitute that version to bypass a stale proposal.

## Review boundaries

* `highConfidence` means a fresh, unreviewed, keyed source with one original handle, one exact multiword display name and one matching same-product imported ID. Require the handle to survive the legacy slug unchanged. Exclude short, placeholder, address-shaped, masked and normalized handles. The original importer may have reused a profile by name. Such cases require separate evidence.
* Check competing keys and names across both account systems, including rejected, held and previously resolved rows. Check compact profile spellings, slug collisions and wiki collision suffixes. A single identical account in the other product adds context (`corroborated`). It stays separate because the systems may share a login directory. An existing binding to the target blocks the proposal regardless of source.
* `held` lists excluded rows and overlapping reasons. This is a review queue, separate from the ledger's deliberate holds. A changed observation or prior decision cannot qualify as a fresh proposal. Review removed accounts and older snapshots separately. The generator cannot reconstruct prior ownership of a recycled username.
* Inspect original source keys, profile identifiers, attribution history and possible conflicting claimants before recording a decision. Recheck fresh evidence on a replacement export. Use the [directory overlap](community-overlap.md) and [supplemental event diagnostic](community-event-attribution.md) separately. Account continuity establishes no login, employment, membership or authority.

## Frozen December 2026 rehearsal

Two runs produced byte-identical output against 3,860 workspace profiles and 5,815 observations. Of 4,532 Jira and Confluence observations, 147 were already bound. The remaining 4,385 yielded 1,023 distinct proposals (662 Jira, 361 Confluence) and 3,362 exclusions. Of the proposals, 321 had an identical peer across products. Exclusions included 1,551 masked or address-shaped handles, 926 nonliteral handles, 571 competing profile cases, 555 competing account cases and 60 username-only observations. Reasons overlap.

A separate automated check compared all 1,023 source keys, literal handles and exact displays against Confluence users or matching-revision raw Jira records. It found zero discrepancies. An audit sample took the first 20 keys by SHA-256 within each product and peer-presence combination. Of 80 sampled proposals, 13 handles contained neither the first nor last name, 20 Jira accounts were marked inactive and two lacked observed authorship. Across all 662 Jira proposals, 458 were marked inactive and 37 had no recorded creation, comment or history authorship in that check. These signals can overlap. A matching imported name and ID can derive from the same original record. No independent human identity accuracy estimate follows from these checks.
