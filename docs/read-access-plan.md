# Who can see a space or tracker?

**Proposal for review.** The [current security model](security-model.md) governs writes and delegation. Existing workspace content remains public. Use only synthetic examples until real authentication and every delivery path have passed the checks below.

## The experience

A chair opens Spaces and sees an administration space with a lock. They can use the same page tree, editor, search and history as everywhere else. In Issues they see exactly the trackers and results available to them. A colleague following a private link gets a generic unavailable page and an option to sign in or switch demo accounts. The response reveals no title, owner, existence or reader list.

An access manager opens **Who can read** on the space or tracker. They can choose public, signed-in accounts, named people, a maintained group, verified HL7 members, or current co-chairs across HL7 or for a specific group. They can combine audiences, preview why a particular account qualifies, see when its access expires and review the effect before saving. Show the source of each grant. Removing one grant may leave another in effect. Ordinary readers see a lock and their own reason for access. Only managers can inspect the whole policy.

A space governs its wiki. A tracker governs its issues. The CDS space's issue list is a filtered search across accessible trackers. Owning a CDS issue, being mentioned, watching it, or following a link grants no additional access. A public issue may belong to a group with private minutes. Keep its public classification independent and omit any private page references from generated backlinks. Editorial and workflow rights still require their own checks.

### Demo acceptance matrix

| Selected identity | Existing public areas | ADMIN space | OPS tracker | Manage both policies |
| --- | --- | --- | --- | --- |
| Anonymous or unrelated account | Yes | No | No | No |
| Demo User | Yes | Yes | Yes | Yes |
| Sample member of the operations group | Yes | Yes | Yes | No |
| Sample co-chair outside operations | Yes | Yes | No | No |

Seed ADMIN with a checklist and OPS with two tasks. Grant both to Demo User and the operations group. Add the current co-chair audience only to ADMIN. Use synthetic terms and memberships. Picking a demo identity simulates a session only in the demo. Never enable the picker on a confidential deployment. Never load actual confidential content into the simulation.

## Model the audience once

Keep the existing space Group, tracker Basic and ordinary FHIR resources. Give each independently managed container a stable, opaque access key. A server-owned extension on the root references an R4 Basic profiled as a read policy. The policy references its root and carries the key, manager references and repeated reader grants. Protect the policy itself as management data. Derive conformance definitions, examples and agent instructions from the same schema.

| Grant | Evidence evaluated by the server |
| --- | --- |
| Public | No account required |
| Signed in | Valid authenticated principal. No test of whether a Practitioner record happens to exist |
| Named person | Exact Practitioner reference bound to the identity |
| Maintained group | Active actual practitioner Group, active member reference and effective member period |
| HL7 member | Current entitlement from trusted HL7 identity or membership records linked by stable IDs. No inference from names, employer or directory presence |
| Co-chair | Active co-chair term in a trusted roster, optionally limited to a named unit. Use [existing roster periods and capacities](../src/wiki/membership.ts). A chair, representative or interim officer qualifies only if explicitly included |

Grants are alternatives. Within a role grant the role, organizational scope and period must all match. No nested groups, arbitrary scripts, deny precedence or per-page exceptions in the first version. Managers always have read access. Require a named manager and prevent removing the last one. Separate authority to manage the policy from authority to certify roles or membership. Audit changes to both. A self-editable profile or ordinary wiki roster cannot certify access.

Use actual [R4 Groups](https://hl7.org/fhir/R4/group.html) for maintained lists. For reusable criteria such as all co-chairs, a definitional Group with `actual=false` and coded characteristics can name the audience when reuse warrants it. The initial policy can carry the same typed criteria directly. Stoke defines their evaluation. No expansion into one Group.member per qualifying person. If a trusted directory later provides PractitionerRole, adapt it to the same role, unit and effective-period check. Avoid two competing role authorities. Until verified membership is available, offer only synthetic membership in the demo.

## What gets pushed down

1. **Resolve the caller once.** Bun establishes the session and any delegation. Evaluate trusted facts for this person against the small policy set. Index grants by person, group and role if needed. Intersect private access with the agent's explicit scope. An issue grant permits that issue and necessary children, never a tracker-wide read. Preserve ordinary public reads. Import credentials are separate service capabilities.
2. **Label resources on write.** Give each protected resource exactly one Stoke access key in `meta.security` under a dedicated coding system. Public resources have an explicit public key. Preserve unrelated security labels. Reject missing, conflicting or client-selected keys. Create and validate the root, policy and dependent changes atomically. Changing a membership or a policy changes who qualifies for a key without rewriting documents.
3. **Constrain the query before counts and paging.** For example, a caller allowed public and ADMIN content gets the logical predicate `Composition?_security=system|public,system|keyA` where system is the Stoke coding URI. This uses [R4 token search](https://hl7.org/fhir/R4/search.html#security). The server adds a mandatory constraint independently of user filters. Never accept an access set from the client. For an exact issue grant also constrain IDs or the authorized parent. Test the actual HAPI query plan and resulting totals before relying on this approach.
4. **Authorize the whole interaction.** Put HAPI behind a private interface. Prefer a HAPI interceptor that receives a trusted, short-lived scope from Bun, narrows supported searches and checks each returned resource. [HAPI search narrowing](https://hapifhir.io/hapi-fhir/docs/security/search_narrowing_interceptor.html) is designed to work alongside authorization. Verify support for our labels on the pinned build. Custom narrowing may be necessary. Direct reads, versions, includes and referenced matches need independent enforcement. Refuse unsupported query shapes before execution. Filtering a returned Bundle cannot repair counts or hidden matches.
5. **Keep decisions fresh.** Start with per-request decisions. Cache only with identity, delegation, policy and source revisions, and expiry bounded by the next term change. Use the existing inclusive UTC roster day. Invalidate on membership, session, grant or role changes. Recheck before serving the next page or delivering a live event. If an authority is unavailable, fail closed for affected grants. Serve known public content independently.

A public-only search can use one key. A member of ten restricted areas adds at most ten more. The number of readers in a group never enters the content query. Benchmark many allowed keys and long URL limits. Use internal POST search where appropriate. If key sets become large, evaluate a server-side join or partition strategy before introducing another index.

## Ownership and delivery rules

| Surface | Required behavior |
| --- | --- |
| Page and issue content | Drafts, edits, comments, forms, answers, embedded data, attachments, thumbnails, Binary and history inherit the owning root. Check each live query independently. Never copy a restricted title into a public display field |
| Shared objects | Public definitions can be reused. Keep restricted children under one owner. Reject cross-boundary moves, shared private files and mixed-visibility records until explicit transfer semantics exist. Do not silently publish old versions |
| Search and navigation | Apply scope to autocomplete, totals, facets, saved views, links, recent work, inbox, exports and derived indexes. No private names in public bootstrap data. Bind cursors to actor and access revision |
| FHIR gateway | Inventory GET, HEAD, POST search, history, batch, transaction, includes, reverse includes, chains, conditional operations and custom operations. Check every entry and reference. Reject unsafe combinations. Validate both old and new owners on write. Deny unknown routes by default |
| Live collaboration | Check document join, presence, typing, subscription registration, replay, backstop events and webhook delivery. On revocation close affected sessions, discard queued deliveries and clear local private views. Revalidate long-lived sessions at expiry |
| Cache and browser | Bypass shared caches for private results initially. Separate public cache keys. Clear browser data on account switch, logout or loss of access. No private content in public logs, prompts or offline caches |
| Analytics and feeds | The [SQL extractor](../src/analytics/extract.ts) reads PostgreSQL directly. Explicitly allow only public resources and eligible versions in public snapshots, files, counts and downloads. Recheck attachment paths, calendar feeds and outbound notifications separately. Previously downloaded material cannot be recalled |

Keep current public URLs and workflows intact. Start with immutable public versus restricted classification. Restricting a formerly public container requires retiring public artifacts and handling prior disclosures. Making a restricted one public requires an explicit publication review. Defer both conversions. A manager can change readers within a restricted container.

## Alternatives and trade-offs

| Approach | Benefit | Cost or decision |
| --- | --- | --- |
| Native resources with access keys and trusted query narrowing | One editor, workbench and API. Supports cross-tracker search | Preferred if the HAPI proof succeeds. Requires consistent ownership, migration and coverage of derived paths |
| Separate HAPI partitions or stores per access boundary | Stronger isolation of datasets | Prototype if narrowing cannot give correct results. Cross-boundary references, paging, counts and federated search get harder |
| Bun alone rewrites a limited set of searches | Small initial change | Useful for a tightly allowlisted proof. Every other path must be blocked or independently secured |
| Encrypted collection per space | Keeps plaintext out of ordinary indexes | Set aside. Loses normal FHIR search, granular history, concurrent editing and the regular UI |
| Expand every audience to reader lists or filter in React | Easy to demonstrate | Reject. Lists drift as roles change. Browser filtering discloses data |

## Delivery and decision gates

1. **Inventory and baseline.** Trace each current read path from [workspace architecture](workspace-architecture.md), including direct SQL, jobs and [live delivery](realtime-design.md). Record ownership for each resource type, public result counts and latency on representative wiki and cross-tracker queries. Capture public behavior before introducing labels.
2. **Prove feasibility in isolation.** Use a disposable HAPI instance with synthetic public, ADMIN and OPS records. Test native label narrowing, direct reads, joins, total accuracy, paging and visibility of historical versions. Verify label behavior when versions change. Measure cold and warm p50/p95 for public, one, ten and many permitted keys. Review query plans. Select the implementation only once correct results and acceptable latency are demonstrated.
3. **Implement the policy boundary.** Define profiles, authority adapters, manager operation with If-Match and Provenance, decision tests and scope propagation. Resolve concurrent revocation before commit. Exercise expired terms, invalid source data, stale credentials and changed membership. Fail closed on unclassified resources.
4. **Migrate and verify.** Rehearse a clean seed and an existing database upgrade offline. Classify eligible current records and map historical access through the verified owner. Quarantine ambiguous records. Reconcile counts against the baseline. Complete the gateway, live, binary, cache and export checks before introducing private fixtures into the shared demo.
5. **Deliver the normal UI.** Add locks, access management and the two examples to existing screens. Verify desktop and Android journeys, deep links, user switching and scoped agents. Test revocation while editing, across two tabs and during pagination. Ensure the unrelated account sees exactly the public baseline.
6. **Release gate.** Run the identity matrix against every surface with synthetic markers. Require zero unauthorized content, identifiers, metadata, counts or events. Repeat public performance tests and document regressions. Review the membership authority and picker configuration separately before any real private deployment. On failure disable restricted access and serve a verified public-only snapshot. Never roll an unrestricted gateway back onto a mixed database.

**First decision to validate:** Can our HAPI build enforce the same scope for search, history and references while preserving accurate counts and good response times? Start with that experiment before investing in UI or importing membership facts.
