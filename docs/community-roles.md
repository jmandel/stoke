# Private rehearsal of community roles

[The migration plan](community-import-plan.md) distinguishes a directory observation, a membership claim and an authorized appointment. This offline rehearsal covers the first two. It reads a frozen SQLite export in one read-only transaction. It creates no identities, access rights, verified appointments, voting seats or logins.

## Replay

Use a private output directory owned by the current user outside the repository. Supply the Practitioner target array of `{id,name}`, the reviewed people packet containing `bindings.json` and `reserved.json`, and the unit review from the same frozen export. The unit inventory version and bindings are checked by `prepareUnits`. Run the separate organization rehearsal for wiki evidence and tracker routes.

```sh
umask 077
mkdir -m 700 "$PRIVATE/role-runs"
bun scripts/community-roles.ts "$PRIVATE/role-runs" "$DB" "$TARGETS" "$PEOPLE" "$UNITS/review.json" first
bun scripts/community-roles.ts "$PRIVATE/role-runs" "$DB" "$TARGETS" "$PEOPLE" "$UNITS/review.json" again
diff -qr "$PRIVATE/role-runs/first" "$PRIVATE/role-runs/again"
bun test src/port/communityRoles.test.ts
```

Each fresh run produces wire-validated `resources.ndjson`, `private-manifest.json` with source keys, held records, snapshot timestamp and SHA-256 digests, and aggregate `summary.json`. Keep **all** outputs private. The query excludes email and phone columns. Even without contact details the manifest, references, reports and relationships remain sensitive. The script has no public export or live import path.

## Evidence and replay semantics

- Directory keys include the affiliate. Leadership has its own namespace. Identical strings across namespaces never establish a match. Reviewed bindings must still match both the observed and target names. A changed reviewed name aborts the run. An unreviewed person or office goes to the private review queue.
- A directory entry yields a snapshot List. Its date is the high-water mark across directory fetches. In this frozen export the latest fetch was a vCard. The date describes the whole snapshot and provides no evidence of when an individual listing was fetched or verified. A company label on a person's listing is text only. Each unambiguous organizational listing gets a provisional Organization scoped to its source key. Conflicting labels on the same key are held. Canonicalizing organizations across issuers still requires review.
- An office requires both the leadership person binding and a reviewed unit path. Its PractitionerRole references the external Practitioner and unit Organization. It preserves the reported title and end month. A missing end stays absent. The snapshot date supplies no start or renewal date.
- IDs use the first 128 bits of SHA-256 over namespaced source keys. An office uses the source primary key of unit path, contact ID and title. Updating its reported end or correcting a person binding preserves the ID. A declaration and each independent term require distinct durable IDs. Never recycle them. The directory has no separate historic term IDs. Compare successive manifests for review before treating a changed title or missing row as a change of office.
- Profiles can use `profileMemberships` with each resource keyed by its relative reference. Include the generated Organizations. Issuers retain display-only references until their canonical organization mapping is reviewed. No resources are marked active or granted authority by this import.

## Optional membership declarations

Pass a private JSON array as the final argument. Use explicit self-reported evidence. An issuer code and name must match the export. Use an exact reviewed source key for each person and exact scoped source ID and label for a member organization. One organizational membership can support many people or none. Each capacity can have its own dates. A period may supply a start, an end or both as calendar dates. Unknown periods are omitted. Disjoint terms fail the rehearsal.

```json
[
  {
    "id": "term-a",
    "affiliate": "int",
    "issuer": "Issuer",
    "individual": true,
    "personKey": "[\"hl7.org/directory/int\",\"example-a\"]",
    "period": { "end": "2025-12-31" }
  },
  {
    "id": "term-b",
    "affiliate": "int",
    "issuer": "Issuer",
    "organizationId": "org-b",
    "organization": "Example Org",
    "period": { "start": "2026-01-01", "end": "2026-12-31" },
    "roles": [
      {
        "id": "capacity-c",
        "personKey": "[\"hl7.org/directory/int\",\"example-a\"]",
        "kind": "representative",
        "period": { "start": "2026-04-01" }
      }
    ]
  }
]
```

Individual claims produce a PractitionerRole. Organizational claims produce an OrganizationAffiliation and linked PractitionerRoles for `representative`, `key-contact` or `voting-representative`. All use the profile preview's self-reported tag and membership vocabulary. A voting representative label is descriptive only.

## Refreshing private profiles

The [Community build](community-build.md) reads `inputs/declarations.json` once for both private profile Bundles and native role records. Each representative gets only their own roles, with the dates of both their appointment and its organizational basis. The public profile omits every self-reported claim. Directory listings and offices stay separate. None of these statements grants a vote or changes an account.

Use the existing reviewed declarations and people ledger. A site build includes the SHA-256 of the declarations file in `manifest.inputs` when present. Migration requires the file. A site-only build without a file is allowed only when no legacy leader record reports membership. A declaration with an unreviewed holder, changed issuer or organization, unsupported fields, or no corresponding profile stops the build. A local profile also requires agreement with any separately reviewed board or leadership key on the same contact. Those keys can block a conflicting join, but they cannot create a person by themselves. Resolve the evidence before rerunning.

To end a term and retain its history, add its end date. Removing a declaration withdraws it from the next snapshot. Use `[]` to withdraw all claims. An old copy in `leaders.json` cannot restore them. These are new offline artifacts. Loading the new snapshot and retiring stale resources on a server is a separate step.

```sh
bun --no-env-file scripts/community-build.ts "$ROOT" reviewed-sites --plan=sites
bun test src/demoProfiles.test.ts src/port/communityRoles.test.ts
```

Use a fresh run name. Rebuild any site baseline created before the declarations digest was recorded before comparing receipts. For a standalone private preview, the final two arguments to `scripts/leader-profiles.ts` are the approved packet's `bindings.json` and the declarations file. Keep `reserved.json` alongside the bindings.

## Frozen rehearsal on 2026-12-14 data

The reviewed people packet and expanded unit review produced 125 person listings, 336 organization listings, 336 provisional Organizations and one office. The 1,424 raw listing rows include duplicate keys. Five conflicting organization keys and 936 person keys were held. Of 255 offices, 63 lacked a reviewed unit and a further 191 lacked a reviewed officer. No membership was inferred.

A separate trial added one explicit profile declaration, producing one OrganizationAffiliation and one linked personal role. Replaying all 27 extra profile bindings in a separate packet raised office coverage to 41. Both the base and expanded trials reproduced byte-for-byte.

An independent review checked wiki and Jira contributions in a relevant unit on multiple dates, original Confluence handles and Connectathon track evidence. Three of the proposed people had competing workspace accounts when whitespace was removed from their names. Hold those three and their five reported offices separately. The remaining 24 proposals plus the baseline reproduced 36 of 255 offices in two byte-identical private runs. The linked personal declaration makes 37 PractitionerRole resources in that trial. Of the remaining offices, 156 lack a settled person and 63 lack a settled unit. The proposals remain private until reconciliation review. Matching a person to a reported office cannot authorize action on an issue.

The [officer replay](community-reconciliation.md#replaying-officer-attributions) exercised 24 tentative links and three holds in an isolated copy of the private reconciliation ledger. Two scans of all 5,815 source observations returned 298 links to 151 Practitioners, three holds and 5,514 open cases. The packets and role files matched byte-for-byte without reapplying the batch. A separate drift trial rejected a repeated batch, preserved attribution across a roster change and withheld one affected link on a simulated source or target rename. Restoring the frozen inputs restored all 298 links. This rehearsal leaves the original ledger and serving data unchanged.

## R87 follow-up on the three competing profiles

The first replay held three officers with more than one plausible profile. The independent review found the original account keys in explicit chair lists on four home pages. The coordinator checked the source roster, the position of each key in the list, handles, versions and competing accounts. A separate private ledger attributes these offices to the supported accounts. It does not merge their alternatives or grant login, chair or voting rights.

Both full replays returned 301 links to 154 Practitioners and 5,514 unresolved observations. The resulting files matched each other and the earlier 41-office trial byte for byte. Of 255 office observations, 151 still lack a reviewed officer and 63 lack a reviewed unit. The private output also contains one representative declaration, one organization affiliation, 461 listings and 336 organizations. Keep these attribution decisions separate from authority provisioning. Recheck them against changed sources before adopting them.

## R91 · One profile from multiple sources

For the minutes example the imported creator and editor keys resolved through the reviewed identity overlay to one Practitioner. An offline test used the actual event keys, a synthetic page body and local response fixtures. It verified a portrait, a board office, a co-chair office and organizational membership on the same profile. All 154 reviewed board, directory and leadership identities agreed with the earlier preview mapping. This is evidence for the proposed bindings. It makes no account changes.

The [profile display](../client/profileRoles.ts) coalesces an imported office and a committee roster entry only for a unique organization, matching title and ending month and unambiguous HL7 committee source. It keeps the scoped dates and home link with the source attribution. Ambiguous entries stay separate. The exercise over 198 previews combined 28 duplicate office cards on 25 profiles. All 39 scoped offices were retained. This matching rule only affects presentation. It confers no appointment or editing rights.

## R92 · Native profile and directory reads

A profile can now show three distinct facts from FHIR. The [profile reader](../client/profileRoles.ts) requests the visible PractitionerRoles for one person and includes their Organizations. A directory office links to a home through the unit reference. A self-reported capacity at a member organization also requires the referenced OrganizationAffiliation, the matching participating Organization and overlapping periods. The reader requests those bases only when present, in groups of up to 50 IDs. An individual membership has its own issuer. A denied basis hides the dependent claim while preserving other readable offices and individual claims. The [regression tests](../client/profileRoles.test.ts) cover these cases.

A separate List search looks up the person by item reference. Only current snapshots from the directory with a live entry for that person supply listing labels. A listing represents the directory’s observation. It does not confer membership or a voting seat. The private R89 input has 125 person listings, 115 with organization labels. Just one has a separate declaration. Preserve the 114 other labels as listings. The controlled preview still supplies the board portrait and board role. R131 switched declared memberships to one source per workspace as described below.

### Reproduce the private profile journey

Use the [snapshot procedure](community-full-rehearsal.md#r91--imported-issue-journey) with a local test folder outside source control.

```sh
bash scripts/engine-check.sh --community-snapshot --browser --profile "$fixture" \
  "$heads" "$conversion_dir" "$unit_review_dir" "$approved_conversion_sha256"
```

The [fixture loader](../scripts/engine-snapshot-profile.ts) expects a manifest with actor and subject Practitioner IDs, expected title and affiliation strings, canonical minutes path, home key and unit reference. The fixture contains a names-only directory under `directory/`, an authorized profile preview under `profiles/` and `resources.ndjson`. The latter includes the viewer, author, original Composition and reported office. Optionally include a List and the three linked organizational membership records. Every directory or capacity resource goes into a dedicated test scope, with a synthetic permission for the viewer. The browser simulates the private host on loopback. The test requires an existing administrator in the source Group. It leaves the original author inactive.

The coordinator ran the [browser check](../scripts/engine-community-snapshot.cjs) on the imported 1,203-head sample plus those records. At widths of 1,366 and 390 CSS pixels, it followed minutes → byline → portrait and roles → home → assigned issue and Back through the same pages. Four cases passed with preview-only membership, FHIR-only membership, a FHIR List alongside membership and a List alone. The last showed a directory listing without a membership heading. The assignment checks and independent anonymous denials also passed. This covers a single reviewed person with one real imported page. Repeat across more people and offices before general adoption.

## R127 · Concurrent representation

A person can report individual membership and simultaneous roles at multiple member organizations. [Profile assembly](../client/profileRoles.ts) reads PractitionerRole and the referenced membership basis under the current caller. When an OrganizationAffiliation identifies its issuer by Organization reference, the profile resolves the issuer through an authorized local search. A missing, conflicting or inaccessible record cannot be replaced by a display label. Display-only issuers remain supported for existing declarations.

Ending an organizational membership ends its associated representation. Ending just the key contact role preserves a separate voting representative term. The [membership rules](../src/profileMembership.ts) describe evidence for display. Ballot registration and policy grants have their own authority checks.

The [PostgreSQL journey](../src/engine/service/membership.test.ts) checked simultaneous roles, ending relationships independently, historical versions, restricted parties and absence of implicit rights with 39 assertions. The separate FHIR reads can span concurrent revisions. This local change does not alter a live directory or issue any permission.

## R130 · Record, correct or end a reported representative term

The native mixed workspace exposes an [instance operation](../src/engine/service/membership.ts) to a signed-in membership steward. Check `GET /fhir/metadata` in that session. The trusted host verifies the GitHub subject against `STOKE_IDENTITY_BINDINGS`. The actor must be a current direct member of the protected authority Group `stoke-membership-stewards` and independently able to read the private membership. No roster is provisioned by default. The identity picker, delegated tokens and ordinary account stewardship confer no access to this operation. The rehearsal uses the trusted writer connection. The restricted workflow-only database role has no new grants.

Read the selected self-reported OrganizationAffiliation, verify its issuer, participating organization and period, and check the holder's existing PractitionerRoles. Use the membership ETag as `If-Match`. Supply a fresh `Idempotency-Key` per action. The reason appears in Provenance to the same audience as the membership. Keep it brief and omit private correspondence.

### Record

The following synthetic request records one key contact. To report a simultaneous voting role, send a second request with capacity `voting-representative` and its own key and dates. A third supported capacity is `representative`. Each record describes a claim and grants no access or ballot rights.

```http
POST /fhir/OrganizationAffiliation/a/$representative
Content-Type: application/fhir+json
If-Match: W/"1"
Idempotency-Key: example-key-a

{
  "resourceType": "Parameters",
  "parameter": [
    { "name": "action", "valueCode": "record" },
    { "name": "practitioner", "valueReference": { "reference": "Practitioner/holder" } },
    { "name": "capacity", "valueCode": "key-contact" },
    { "name": "period", "valuePeriod": { "start": "2000-01-01" } },
    { "name": "reason", "valueString": "Reported by the holder" }
  ]
}
```

### Correct or end

Record returns 201 and the new PractitionerRole. A correction or end returns 200 with its next version. To correct capacity or dates, change the first example's action to `correct`, add a `role` reference to the reviewed version as below and supply the complete corrected capacity and period. Use full calendar dates, including a start day for record and correct. The term must overlap the membership. Its effective dates on the profile are limited to that overlap.

To end a single role, use its last inclusive day. In the example the role was corrected once, so the steward has reviewed version 2. Substitute the actual role reference and current version. Ending preserves the previous start and capacity, including an unknown start on an imported role. Use a correction to extend an existing end date.

```http
POST /fhir/OrganizationAffiliation/a/$representative
Content-Type: application/fhir+json
If-Match: W/"1"
Idempotency-Key: example-end-a

{
  "resourceType": "Parameters",
  "parameter": [
    { "name": "action", "valueCode": "end" },
    { "name": "practitioner", "valueReference": { "reference": "Practitioner/holder" } },
    { "name": "role", "valueReference": { "reference": "PractitionerRole/role-a/_history/2" } },
    { "name": "end", "valueDate": "2001-10-10" },
    { "name": "reason", "valueString": "Reported by the holder" }
  ]
}
```

A lost response can be retried with the same headers and identical body. Reusing a key with changed input or duplicating an existing term returns 409. A stale version returns 412. Review both current resources before issuing a different action. Check the returned role, its history and the holder's profile. The operation keeps the holder, organization and basis fixed, and preserves the other simultaneous terms. It cannot edit verified appointments, individual claims or the membership itself.

Run `bash scripts/engine-check.sh --focus src/engine/service/membership.test.ts` for the [isolated PostgreSQL checks](../src/engine/service/membership.test.ts).

## R131 · Find reported roles in Community

Open **Community → People** and choose **Key contacts**, **Voting representatives**, **Members through an organization** or **All representatives**. Choose current, upcoming, former or inactive, or all periods. For example, `/community?capacity=key-contact&when=past` finds former and inactive key contacts. The search and dates apply to the same term. Open a profile to see all visible terms and use Back to return to those results.

The [People filter](../client/Directory.tsx) loads roles on demand with one paginated, scoped PractitionerRole search including organizations. It resolves membership bases and missing issuers in batches of up to 50 IDs, using the [same checks as profiles](../client/profileRoles.ts). It joins workspace people by Practitioner ID. It requests no contact fields. Each term shows the member organization, role, issuer and effective dates. An undated report appears under current reports with dates marked as unavailable. The separate HL7 members and Leadership filters continue to reflect directory listings.

The native workspace with profile role reads enabled needs the imported PractitionerRole, OrganizationAffiliation and participating Organization for a holder to appear. A referenced issuer must also be visible. Snapshot role IDs cannot identify a corrected native record. In this mode a pending, denied, empty or failed native read leaves self-reported claims absent. An available preview can still supply independent listings, portraits and leadership. Snapshot-only workspaces retain their existing declarations.

Run the synthetic component checks from the workspace root with Bun, Node, Playwright Core and Chromium installed. Set `CHROMIUM` for a browser outside `/usr/bin/chromium`.

```sh
bun test client/communityDirectory.test.ts client/profileRoles.test.ts client/profileDetails.test.ts client/ProfileContacts.test.tsx
node scripts/community-representation-browser.cjs
```

The [browser check](../scripts/community-representation-browser.cjs) mounts the real People and profile screens with intercepted FHIR responses. It exercises simultaneous, upcoming and former terms at 390 and 1,366 pixels, filter restoration, a signed session without a picker selection, stale preview data and the static-only fallback. Use the PostgreSQL checks above to verify authorization and persistence independently.
