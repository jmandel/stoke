# Preview units, homes and tracker assignments

This [migration rehearsal](community-migration.md) tests the [import plan](community-import-plan.md) against a single frozen community export. It runs offline, opens SQLite read-only and produces a private packet. No Stoke service, privileges, assignments or existing resources change. Use the [FHIR contracts](community-engine-plan.md#single-source-for-each-relationship) for any later application writes.

## Generate a packet

Use a private directory owned by the operator with no group or other access, outside the repository. Choose a new run name each time. Both commands print aggregate counts only.

```sh
bun scripts/community-organizations.ts "$PRIVATE" "$COMMUNITY_DB" initial
bun scripts/community-organizations.ts "$PRIVATE" "$COMMUNITY_DB" mapped "$UNIT_REVIEW"
```

[The scanner](../scripts/community-organizations.ts) reads directory paths and names, current included global wiki spaces with pages and no exclusion reason, and the seven mirrored Jira projects in one transaction. It uses [Jira selection](../src/port/jiraExport.ts), including the restricted table, flattened and raw vetoes. It accepts a Jira issue ID only for a unique correspondence between key and ID from raw search records with the same modification time. Review missing and conflicting identities. A wiki candidate says nothing about publication rights, current workspace presence or existing home claims.

| Packet file | Contents |
| --- | --- |
| `inventory.json` | Versioned unit, space, code, kind and tracker inventory. Directory candidates use normalized names. Wiki candidates for codes require the expected key and name in [the legacy mapping](../src/workgroups.ts). |
| `routeCounts.json` | Number of selected issues per tracker and recognized single code. Use these counts to prioritize review. |
| `units.json` | Reviewed Organization resources, proposed Group home extensions and outstanding directory paths. |
| `issues.ndjson` | One row per selected Jira key, with raw assignment values, current source ID when known, revision, proposed Task reference, tracker extension, review status and optional responsible-unit extension. |
| `review.json` | Copy of the supplied review when present. |
| `summary.json` | Final receipt and aggregate counts. Ignore a directory lacking this file. |

Store the entire packet as protected evidence. The Group and Task entries show proposed extensions against expected mirror IDs. They are incomplete for FHIR writes. Reconcile each against the original resource and version, approved aliases, tracker policy and local changes before applying anything. Do not infer deletion from a missing extension or generate a link to the assigned unit’s home.

## Review a mapping

The optional review is a complete proposal. Supply the exact inventory version, a reviewer and a reason. Each unit has a reserved stable Organization ID, name, kind and explicit array of allowed tracker/code pairs. Use a directory path and existing space key exactly as exported when applicable. A parent names another reviewed Organization ID. A unit missing from the directory can still be proposed with independent evidence. This synthetic example shows the format.

```json
{
  "version": "copy the inventory version here",
  "reviewer": "example-steward",
  "reason": "Example only. Replace with references to the unit register and tracker decisions.",
  "units": [
    {
      "id": "u17",
      "name": "Patient Care",
      "kind": "workgroup",
      "path": "/example/pc",
      "home": "PC",
      "routes": [{"tracker": "FHIR", "code": "pc"}]
    }
  ]
}
```

[Validation](../src/port/communityOrganizations.ts) rejects duplicate IDs, reused directory paths, conflicting tracker/code pairs, unrecognized kinds or codes, cycles and missing parents. Workgroups and accelerators require a home. One space cannot be home to two units. Other units can receive assignments without a home. A standalone project needs no unit. Reusing the review on changed directory or space evidence requires a fresh review. The inventory version does not cover issue revisions.

Only a recognized single code, a confirmed issue ID and a matching reviewed tracker route produce an assignment. Missing values are unassigned. Hold multiple or unknown values, the `director` title, unresolved identities, pending codes and codes approved only on another tracker. [Synthetic tests](../src/port/communityOrganizations.test.ts) cover these cases and repeatability.

### Pin supporting wiki pages

A merger can leave the same space key, title and Jira code in place. For a review based on page evidence, include a top-level `sources` array in the private proposal. Copy the following fields for each reviewed home and supporting page. Use the page ID as a string, version as a number and `isHome` as a JSON boolean. This read-only query returns the evidence for one page.

```sql
select s.space_key as space, cast(p.id as text) as page, p.version_number as version,
       p.content_hash as hash, p.id=s.homepage_id as isHome
from pages p join spaces s on s.space_key=p.space_key
where p.id=? and p.is_deleted=0
  and s.space_type='global' and s.space_status='current'
  and s.default_included=1 and s.excluded_reason is null and s.page_count>0
```

The scanner checks the page ID, space, current home relationship, version, hash, deletion and inclusion in the same transaction as the issue scan. A mismatch or missing home stops that run before it emits a packet. Recheck changed pages against the prior review. Preserve the unit IDs and unchanged decisions, including explicit tracker scopes. Old proposals without `sources` can still reproduce the first rehearsal and lack this additional evidence check. Keep the approved proposal outside the source repository with the private import registry.

## December 15 rehearsal

The local export yielded 46 directory units and 152 current included global spaces with pages. Of 44 Jira codes, 30 matched normalized directory names and 38 matched expected wiki keys and names. The broader private wiki inventory produced home candidates for 54,481 issues. This differs from the [older public clone](community-model.md#migration-evidence), whose imported spaces and issue revisions differ. Without a review the preview produced zero Organization resources and zero assignment references.

For a second packet, compare each proposed unit's single directory entry with its wiki key and title, the [reviewed workgroup list](../scripts/public-spaces.ts) and the distinct tracker/code pairs in the first packet. Reserve an opaque UUID per proposed unit and keep those IDs in the private review. Here the OO directory title spelled out “and” where the wiki and Jira used “&”. Each selected directory entry matched one space. Restrict the proposal to the four observed pairs below.

| Proposed workgroup | Home | Code | FHIR issues | CDA issues |
| --- | --- | --- | ---: | ---: |
| FHIR Infrastructure | FHIRI | `fhir-i` | 9,863 | 0 |
| Orders & Observations | OO | `oo` | 3,984 | 0 |
| Patient Care | PC | `pc` | 3,636 | 76 |

The reviewed packet contained three Organization resources, three Group home extensions and 17,559 proposed Task assignments. Of the remaining issues, 106,412 had no group, 37,269 required route review and 15 carried the title “HL7 Director”. All 161,255 issue keys and raw IDs were unique. Recomputing each line from the first packet using the three-unit proposal reproduced every reviewed line exactly. All home and assignment references resolved to one of the three Organizations.

These are offline mapping proposals based on institutional names, existing mappings and observed routing. The workgroup list alone cannot confirm authority to act. A separate synthetic run allowing Patient Care on FHIR only held all 76 CDA assignments to that group.

### Expanded review

A second pass checked home pages against the wiki’s **HL7 Work Groups & Projects** index (page 4489802), the directory and legacy codes. Conflicts went to review, even for an exact title match. The private overlay retains the original three UUIDs and pins 54 home pages and four supporting pages. It proposes 39 of the 46 directory bindings. Fifteen additional bodies have direct wiki evidence without a directory path.

| Kind | Proposed homes |
| --- | --- |
| 35 workgroups | ARD, ATT, BRR, CDS, CGP, CGW, CIC, CIMI, CONF, CQIWC, EHR, FHIRI, FM, HAAUCOREWG, HAAUEREQWG, HAFWG, HATXWG, HAV2WG, HCD, HSS, IMIN, INM, ITS, LHS, MH, OO, PA, PC, PE, PHAR, PHWG, SD, SEC, SOA, VOC |
| 8 committees | FCPCC, HAAFCC, HAGOC, HATSC, PAC, TA, TSC, USR |
| 4 management groups | CDA, FMG, TSMG, V2MG |
| 6 accelerators | COD, DPFAH, DVP, FAST, GRAV, VA |
| 1 region | HEU |

The US Realm home (35720157) identifies the steering committee, distinct from the program management space. The Terminology Authority home (6001782) identifies a subcommittee. The TSC draft charter (200149698) explicitly gives the previous name Services Oriented Architecture. The SOA home (16646384) and directory path corroborate the renamed unit. The Australian FHIR home (184912409) distinguishes AU Core and eRequesting as separate work groups. The work group index, accelerator program page (82904233), HL7 home (524292) and individual home pages support the six accelerator candidates. No accelerator acquired a tracker route. These sources establish a proposal for identity only.

The 37 routed units have 47 explicit tracker and code combinations. Across all 161,255 selected keys, 53,974 received shadow assignments (51,806 FHIR and 2,168 CDA), including 36,415 additions. The original 17,559 assignments stayed unchanged. Recomputing all issue rows from the earlier packet reproduced the new NDJSON byte for byte. A second scan of the source database reproduced all six files identically. Every assignment points at one of the 54 Organizations. The other 106,412 issues without a group kept their existing trackers, including 650 FHIR and 45 CDA.

| Remaining FHIR code | Issues | Reason to hold |
| --- | ---: | --- |
| `mnm` | 475 | MnM home 42991962 reports merger into FHIR Infrastructure |
| `cbcc` | 319 | CBCP home 31690466 reports merger into Security |
| `pubs` | 9 | PUB home 5996924 reports merger into Electronic Services and Tooling |
| `hsi`, `templates`, `fgb` | 38, 12, 1 | No confirmed current unit and routing decision |
| `director` | 15 | Title only |

The first six codes total 854 unresolved assignments. Do not silently transfer historical work to a successor. Check the applicable periods and disposition of open issues with the relevant stewards. The seven directory paths awaiting review cover awards, business process management, education, publishing and tooling, governance and operations, international council, and nominations. Their possible homes are absent, archived, or carry a different identity or kind. Other spaces remain independent until reviewed. For example, the Helios home reports a pause in activity, so this pass leaves its lifecycle for review.

## A unit whose home is missing from the public snapshot

The organization and the contents of its home can have different audiences. To propose a home from the frozen space inventory, supply a reviewed unit’s `home` key, a [pinned home page](#pin-supporting-wiki-pages) in `sources` and a decision like this one.

```json
"newHome": {
  "scope": "restricted",
  "organization": "public",
  "reason": "The unit is already identified in public tracker records. Its space was absent from the public export."
}
```

Choose `"restricted"` for the organization if its own identity must remain private. The proposed Group always uses the dedicated `home-<unit id>` scope. It carries the source name, space key, URL and home link. It has no members, grants or pages. A conflicting Group ID or key stops conversion. These new records supply no evidence about historical Jira routing. Public Tasks may reference a public unit without exposing its home. Tasks that would identify a restricted unit stay on hold.

## Limits

This rehearsal trusts the operator’s review file. It cannot certify a reviewer, provision a new home, reconcile renamed or recycled keys across snapshots, validate the existing protected workspace, or infer effective dates. It only models the current export. Newly restricted aliases, later revocations, native Tasks, past versions, permission comparisons and the final publication checks remain part of the migration. No inferred candidate qualifies as an appointment or a grant.

### Preserve former routing on closed feedback

An old tracker option can identify a former group or a title without identifying anyone who can act now. For a reviewed closed issue, keep that option on the original, readable FHIR revision. The new revision has no responsible unit. The assignee, disposition, dates, tracker and visibility stay unchanged. A future transfer requires the ordinary tracker policy. A merger date does not authorize a transfer.

The optional `historyOnly` section goes in the same private unit review used by [the shared build](community-build.md). Use the actual source key, numeric ID as a string, unmodified update stamp, literal option code and lowercase SHA-256 of the exact exported Task body string. This example uses a dummy digest.

```json
{
  "historyOnly": {
    "reviewer": "Example reviewer",
    "reason": "The closed issue records a former title. No current unit was designated.",
    "issues": [
      {
        "key": "FHIR-123",
        "jiraId": "987",
        "updated": "2021-01-01T00:00:00.000+0000",
        "code": "director",
        "headSHA256": "0000000000000000000000000000000000000000000000000000000000000000"
      }
    ]
  }
}
```

Use a new private input tree for a revised review. Keep existing units, IDs and source witnesses. Regenerate the packet with `community-organizations.ts` and use it as `inputs/units` for `--plan=reconcile`. The source inventory still reports the original title or unresolved code. [Placement](../src/port/communityResources.ts) evaluates each decision against the actual head. Never reuse a digest after changing the source. Do not make this decision for a whole group by default.

The check applies to original version 1 FHIR feedback with a recorded end and a [consistent disposition](../src/workflow/hl7.ts) of Published, Duplicate or Resolved – No Change. Applied can still need publication. Conflicting routes or duplicate approvals invalidate the review. A changed body, source revision or status holds the individual Task. Existing identifier, scope, tracker and import checks still apply. The [release check](../scripts/engine-community-snapshot.ts) reads both versions as a permitted and an unpermitted reader and checks current search results.

### Reviewing an atypical final status

For a Published or Duplicate issue with an inconsistent or missing resolution, a reviewer can supply an additional `finalStatus` object on the individual `historyOnly.issues[]` decision. Use the exact same source revision as the Task. Both the ordinary review and the exception are private inputs.

| Field | Evidence |
| --- | --- |
| `reviewer`, `reason` | Who verified closure and why this issue can lose its obsolete placement. Record what the later revision changed if there is one. |
| `state`, `resolution` | `published` or `duplicate` and the actual normalized resolution code. Use explicit JSON null only for a Duplicate without a resolution. |
| `version` | Reviewed Task version 1 or 2. The existing `headSHA256` still covers the exact wire body at that version. |
| `rawSHA256`, `docSHA256` | SHA-256 over UTF-8 `JSON.stringify` of the individual parsed raw search issue and parsed flattened issue, respectively. Preserve property order. |

The [source check](../scripts/community-organizations.ts) applies the ordinary restriction and identity checks before comparing both digests, matching complete change histories, the final status change, the current Done category, the resolution and the workgroup. A stale or contradictory source invalidates the packet. The converter separately checks the Task against the reviewed decision. A changed Task stays on hold. A missing resolution stays missing. Never construct a duplicate link from a past change event. The exception grants no workflow permissions and leaves ordinary closure rules intact.

A second-version decision requires authenticated history for the placement rehearsal. Use the [reconciled run](community-full-rehearsal.md#replaying-a-reconciled-snapshot) to load it automatically. A later assignment, reopening or new version requires new review.

### Review individual unresolved assignments

Generate the private [routing inventory](../scripts/community-route-review.ts) from a reconciled run and its matching intake. Use a new file in a private directory outside the repository.

```sh
bun --no-env-file scripts/community-route-review.ts "$run" "$manifest_sha256" \
  "$intake" "$intake_sha256" "$private/inventory.json"
```

The inventory supplies evidence only. For a confirmed assignment, add an `issueRoutes` entry in the private unit review with the exact Task and source pins, state and resolution, plus the destination unit, its review digest, reviewer, reason and decision reference. See [IssueRoute](../src/port/communityOrganizations.ts). The reviewer must verify authority for that decision independently. The converter checks the FHIR route and public home eligibility, rejects stale or contradictory evidence and preserves the assignee and disposition. Never infer a successor from a label or treat Applied as Published.

R126 reproduced 62 unresolved placements on the combined R121 source. Of those, 46 Applied items still lack a Published transition, six active assignments use old codes and ten use titles. There are 37 possible FHIR destinations. No assignment was approved. FHIR-60148 remains a separate attachment hold pending the original 20,524 bytes of file 27812 from event 3193840 and verification of its audience.

## R129 · Reviewing successor responsibility

[Route evidence](../scripts/community-route-evidence.ts) compares a private inventory against an independently reviewed evidence file. Supply the inventory, existing review, evidence, its SHA-256 digest and a fresh private output path. The report is a list for adjudication. It cannot change a Task or grant authority. A steward still has to review the individual cases and produce versioned `issueRoutes` for the [shared conversion](community-full-rehearsal.md).

The joint Security meeting (page 403870620 v30, motion 2) accepted stewardship of Consent and associated implementation guides by 12–0–1. The TSC recorded the merger approval (441127911 v2) by 9–0–1. Subsequent Security minutes confirmed continued work. The offline proposal covers 21 issues whose only related artifact is the core Consent resource and 25 issues specific to the Consent Management guide. In the corresponding cohorts of 41 and 93 recorded transfers, each went to Security and still had that assignment. Five transfers outside these cohorts later moved elsewhere. A general replacement for the old group code would lose this distinction.

Ten assignments refer to an office, five to Publishing and one to an ambiguous core module. These 16 need individual evidence. The separate missing attachment is still a hold. An assignee, a name in minutes or a mention of Consent in a resolution is insufficient for assigning decision authority.

## Create a new public workgroup or accelerator with its official home

In a mixed native rehearsal, a signed unit steward can use the [FHIR operation](../src/engine/service/unitHome.ts) to create two new public resources together. Use **Create space** in Space administration for a standalone workspace. Review existing organizations and homes first. A name alone cannot establish whether two organizations are the same.

The operation has no default grant. The operator must enable GitHub sign-in, supply a private `STOKE_IDENTITY_BINDINGS` mapping from the active public Practitioner’s bare ID to the verified numeric GitHub subject and provision `Group/stoke-unit-stewards` in the private `authority` scope. This active, actual practitioner Group names each authorized Practitioner directly in `member.entity.reference`. Inactive or expired memberships cannot act. The [isolated fixture](../src/engine/service/unitHome.test.ts) shows the initial records. Space administration, identity stewardship, the account picker and agent credentials confer no unit stewardship.

Use the steward’s signed session to read `GET /fhir/metadata`. Look for `create-with-home` under Organization and read its contained OperationDefinition. Send `POST /fhir/Organization/$create-with-home` with `Content-Type: application/fhir+json` and a fresh `Idempotency-Key`. Example body for a synthetic workgroup follows.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    { "name": "kind", "valueCode": "workgroup" },
    { "name": "name", "valueString": "Example planning group" },
    { "name": "spaceKey", "valueString": "EX-PLAN" },
    { "name": "audience", "valueCode": "public" },
    { "name": "reason", "valueString": "Approved as a new public workgroup for this rehearsal" }
  ]
}
```

Use `accelerator` for the other supported kind. Choose a name of at most 120 characters and an unused space key of 2–24 uppercase letters, digits or hyphens starting with a letter. Existing private space keys also block creation. The server assigns both IDs and returns Parameters with versioned `unit` and `home` references. Read both and check `GET /fhir/Group?home-unit=Organization/<id>` with the new bare Organization ID. The home takes the unit name and starts without trackers or members. One private Provenance records the actor, reason and both versions. No appointment, tracker eligibility, permission or historical route is created.

After a lost response retry the identical body and key under the same account. A different body with the same key or a competing claim on the space key returns 409. Revocation also blocks replay. The receipt is withheld if the home has since become restricted. Operators manage eligible empty homes through the existing space visibility controls. Restricting a home leaves the Organization public. This command cannot adopt or transfer an existing home, create a restricted unit or reconcile aliases from earlier snapshots.

Run the isolated creation, refusal, rollback, contention and visibility checks with `bash scripts/engine-check.sh --focus src/engine/service/unitHome.test.ts src/engine/access/admin.test.ts`.

### Verify both steward operations in the runtime archive

From a checkout with dependencies installed and local Docker images `postgres:16-alpine` and `oven/bun:1.4.4-alpine`, run `bash scripts/engine-release-admin.sh`. The [runner](../scripts/engine-release-admin.sh) builds the same native preview tar as `engine-release.sh`, prints its SHA-256 and starts the packaged entry point with a disposable PostgreSQL database. The containers share a network with no external interface. The checkout supplies read-only dependencies and [test code](../scripts/engine-release-admin.ts). No external login, site configuration or production records are needed.

The check reuses the contacts browser test’s synthetic signed session. It installs both steward rosters and a separate read policy for one private [organizational membership](community-roles.md#r130--record-correct-or-end-a-reported-representative-term). It verifies both OperationDefinitions and rejects anonymous, picker and older sessions without a provider subject. It reads the new unit and home anonymously, records, corrects and ends a representative term, checks all three revisions and tests stale versions and retries. Public searches omit the private roles and proofs. This exercises the packaged HTTP routes. It does not exercise provider sign-in, public deployment or a steward user interface.

The package check now uses both client readers over HTTP after each change. A holder sees the recorded key contact, the correction to member and the ended period through both their profile and the Community search. The anonymous reader sees neither private view. The separate Chromium test exercises rendering with synthetic responses.
