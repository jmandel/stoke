# Community resource rehearsal

This step joins the [unit review](../scripts/community-organizations.ts) to actual FHIR heads for the [migration](community-migration.md). It generates **private proposals only**. The reviewer’s mappings in the R84 packet are provisional. Neither a match nor a proposed active Organization grants a role, establishes an official appointment or approves publication.

## Shadow contract 0.1.0

[The Community vocabulary](../src/model.ts) and [draft differentials](../src/community/contract.ts) describe three resource profiles and three new reference extensions for FHIR R4. They reuse the live tracker extension. All six drafts are experimental. The definitions collector includes the three extensions to resolve search canonicals. The three resource profiles remain offline. Each proposal records the contract version outside the resource body. This preserves source metadata and avoids publishing a draft profile claim.

| Resource | Placement checks |
| --- | --- |
| Task | One tracker Basic, zero or one responsible Organization, zero or one assignee Practitioner. A Task without responsibility can represent triage. Tracker policy must separately allow that state. |
| Group | A practitioner space may have one official home-unit reference to an Organization. Standalone spaces may omit it. A proposed home must match the exact Organization staged for it. |
| Related-space Basic | One Task subject and one Group reference. The link occupies its own protected resource. |

[The checker](../src/engine/validation/community.ts) validates base R4 structure, local unversioned literal references and matching target types. It rejects duplicate placement extensions, a legacy issue-space owner, a group identifier, a workgroup or responsible-unit custom field or index, and incompatible profile claims. It preserves ordinary issue fields, including the key, description, priority, state and type. A rejected candidate stays in the private review queue.

These checks concern individual resources. Verifying that an Organization is eligible, that a Basic really is the selected tracker, that an official home is unique across resources and that a viewer can access both endpoints requires additional checks. The offline join verifies the supplied mappings and public heads only.

## What passed on R83

A bounded public snapshot contained 49 Groups, 9 tracker candidates, 2 Organizations and 1,143 Jira Tasks. The sample used two lexical ID ranges in FHIR and CDA. It tests conversion and cannot estimate coverage across the deployment.

| Public rehearsal | Proposed | Held for review |
| --- | ---: | ---: |
| Organization and corresponding home Group pairs | 35 | 19 homes absent from the snapshot |
| Tasks | 1,064 | 65 unresolved source routes and 14 missing a verified unit |

Two runs reproduced the earlier packet including 161,255 issue dispositions and yielded identical output hashes. All 1,064 proposed Tasks in this sample were assigned. Independent comparison of the decoded before and after resources found only the expected extension changes. Seven retained individual assignees and two retained version 2 as their input precondition. Rechecking the saved inputs with the draft contract retained all 1,134 candidate FHIR bodies byte for byte and all 98 holds. Synthetic tests also cover triage with no responsible unit.

## Reproduce privately

Use a protected directory outside the checkout and a read-only, isolated clone. Export one consistent snapshot through the public reader. The input format is one JSON envelope per line with the original revision body as a **string**, preserving decimal precision. Include all public Groups, Organizations and trackers even for a small Task slice. The SQL below reproduces the bounded R83 selection. Deliver unaligned, tuples-only output to the private file without displaying it.

```sql
begin isolation level repeatable read read only;
set local role engine_reader;
set local engine.access = '{"actor":"anonymous","epoch":"public","scopes":["public"]}';
select json_build_object('key',r.key,'version',r.current_version,'scope',v.scope,'body',v.body)
from resource r join revision v on v.key=r.key and v.version=r.current_version
where not r.deleted and v.scope='public' and
  (r.kind in ('Organization','Group') or r.key like 'Basic/tracker-%'
    or r.key between 'Task/jira-fhir-10000' and 'Task/jira-fhir-11250'
    or r.key between 'Task/jira-cda-1000' and 'Task/jira-cda-1300')
order by r.key;
rollback;
```

```sh
umask 077
bun scripts/community-resources.ts "$PRIVATE_ROOT" "$FROZEN_EXPORT/community.db" \
  "$REVIEW_PACKET" "$PRIVATE_ROOT/heads.ndjson" rehearsal
bun test src/port/communityResources.test.ts src/port/communityOrganizations.test.ts src/engine/validation/community.test.ts
```

The CLI rebuilds the reviewed packet from the read-only SQLite export. It checks cited wiki versions and hashes, recalculates the source inventory, and requires byte agreement with the prior review, units, inventory, issue rows and summary. Use a fresh output name for each run. Keep every file private, including conflicts and receipts.

* `inputs.ndjson` pins every dependency to its key, scope, version and original body hash.
* `proposals.ndjson` carries candidate FHIR bodies. Replacements retain source metadata as a comparison baseline. The sidecar preserves the old extensions, numeric Jira ID and original receipt. No new historical versions are fabricated.
* `conflicts.ndjson` accounts for withheld units and Tasks. The run rejects malformed snapshots and nonpublic scopes. Absent homes and conflicting assignments leave the original resources intact.
* `outside-snapshot.ndjson` lists reviewed source subjects with no corresponding Task in the input. See the [full public rehearsal](community-full-rehearsal.md) for the distinction between missing subjects and unmapped input Tasks.
* `summary.json` records aggregate counts and hashes of packet inputs and outputs. Only aggregate counts and purpose go to stdout.

## Boundaries

* The converter checks public visibility evidence for every proposed unit through an exact public home, even for kinds that can eventually exist independently. It checks space and tracker identities, legacy routing, the imported workgroup label and token, and the exact completed Jira v4 stamp. It uses the source stamp for freshness because workflow timestamps can differ. A current Stoke field that diverges goes to review.
* The sole assignment is a reference to the reviewed Organization. Empty source assignments need an exact Jira fallback. The tool never infers a project link, changes the tracker, rewrites an assignee or removes the Group's existing tracker shortcuts. Historical resources remain untouched.
* Legacy Tasks have the source key, URL and timestamp. They lack the immutable numeric Jira ID. The packet supplies that ID, but the join alone cannot prove continuity through recycled keys. Check older protected crosswalks and migration history before promoting decisions.
* This bounded rehearsal validates base R4 structure and the draft placement rules. It cannot establish global uniqueness across hidden resources, inspect closed history, certify eligibility, or authorize any public-to-private relationship. A production migration still needs approved profiles and mappings, all-scope collision and policy checks, fresh version checks at commit, a protected identity registry and the [release gates](community-engine-plan.md#verification). Never submit proposal files directly to the FHIR endpoint.

## Protected FHIR round trip on PostgreSQL 16

Run `bash scripts/engine-check.sh --focus src/engine/generations/community.test.ts` for a [synthetic integration test](../src/engine/generations/community.test.ts). The harness creates and removes a disposable PostgreSQL container. The test passes synthetic public heads through the converter, creates resources using trusted transaction Bundles and reads FHIR responses through the scoped HTTP handler. Only the fixture opts into the draft validator through the writer’s required-check hook, which sees the serialized candidate revision. Readback checks apply the same rules to old and current versions. It constructs a separate restricted tracker and issue to exercise access checks. The public-only converter never consumes private inputs.

Both Tasks move from Patient Care to Orders & Observations. Both revisions preserve the tracker and individual assignee. Each public home points to its own Organization. The private project's link to the public Task lives on a separate Basic in the project scope. Neither Task revision mentions the private project. The test repeats its reads after a generation rebuild.

| Check | Observed boundary |
| --- | --- |
| Visibility | The reader with both grants can see the protected Task and project link. The assignee lacks those grants and gets 404 on current, version and history reads and zero matches by ID. Owner search with tracker and owner include respects the same restriction. |
| Placement search | Generation 15 advertises `Task?responsible-unit=Organization/oo`, `Group?home-unit=Organization/oo` and `Basic?related-space=Group/private-project`. The scoped reader checks direct matches, counts, forward and reverse chains, and includes before and after the rebuild. A relationship lookup from the issue uses `Task?_has:Basic:subject:related-space=Group/private-project`. |
| Revocation | Deactivating the tracker reader Group removes current and historical Task access while retaining project link access. Removing project membership then hides the link. Both versions of the public issue stay readable. |
| Writes | An ordinary scoped PUT gets 405. Trusted transactions reject stale writes with 412, cross-scope head updates with 404, and missing units or links to inaccessible local references with 422. A private-to-private link between different scopes also fails. This tests placement within one scope with a public endpoint. It does not implement audience intersection across arbitrary scopes. |
| Policy management | The fixture seeds its read policies. A generic authority-scope transaction cannot replace a policy pointing to a restricted tracker in a different scope. This requires a protected management path. |
| Remaining release blockers | The current Stoke issue validator still requires the legacy space. Generic R4 validation accepts two responsible units in a rollback-only preview. With the draft checker enabled, the same candidate returns 422 and leaves the current version untouched. Neither the proposed unit cardinality nor tracker eligibility follows from base FHIR validation. Legacy space search does not recover the new assignment. These parameters index explicit references only. |

[Generation upgrade tests](../src/engine/generations/catalog.test.ts) exercise both GET and POST with grants narrowed to a source or target. A visible source already exposes the literal reference on read and direct search. Chains and includes require access to the target too. Before deploying private relationships, ensure that every reader of a link can also see both endpoints, including after delegated grants and scope changes. The search catalog neither enforces that write invariant nor provides a production reassignment operation.
