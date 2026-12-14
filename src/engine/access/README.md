# Synthetic read authority

Use an engine callback for every read, including continuation requests.

```ts
const source: AccessSource = tx => resolveAccess(tx, principal)
const page = await engine.search(source, "Task?_sort=_id")
```

A trusted adapter verifies the session, binds its Practitioner reference and epoch, and checks any delegation before creating the callback. Pass null for anonymous access. Never accept a principal or scope list from a request. Use only synthetic identities in this harness.

The resolver reads current revisions under the reserved `authority` scope in the same snapshot as the requested data. Only a trusted loader should write these facts. Create each Basic with [policyResource](policy.ts). Its subject must be a live Group or Basic with the same database scope as the policy's scope extension. Repeated manager references grant read access. Reader grants are alternatives. Duplicate policies for one scope block that scope. Public reads always remain available. Ordinary resources, including self-edited rosters, cannot grant access.

Use active actual practitioner Groups for maintained audiences, including the synthetic `Group/verified-hl7-members` list. [Roster Groups](../../wiki/membership.ts) certify co-chair terms with inclusive UTC days. A delegation intersects private scopes with one scope key. A delegated issue additionally limits private keys to the Task, its comments and responses. Every version of each child must reference that same Task as its sole parent. A subtask needs its own grant.

The harness relies on trusted database ownership keys. FHIR security labels, public policy administration, credential verification, trusted external directory sync and production authority isolation remain outside this module. The resolver scans the small synthetic authority set per request. Its digest binds continuations to the session, delegation and revisions that justified access.
