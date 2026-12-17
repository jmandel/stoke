# Review proposal for Provenance, deletion and activity history

15 December 2026 · Implementation follow-up

**Decision.** Keep operational Provenance and remove simulated analytics completely. The original review below records the pre-change findings. These updates describe local code and tests. No deployment or cleanup of historical records is implied.

| Finding | Disposition |
| --- | --- |
| Delete attribution | Native workspace writes bind evidence to the locked last live revision in the committing transaction. [Tests](../src/engine/attribution.test.ts) cover rejection, rollback, delegation and recreation. Issue history keeps the prior edit and deletion separate. HAPI cleanup still differs. |
| Conditional creates | [Concurrent transactions](../src/engine/conditional.test.ts) exercise two authors and one identifier. A losing workspace create returns a conflict without attaching a second author to the winner. Raw FHIR retains its own semantics. |
| Binary ownership | [Ownership checks](../src/binary/server.ts) require matching versioned CREATE evidence and an unambiguous author across result pages. |
| Draft contributors | Native publication now credits the public save records committed with draft revisions after the later of the last publication source and the last discard. [Regression tests](../src/engine/publication.test.ts) and a [1,001-save rehearsal](engine-capacity.md#r70--attributing-publications-on-the-imported-graph) cover this path. HAPI still estimates the interval by time. |
| Reporting | [Recorded changes](analytics-history.md) replace generated AuditEvents. No activity generator, archive reader or fixture mode remains in the product. |

## What already depends on Provenance

The [application write path](../server.ts) builds a transaction containing ordinary creates and updates and their Provenance. A workflow transition can use one record for both the Task version and its QuestionnaireResponse. The [agent code](../src/agent/server.ts) distinguishes a picked demo identity from a verified identity and can add a Device acting on a person's behalf. The [native commit code](../src/engine/commit.ts) resolves transaction references to specific versions. Other paths, including [space administration](../src/engine/access/admin.ts) and [calendar writes](../src/calendar/service.ts), construct their own attribution.

| Consumer | What would break if we dropped these records |
| --- | --- |
| [Issue History](../client/issues/work.tsx) and [timeline assembly](../client/issues/history.ts) | Lose links between versions, transitions and their answers, plus imported Jira field changes, moves and ballot links. Many imported actions can share one Task version. |
| [Publication](../server.ts) and [native publication checks](../src/engine/publication.ts) | Lose contributor information and the exact source draft revision checked at commit. Attendance schedules and responses can also be cited as sources. |
| [Recovery after a lost publish response](../src/wiki/draft.ts) | Lose the ability to confirm that the latest page version came from the exact reviewed draft without blindly retrying the POST. |
| [Binary ownership](../src/binary/server.ts) | Lose evidence used to authorize linking a file and undoing an upload. |
| [Agent token usage](../src/agent/server.ts) and [live event recovery](../src/live/server/backstop.ts) | Lose counts of Provenance records naming a Device and a source of actor attribution for changes discovered through history polling. Those counts are not counts of API calls. |
| [Activity projection](../src/analytics/history.ts) | Lose a source for issue edits and historical ballot link changes. |

## Findings before implementation

### 1. Attribute deletion in the same transaction

**Confirmed.** In `buildTransaction`, ordinary DELETE skips Provenance creation. The native engine stores a timestamped revision with a null body and retains earlier attribution. That tombstone alone does not identify the deleting actor. The legacy proxy also schedules deletion of matching Provenance to satisfy HAPI reference checks. The [Binary sweeper](../src/binary/sweep.ts) contains a similar HAPI-specific cleanup path. Check where it runs before changing it.

**Proposed.** Follow [FHIR R4 deletion guidance](https://hl7.org/fhir/R4/provenance.html#removal). For a delete of live version 7, write the tombstone at version 8 and a Provenance with activity `DELETE` targeting `Task/example/_history/7`. Record the initiator, any delegated Device or service identity, time and reason when supplied. Preserve the original version's creation or update evidence. Keep visibility at least as restrictive as the deleted content, including on searches by actor.

The target must come from the locked pre-delete revision. In [commit.ts](../src/engine/commit.ts), `resolveGraph` rewrites a bare target to the transaction's new version. For a deletion that would select the tombstone, and `checkReferences` rejects a null body. Supply the explicit previous version. Retain checks for ordinary live references that block deletion.

Also review [issueHistory](../client/issues/history.ts). It currently keeps one native entry per version. A deletion can target the same version as an earlier edit. Present them as separate activities and make recovery queries select the intended activity explicitly.

### 2. Couple attribution to the actual mutation

**Risk to reproduce.** The proxy checks `If-None-Exist` before submitting its transaction and prepares a CREATE record. The engine can later resolve that request to an existing resource and skip the create. The separately constructed Provenance entry has no obvious matching skip rule. Serializable isolation can protect uniqueness while still allowing the wrong attribution on a successful retry. I have not reproduced incorrect attribution through the application.

**Proposed.** Let the trusted application describe the actor, purpose, agents, sources and which intended changes belong together. After resolving conditional identities and version checks, have the native transaction bind those facts to the changes that actually occurred. Reject inconsistent evidence or omit an automatic CREATE record for a skipped create. Preserve multi-target transitions and independently imported historical evidence. A rejected action, rolled-back write or replay of a completed command must never add another successful mutation record.

Apply this contract to workspace commands. Inventory administration, ballots, background cleanup and imports separately. Explicitly exclude Provenance itself, transient subscription state, internal indexes and bookkeeping. Avoid recursively recording the recording process. Preserve picked, anonymous, verified, imported and delegated identities where known.

### 3. Require positive uploader evidence

**Confirmed.** [Binary.uploader](../src/binary/server.ts) requests up to 20 records, prefers a CREATE coding, then falls back to the first record if it finds none. That fallback lets unrelated attribution influence an authorization decision. The review did not demonstrate an unauthorized operation.

**Proposed.** Require trusted creation evidence for the specific Binary, the expected activity system and code, and an unambiguous author. Handle missing or contradictory evidence by denying the ownership-dependent operation. Check existing imports for missing evidence before rollout. A later deletion record must never grant ownership.

### 4. Define the contributor boundary by version

**Native implementation.** Under the reviewed draft lock, inspect public Provenance targeting exact versions of this page and draft. The target revision and proof must share a committing transaction. The highest consumed draft version and most recent tombstone set an exclusive lower bound. With neither present, consider saves from revision one, including for an imported page. Include only Practitioner authors of the qualifying saves, once per person, alongside the publisher. A later assertion about a prior revision cannot grant credit. A missing or separately imported proof supplies no author. The cumulative page author list serves a different purpose from the agents of a particular publication.

**Original assessment**

**Confirmed.** The publisher finds draft contributors by querying Provenance recorded after the current page's last update. Native publication already checks the exact draft version. The contributor lookup uses a different boundary.

**Risk to test.** A page metadata change during drafting can move that timestamp past an earlier contribution. Discarding and recreating a draft with the same logical ID can leave old contributors in the interval. Equal timestamps and long sessions also deserve coverage.

**Proposed.** Attribute saves from the last published source revision or the most recent discard, whichever is later, through the reviewed draft revision. Define the initial publication and imported-page cases explicitly. Preserve contributions across reconnects. A browser session identifier alone cannot delimit a draft. If the range scan proves expensive, maintain a contributor summary transactionally and check it against the version history.

Keep published source evidence until a retention policy addresses version retrieval, recovery and access after revocation. Measure draft revision and Provenance volume before pruning anything. Also review the raw patch text copied into Provenance by the proxy. A patch can retain removed content, and the current 100,000-character truncation can leave an incomplete document.

## Analytics and security logging

The [activity query](../src/analytics/history.ts) requires source evidence. Readership uses observed anonymous counts alone. Earlier archives remain untouched and are ignored. Rebuild exports before rollout. [Regression tests](../src/analytics/history.test.ts) cover gaps, duplicate publications, inferred steps, attribution and stale downloads.

Any future [AuditEvent](https://hl7.org/fhir/R4/auditevent.html) capture requires a defined consumer, event boundary, retention period, permission model and failure behavior. No capture hook is reserved.

## Regression coverage and follow-up

| Priority | Check | Expected result |
| --- | --- | --- |
| First | Extend [conditional transaction tests](../src/engine/conditional.test.ts) with two actors racing through the proxy on one identifier, including a serialization retry. | One created resource, one CREATE attribution to the actual creator. No credit to a skipped writer. |
| First | Delete, retry, fail a precondition, roll back a bundle and recreate an ID. Include a restricted scope and a delegated actor. | One deletion record per committed deletion, correct prior version and actor, no extra record on failure, no disclosure through history or Provenance search. |
| First | Test missing, conflicting and out-of-order Binary creation evidence, including more than 20 records. | Only the proven uploader can use ownership-dependent actions within their allowed window. |
| Next | Extend the [editor rehearsal](editor-recovery.md) to check contributor identity across reconnects, concurrent saves and a lost response. | Exact source and contributor set, no duplicate publish and no silent loss of edits. |
