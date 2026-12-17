# Synthetic read authority

Use an engine callback for every read, including continuation requests.

```ts
const source: AccessSource = tx => resolveAccess(tx, principal)
const page = await engine.search(source, "Task?_sort=_id")
```

A trusted adapter verifies the session, binds its Practitioner reference and epoch, and checks any delegation before creating the callback. Pass null for anonymous access. Never accept a principal or scope list from a request. Use only synthetic identities in this harness.

The resolver reads current revisions under the reserved `authority` scope in the same snapshot as the requested data. The trusted loader provisions authority groups. The [native space administration panel](../../../docs/space-administration.md) can also create and revise space read policies through a trusted command. Create each Basic with [policyResource](policy.ts). Its subject must be a live Group or Basic with the same database scope as the policy's scope extension. Repeated manager references grant read access. Reader grants are alternatives. Duplicate policies for one scope block that scope. Public reads always remain available. Ordinary resources, including self-edited rosters, cannot grant access.

Use active actual practitioner Groups for maintained audiences, including the synthetic `Group/verified-hl7-members` list. [Roster Groups](../../wiki/membership.ts) certify co-chair terms with inclusive UTC days. A delegation intersects private scopes with one scope key. A delegated issue additionally limits private keys to the Task, its comments and responses. Every version of each child must reference that same Task as its sole parent. A subtask needs its own grant.

The harness relies on trusted database ownership keys. FHIR security labels, credential verification, trusted external directory sync and production authority isolation remain outside this module. The resolver uses the active Group.member search index for rosters and private PostgreSQL indexes on current authority Basic metadata for policy candidates. It verifies current bodies, dates, modifiers, and competing policies in the same transaction. Its digest binds continuations to the session, delegation and revisions that justified access.

Membership is direct. A policy can grant access to multiple groups by listing each as a reader. A Group reference inside a roster does not grant access through that other group. Adding transitive membership would require expanding candidate groups and verifying each membership edge, including periods and inactive flags, guarding against cycles, and binding every supporting revision into the continuation digest.

### Large membership lists

[The private membership projection](members.sql) stores all occurrences for a given Practitioner within a direct authority Group. PostgreSQL replaces them when inserting the current revision, in the same transaction. The resolver matches the Group version and person before using this smaller evidence document. It evaluates dates, inactive flags and modifiers at read time. It still checks duplicate policies and live roots. Groups with an identifier can be co-chair rosters with cross-member constraints, so those and groups with top-level modifiers use the full revision. Missing or stale projections also fall back to the full revision.

Existing installations should run the migration as schema owner in one transaction before switching the application. Grant SELECT on authority_member only to the trusted workflow login as in [role installation](../roles/install.sql). This is private evidence. The ordinary reader has no access. Run the access tests and [burst benchmark](../../../scripts/engine-access-bench.ts) after upgrading.


### Policy selection and upgrades

The audience index covers practitioner references, direct Group references, verified membership and broad audiences. A second index finds every Basic with a matching scope. Selecting only policies addressed to the user could hide a conflicting policy and incorrectly grant access. Both lookups require the current, nondeleted revision. The same query checks the current root, even for a policy reached through a group. Existing TypeScript validation decides eligibility and constructs the continuation digest from actual proofs. No decision survives a transaction. In particular, a membership may expire at any instant and deleting a Basic root need not change the workflow decision guard.

The private authority_policy table holds the current version, audience keys, scopes and root for each authority Basic. The revision trigger updates it in the same transaction. A deferred constraint checks the head version and extracted values against the revision at commit, including after projection updates or deletions. Missing competitors can change a denial to a grant, so incomplete updates must abort. The two GIN indexes use deterministic C collation. Changes to audience types, policy extension URLs or the verified group identifier require refreshing the projection in the migration transaction. Historical bodies remain in revision. No separate policy body or grant cache is maintained.

Install [members.sql](members.sql) in a single owner transaction before starting the new service. On existing role-separated installations, grant EXECUTE on public.read_policy_candidates(text[]) to the trusted workflow login only. The schema owner must be a dedicated migration role. The function uses a fixed search path and returns only candidate authority Basic data and the scope of a live Basic or Group root. It runs with owner privileges so PostgreSQL can apply the expression indexes. The runtime login already has SELECT on those facts. The pre-authentication reader and scoped engine_reader cannot execute it. Use `bash scripts/engine-check.sh --access` to compare privileged and workflow sessions in an isolated database.

### Policy lookup plan

The security-definer function uses one static PL/pgSQL statement so PostgreSQL can reuse the query plan. It reads current facts inside the caller's transaction. The [measurements](../../../docs/engine-capacity.md#reusing-the-postgresql-policy-lookup-plan) include sparse audiences and a manager reading all scopes. On a database with the current authority projections already installed, the only change for this optimization is the final `CREATE OR REPLACE FUNCTION public.read_policy_candidates(text[])` declaration and its privilege revocation in [members.sql](members.sql). Apply both in one schema-owner transaction. The existing workflow EXECUTE grant is preserved.

The [R42 lookup](../../../docs/engine-capacity.md#r42--reading-only-candidate-policy-revisions) materializes the keys, versions and roots of all policies competing for matched scopes within each statement. Filtering this set by audience a second time would exclude conflicting policies and could grant access incorrectly. The same function-only upgrade applies. No existing projections need to be rebuilt.
