# Scoped issue and draft service

## Co-edit a public wiki draft

The [Agent dialog](../../../client/Agent.tsx) requests a single `draft:<page id>` grant. The host permits reads of that page, its shared draft, the exact draft lookup and public rendering. The only write is PUT of the matching draft. A first save is create-only and a replacement requires If-Match. Version checks and public visibility apply on the server. The [native adapter](../proxy.ts) rechecks the original credential and its owner, Device, page and draft in the write transaction. A private page or a private grant held by the owner cannot extend this access.

Run `bash scripts/engine-check.sh --workspace --browser --wiki --mixed` and repeat without `--mixed`. The production browser runs cover creation, two-way saves with the same owner, stale writes, retained typing, agent attribution, revocation and refused publication. See [agent handoff](../../../docs/agent-pivots.md#edit-together).

## Issue client

The [standalone client](../../../scripts/engine-agent.ts) takes a local FHIR base, a Task path and a single-issue credential from the [workspace harness](../../../scripts/engine-mixed.ts). It uses HTTP and the published FHIR contracts. Run the synthetic journey with `bash scripts/engine-check.sh --workspace --mixed`. Add `--browser --wiki --workbench` with Playwright and Chromium installed to observe the decision and membership revocation in an open tab.

## Make a decision

1. Send the token in the Authorization header as a bearer credential. Read `GET /fhir/metadata`. Each Task operation references an OperationDefinition in the CapabilityStatement by fragment ID. Match the fragment to `contained[].id` to inspect parameters and effects. Use the issue prompt to select the action code.
2. Read `GET /fhir/Task/<id>` and keep its ETag. Check the issue and current state. An issue credential can read public information and the delegated issue with eligible child comments and responses. It grants no direct access to a private tracker or sibling issues.
3. Request `GET /fhir/Task/<id>/$populate?transition=resolve-change` for a change-required decision or `GET /fhir/Task/<id>/$populate?transition=resolve-no-change` for a no-change decision. The returned Parameters carries the Questionnaire, initial QuestionnaireResponse and any applicable previous note. The engine resolves the Task, form, prior answers and current permission in one database snapshot. Use link IDs from this form, preserve its versioned canonical and set the response status to completed.
4. POST Parameters with `transition` as valueCode and `questionnaireResponse` as resource to `Task/<id>/$validate-transition`. Supply If-Match from step 2. Inspect the OperationOutcome for errors and item expressions. The engine rolls the transaction back, including its event records. A preview reserves no version.
5. POST the same body and If-Match to `Task/<id>/$transition` with a fresh Idempotency-Key for this decision. Reuse that key and identical request after an ambiguous response. The receipt binds the actor, device, scope and action. The engine checks current access before replay. On 412, fetch the issue and form again and reconsider the decision.

The example supplies a synthetic recorded vote. It does not infer votes or choose a disposition. A restricted tracker can select shared workflow definitions internally. The current delegated fixture uses public forms, workflow, field set and workgroup context. Private forms and collaboration require further qualification.

## Review tracker rules

On the mixed native service, a workspace administrator can request `GET Basic/$tracker-rules` with a browser session. In the simulation, the preview installer adds Demo User and, when enabled, Demo Super Admin to the protected workspace operator roster. The account name and picker tag carry no permissions. Space management by itself grants no such access. The operation takes no parameters and rejects bearer tokens.

The response is a private FHIR Parameters snapshot. Each visible tracker lists its supported actions and any additional configured rules. Each action reports policy state, version when identifiable, chair mode, group and participant eligibility, and any assignee exception. The response identifies the site filing switch separately. Current verified appointments include their inclusive UTC dates. The unassigned Triage section reports active destinations shared by both policies and chairs who satisfy both checks. Reading the tracker and satisfying the issue's workflow conditions remain separate requirements. An administrator can refresh after [policy changes](#rehearse-decision-policies) to check the result.

## Change the responsible group in a Community rehearsal

A tracker with a protected [reassignment policy](../../community/authority.ts) can admit a current verified chair. A space roster, label or imported office alone grants nothing. The rule may permit chairs of the current unit or of any eligible unit. Terms use inclusive UTC dates. Routing to or from triage requires the latter mode and explicit triage permission. The trusted host resolves the acting Practitioner from the session or credential and checks the same policy at commit.

1. Read the Task and save its ETag. Call `GET Task/<id>/$populate?transition=reassign-unit`. Use only the returned destinations. A 403 may mean that no action is available.
2. Keep the returned response’s versioned questionnaire and Task subject. Set status to `completed`. Use one item with linkId `responsible-unit` and a single `valueReference` answer for the chosen Organization. To return to triage when offered, instead use linkId `triage` and `valueBoolean` set to true.
3. Preview and commit as above with transition code `reassign-unit`. The commit requires an explicit Idempotency-Key. The recorded answer and Provenance use the verified actor, database time and versioned targets. A new decision uses the latest assignment. A retry with the same request can recover the original result after the handoff while the caller retains read access.

The [restricted HTTP test](reassignment.test.ts) uses separate PostgreSQL logins. Run `bash scripts/engine-check.sh --workspace --routing` to exercise both directions in Chromium, including a lost response. Use `bash scripts/engine-check.sh --workspace --routing-agent` for the issue-scoped prompt, token, preview, retry and revocation path. These rehearsals use synthetic policies and terms. Production routing requires approved placements, evidence and provisioning.

## Record a Community decision

The scoped service supports two FHIR feedback resolutions on converted Tasks. `resolve-change` leaves the Task in progress. `resolve-no-change` ends the execution period and sets the Task to completed or cancelled according to its disposition. Use the five decision steps above, supply the exact versioned Questionnaire canonical, set the response subject to the requested Task and send an explicit Idempotency-Key on commit. An issue token can only exercise the current actor’s permitted actions. Require an actual supplied vote and confirmation before committing.

Each action requires its own protected [tracker policy](../../community/authority.ts). Its default permits current verified chairs and co-chairs of the responsible unit. A broader rule can permit current verified chairs and co-chairs of other eligible units. An unassigned issue cannot be resolved. Stoke checks those facts before returning a form or prior answers, on preview and again on commit. After a transfer, a submission for the previous version receives 412. After reloading, the previous chair can act only if still eligible under the current policy. Reassignment and resolution have independent eligibility rules. See the [supported actions](../../../docs/workflows.md#community-issues-in-the-scoped-service) for each allowed starting state. Use the same three operations for `triage`, `request-input`, `provide-input`, `back-to-submitted` and `reopen`. For triage, keep the exact returned canonical. The `community-triage` form preserves an existing group. For a Submitted issue without one, `community-triage-assignment` requires a single `responsible-unit` answer with just the offered `valueReference.reference`. The actor needs first assignment rights and authority to triage for the selected group. The server checks both policies together and records the group and transition in one Task version. Neither form changes the individual assignee. Set `allowAssignee: true` on the protected `provide-input` policy to allow the current assignee to answer. A stale response after reassignment needs a fresh permission check. Reopening keeps the original disposition in history and stores its own required reason and optional vote. Supply any replacement decision separately.

For a candidate disposition, use `propose-submitted`, `propose` or `propose-waiting` in Submitted, Triaged or Waiting for Input respectively. Require a separate policy for each. Keep the state unchanged, omit votes and check the decision history for the saved suggestion. Legacy transitions from Submitted and Waiting directly into Triaged via a proposal are unavailable on converted Tasks. Resolution requires a fresh action and confirmation.

For an approved change use independent `apply`, `unapply` and `publish` policies with the same operations. Apply requires one or more specification versions. Back to change required resumes work with the vote and versions intact. Publish records an external release and rejects changes to the applied versions. Each step has its own history record. To exercise a transfer, two votes and publication with lost responses on a disposable database run `bash scripts/engine-check.sh --workspace --community-decision`.

The scoped exception and correction forms use tracker-bound canonicals ending in `/tracker/<Basic id>/community-<action>`. Retain version and read-only values. Use `defer` for Considered for Future Use and `withdraw` for a confirmed retraction with a required `note`. For `duplicate`, answer `duplicateof` with exactly one `{"valueReference":{"reference":"Task/<id>"}}`. The workflow verifies the public target under a shared row lock inside the write transaction. A private issue in the same tracker is still ineligible. On reopen the current duplicate link is removed.

Use `published-resolution` or `duplicate-resolution` with an explicit correction reason in `note`. The original vote is preserved on the prior version and the correction has no replacement vote. See the [workflow limits](../../../docs/workflows.md#community-issues-in-the-scoped-service) before proposing a correction. Permission for one action conveys no rights to another.

## Host integration

Construct `new ScopedService(db, base, pepper, files?)` and pass Requests to `handle`. The optional second argument to handle is a Practitioner reference authenticated by the host. Bearer grants take precedence. The local rehearsal offers a simulated identity picker. Keep it isolated from sensitive data.

The host stores token Basics and Devices in the authority scope. Keep the pepper with the host and never reassign a token ID to another issue. For durable notifications, install the [event migration](../events/), register a Task consumer with the token's Basic reference as actor and call `service.deliver(id, send)`. The worker checks the grant and exact target before sending an ID-only notification. No bearer secret is persisted with the consumer.

The [HTTP tests](index.test.ts) cover preview, validation failures, stale versions, receipt replay, credential revocation and queued delivery. Check the running host’s CapabilityStatement before relying on these operations.

Run `bash scripts/engine-check.sh --workspace --community-decision` for the synthetic chair handoff in Chromium. The browser requests the resolve-no-change form from the server and keeps the version the reviewer saw. A stale reviewer can copy the unsent answers after the transfer. The incoming chair can resolve the issue, including retrying a lost response with the same request identity. Use `--community-intake` for the change-required path after filing.

Run `bash scripts/engine-check.sh --workspace --community-journey` in a copy with the placement search catalog installed. The test checks for Task.responsible-unit and Group.home-unit before setup. It uses a fresh PostgreSQL database, synthetic restricted issues, separately provisioned chairs, public homes and protected directory roles. Chromium follows a meeting byline to the profile and home, checks assignment transfer, then verifies live removal of a grant with both profile and queue open. Set ROUTING_SCREEN to a private file prefix to save desktop and narrow-screen captures.

The same browser test also uses a public unit with a restricted home. Two readers see seven public issues, and a reader with additional tracker access sees nine. The unit remains visible without a home link for someone who lacks access to that space. A member follows the home and pages forward and back in its queue. The fixtures keep space access, tracker visibility and decision authority independent.

## File a new issue

The isolated workspace opts in with `STOKE_ENGINE_TRACKER_INTAKE=1` after installing the [runtime role upgrade](../roles/README.md) and provisioning the tracker. Check the contained type-level operation definitions in metadata. Converted clients also see `x-stoke-tracker-intake: 1`. Older demo databases keep the space-based contract until converted. A converted host never retries a denied filing through the old contract.

Use an active signed-in Practitioner. The person must be able to read the tracker and match its one protected `create-issue` rule. A named filer list or an explicit signed-in audience is supported. A single-issue token cannot file. An administrator provisions the protected Basic with the [offline policy tool](#rehearse-decision-policies). Group assignments, directory roles and imported labels convey no filing privilege.

1. GET `Task/$populate?tracker=FHIR&transition=create`. The result includes a Questionnaire and initial QuestionnaireResponse. Only a standalone open create transition is supported. The projected form retains the source version. Its URL ends in `/tracker/<Basic id>/community-create`. Check that the ID matches the selected tracker and keep the returned canonical for the interaction. A different tracker can reuse the short key and workflow.
2. POST `Task/$create` with FHIR Parameters. Supply `tracker` as valueString, `transition` as valueCode `create`, the optional `issueType` as valueCode and the completed `questionnaireResponse` resource. Include a unique Idempotency-Key. Reuse the exact body and key after a lost acknowledgement.
3. Read the first entry in the transaction-response Bundle for the Task. Its tracker determines the audience. It has no space, responsible group or assignee. The same transaction records the response and provenance and advances the tracker counter. The server checks access, filing rights and the saved Task’s tracker before replaying any receipt.

An exact retry from an older client can still recover a committed result for the same authorized tracker. Without a matching receipt, an older form missing the tracker ID or a form for a different tracker returns HTTP 409. Check for a saved issue before starting a new filing. Refresh the application and choose the intended tracker again.

Run `bash scripts/engine-check.sh --workspace --community-intake` for the protected browser journey. Run `bash scripts/engine-check.sh --focus src/engine/service/intake.test.ts src/engine/service/intake-audience.test.ts src/community/intake.test.ts src/engine/roles/intake.test.ts` for competing requests, tracker replacement, grant revocation and direct SQL checks with the restricted workflow login. Browser testing uses the broader workspace proxy. Derived Questionnaire retrieval as an independent resource and identity repair are still open.

## Edit a Community issue

An operator can use [the policy installer](#rehearse-decision-policies) with the FHIR Basic returned by `editPolicy({id, tracker, editors, eligible, mode})`. Use Practitioner references for named editors and Organization references for eligible chair appointments. Either audience can be omitted. At least one is required. The default chair mode is `assigned-unit`. Only the explicit `any-eligible-chair` option lets an eligible chair edit an unassigned issue on that basis. A named editor may edit any readable issue in this tracker. Set `directOnly: true` on `editPolicy` to require the named person to act directly. The default preserves existing grants that permit delegated edits. Filing, decision and reassignment permissions remain independent.

Use `Task/{id}/$populate?transition=edit-issue`. Keep the subject and canonical from the returned response. Pass only the changed answers in a completed QuestionnaireResponse. Each label is an answer in the same labels item. The priority answer is a Coding with only a code. The assignee answer is a Reference to an active public Practitioner. Clearing a field takes its own boolean item. See the [workflow guide](../../../docs/workflows.md#edit-community-issue-details) for note preservation.

Use `$validate-transition` and `$transition` with the issue ETag. Retain the submitted Parameters and Idempotency-Key through a lost acknowledgement. On conflict review the latest issue and form before submitting a new edit. The [integration test](issueEdit.test.ts) exercises the API with restricted issues and a delegated actor.

## Discuss a visible issue

A signed-in participant can POST a completed FHIR Communication to `/fhir/Communication` with one `partOf` Task, one text payload and optional Practitioner recipients. The service derives the audience, sender and time. Keep an Idempotency-Key for the same request if a response is lost. Replay checks current access before returning the saved result. A single-issue agent credential cannot write comments.

```json
{"resourceType":"Communication","status":"completed","partOf":[{"reference":"Task/feedback"}],"payload":[{"contentString":"Please clarify the example."}]}
```

Only the author can edit the text or recipients. PUT the updated resource to its own URL with the current weak ETag in If-Match. A stale edit returns 412. The transaction writes versioned Provenance and adds new participants to the issue's involvement index. A mention confers no access. Install the [workflow policies](../roles/README.md#issue-discussions) before enabling this path.

Run `bash scripts/engine-check.sh --workspace --community-intake` for the full filing, transfer, decision, history and discussion browser test, including lost responses.

## Correct a private work email

In the mixed native rehearsal, a steward opens **Account → Private work contacts** at `/admin/work-contacts`, finds the person and selects the relevant employer and term. Each job has its own dated PractitionerRole, with references to the person and employer. The editable address is the role’s single `telecom` entry with `system=email` and `use=work`. The role ID is independent of the address. Two jobs can have different contact details for the same person.

The operation changes only that entry’s value. The previous address remains in protected role history. The correction does not sync with or change the frozen HL7 directory, direct `Practitioner.telecom`, login, recovery or notifications. Other contacts, roles, employment dates, authorship and permissions stay unchanged. The operation neither sends a message nor establishes control of either mailbox. Starting or ending a job requires a separate decision.

### Eligible roles

A listed private PractitionerRole must have an explicit active state, a dated term with a start and the `employment` code from Stoke’s `https://stoke.exe.xyz/fhir/CodeSystem/community-capacity`. This slice supports complete UTC calendar dates with inclusive endpoints and an optional end. Only active jobs covering today can be edited. The ContactPoint’s own period, if present, must also cover today. The person and named employer must resolve to live public Practitioner and Organization records. The service excludes ambiguous work addresses, annotations on the target contact and unsupported capacities. Former, inactive and upcoming jobs are read-only. Their entries show the employer, term and recorded active flag and omit all telecom values. A date match can never override an inactive flag. An office, membership or directory listing cannot establish employment.

### Provision access

1. Configure the mixed host with GitHub sign-in, a private per-site session secret and a protected `STOKE_IDENTITY_BINDINGS` JSON object mapping an existing Practitioner **id** to its independently confirmed numeric GitHub user ID. For example, a synthetic mapping is `{"gh-steward":123}`. Verify the binding independently of the login name, email, public profile and import evidence. Use unique subjects. Keep the binding with the host configuration, outside FHIR. Restart each worker to apply binding changes. Sessions predating numeric subject capture need a new sign-in. A binding also selects the existing public Practitioner at sign-in, even after a GitHub login rename. A missing or inactive bound Practitioner stops sign-in. An unbound user cannot claim a reserved profile by login name.
2. Provision the live Practitioner and the direct steward roster in the same site's private database. The host checks the signed session's numeric subject against the binding and evaluates current roster membership on every read, write and retry. To revoke immediately, end or remove the membership on the protected Group, using its current version. A picker, an issue agent or a space administrator cannot exercise this authority.
3. Provision each employment from approved evidence of the person, organization, dates and contact. Reserve the `identity-contacts` scope for these PractitionerRoles and their Provenance. No ordinary read policy can open this scope. The [database role instructions](../roles/README.md#private-contact-records) describe the additional SQL boundary. Keep archives and receipts private.

For an end-to-end local check with a synthetic person, run `bash scripts/engine-check.sh --workspace --contacts` with Chromium and Playwright available. This creates an isolated PG16 fixture, runs [the installer](../../../scripts/engine-account-provision.ts), starts the service, and exercises the browser flow with test-only signed sessions. It does not contact GitHub or verify a mailbox.

For an existing isolated workspace, stop the host and set `STOKE_ENGINE_REHEARSAL` to the trusted operator connection for that workspace and `STOKE_IDENTITY_BINDINGS` as above. The installer only accepts a loopback PostgreSQL database named `journey_` followed by 32 lowercase hexadecimal characters. Provide the plan through standard input from a protected file. Here is a synthetic example for a workspace where both Practitioners and the two named Organizations already exist.

```json
{
  "stewards":["gh-steward"],
  "employments":[
    {"id":"job-05","person":"rivera","organization":"lakeview","active":false,"start":"2017-01-01","end":"2018-12-31"},
    {"id":"job-17","person":"rivera","organization":"lakeview","start":"2020-01-01","email":"lakeview@example.invalid"},
    {"id":"job-24","person":"rivera","organization":"northstar","start":"2024-07-01","email":"northstar@example.invalid"}
  ]
}
```

```sh
bun --no-env-file scripts/engine-account-provision.ts < /private/initial-work-contacts.json
```

The initial roster and employment roles are installed together. Each supplied role ID must be unique. Set `active` explicitly to false for inactive roles. The installer defaults to true if omitted. An address is optional for read-only jobs, so former employment can be retained without a former mailbox. A missing binding, inactive steward, unknown person or employer, invalid term, duplicate role ID or existing record aborts the installation. The installer never replaces an existing roster or address. Restart the host with its own connection, the matching bindings and GitHub configuration. Keep the operator connection out of browser clients.

### Apply a correction

Check for both contained OperationDefinitions at `GET /fhir/metadata`. As the steward, read `GET /fhir/Practitioner/rivera/$work-contacts`. The collection Bundle contains a SUBSETTED PractitionerRole for each supported job, with its version, person, employer reference and display, term, active flag and employment code. The Bundle timestamp supplies the reference day in UTC. Only editable roles have a work email in `telecom`. Review the employer, period and role ID before selecting a job. An empty Bundle means no supported job is visible. Ordinary PractitionerRole reads and searches retain their existing scope checks.

For role `job-24` with `meta.versionId` of `1`, send `POST /fhir/PractitionerRole/job-24/$correct-contact` with `Content-Type: application/fhir+json`, `If-Match: W/"1"` and a fresh `Idempotency-Key`. Describe the basis of the correction without including secrets. Keep addresses in the body and out of query strings.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {"name":"contact","valueContactPoint":{"system":"email","use":"work","value":"new@example.invalid"}},
    {"name":"reason","valueString":"Corrected a spelling error in the work address"}
  ]
}
```

A successful response includes the updated SUBSETTED PractitionerRole and its ETag. The full role stays private. Restricted Provenance identifies the author, reason, exact previous version and new version. If acknowledgement is lost, resend the identical request with the original ETag and key. The service rechecks steward access and role eligibility before replay. An ended role returns 404. A changed request under the same key returns 409. Missing and stale preconditions return 428 and 412. Review the latest record before a new decision.

Run `bash scripts/engine-check.sh --focus src/engine/service/contact.test.ts src/engine/service/contact-provision.test.ts` to exercise authorization, revocation, competing writes, replay, history and SQL isolation. The host adapter remains limited to the disposable loopback workspace. Production use needs a separately authorized database writer and controlled binding and roster provisioning. The contact operation does not implement account recovery, identity merging, challenge delivery or general case administration.

## Open a protected identity review

A signed identity steward can open a merge or split investigation, inspect the case, ask for evidence, supply it and close a rejected or withdrawn proposal. A steward can also [correct one historical attribution](#correct-one-historical-attribution) inside the case. None of these operations changes a Practitioner, sign-in binding, employment, role, source account or ballot. An investigation does not approve an account repair or send notifications. An account under review cannot act as its own steward.

Use the [isolated installer](../../../scripts/engine-account-provision.ts) and [binding setup](#provision-access) on a fresh mixed workspace. To provision the one private IDENTITY tracker without any work contacts, use the following installation plan with independently bound stewards.

```json
{"stewards":["gh-reviewer","gh-second"],"identityReview":true,"employments":[]}
```

The tracker, workflow, field set, Tasks, evidence responses, Provenance and receipts use the reserved `identity-cases` boundary. Install the current database and event policies before provisioning. The ordinary tracker, Task, subscription and search routes cannot read these cases, even for a steward. Only signed sessions with the current steward grant and a provisioned tracker see the case operations in `GET /fhir/metadata`. Omit any picker, bearer and import headers.

1. GET `/fhir/Task/$identity-review-form`. Use the Questionnaire URL and version, the selected action coding and the exact link IDs. Cite two different public Practitioner versions and a public Task or Provenance version that warrants investigation. An observation alone proves neither identity nor entitlement. Keep private identifiers, secrets and raw import records out of the request.
2. POST `/fhir/Task/$request-identity-review` with `Content-Type: application/fhir+json`, a stable `Idempotency-Key` and the following Parameters. The synthetic example requests a merge review. For a split review, use `split-people`, with `source` and `destination` in place of `retain` and `retire`. Both people must already exist.
3. Reopen pending cases from **Account → Identity reviews → Pending** or GET `/fhir/Task/$identity-reviews`. Its Parameters contain a visible count and open cases ordered by last change, including requests for more evidence. Each pair of person references follows the form order. `current` indicates whether the latest cited versions still match and `amended` flags a historical correction. A case involving you or a citation that is no longer public is omitted, including from the count. Keep the ID privately for closed cases. GET `/fhir/Task/{id}/$identity-review` for the Task, its ETag and all QuestionnaireResponses in submission order in a collection Bundle. Never post the case reference on a public issue.
4. To put the case on hold, POST `/fhir/Task/{id}/$request-evidence` with the current Task ETag in `If-Match`, a new stable `Idempotency-Key` and FHIR Parameters containing one `reason` of type `valueString`. The Task records the reason, author and time.
5. To resume review, POST `/fhir/Task/{id}/$supply-evidence` on the held Task. Use the same Parameters as step 2 with the original action and Practitioner versions. Supply a new evidence reference and explain its relevance. A new version of an earlier observation qualifies. The server adds a separate immutable QuestionnaireResponse and returns the Task to `requested`.
6. To close a pending or held review, POST `/fhir/Task/{id}/$close-review` with Parameters containing `outcome` of type `valueCode` and `reason` of type `valueString`. Use `rejected` or `withdrawn`. Both are final. Withdrawal uses FHIR Task status `cancelled`. The business status records the exact outcome. Closure can proceed if a cited version has advanced and the records remain visible.

Every step that updates an existing Task requires the current Task ETag in `If-Match` and a fresh `Idempotency-Key`. A missing version returns 428. A stale Task version returns 412. Opening, requesting evidence and resuming review also require current versions of both people and the latest submitted observation. A conflicting decision or key reuse with a different request returns 409. Reuse the exact original request and key after a lost reply. A revoked steward cannot recover a receipt.

The following request body opens a merge review.

```json
{
  "resourceType":"Parameters",
  "parameter":[{"name":"questionnaireResponse","resource":{
    "resourceType":"QuestionnaireResponse",
    "questionnaire":"https://stoke.exe.xyz/fhir/Questionnaire/identity-review|1",
    "status":"completed",
    "item":[
      {"linkId":"action","answer":[{"valueCoding":{"system":"https://stoke.exe.xyz/fhir/CodeSystem/account-action","code":"merge-people"}}]},
      {"linkId":"retain","answer":[{"valueReference":{"reference":"Practitioner/alpha/_history/1"}}]},
      {"linkId":"retire","answer":[{"valueReference":{"reference":"Practitioner/beta/_history/1"}}]},
      {"linkId":"evidence","answer":[{"valueReference":{"reference":"Task/observation/_history/1"}}]},
      {"linkId":"reason","answer":[{"valueString":"Investigate a disputed historical attribution."}]}
    ]
  }}]
}
```

### Compare the accounts on a merge or split request

Use a signed steward session and call `GET /fhir/Task/{id}/$identity-impact` for an open or held review. Use the case ID from step 3. Supply the case ETag in `If-Match` to require that version. A stale case precondition or superseded citation returns 412. A closed case returns 409.

The FHIR Parameters response identifies the versioned case, action, evidence and snapshot time. Read the `review` messages first. A warning about different read policies means the two sets of readable scopes differ under the current rules. The comparison reveals no scope names, counts or direction of the difference. Always review management rights, voting eligibility and credentials separately.

Compare the two `account` parts by `side`. Merges use `retain` and `retire`. Splits use `source` and `destination`. Each includes the versioned `person`, the explicit `active` flag when present and a `configuredBinding` flag for this site's protected identity service. A false binding flag says nothing about general sign-in or account recovery. Check the original provider records and reviewed source ledger separately.

Each `links` part includes a `relation`, the distinct record `count` and up to three versioned `example` references in key order. For `work-contacts`, inspect the supported private jobs via `GET Practitioner/{id}/$work-contacts`. No addresses or provider IDs are included in the preview. Other relations name the public resource type and search parameter. For example, `Task.owner` counts current public assignments and `Composition.author` counts bylines. Only direct, exact, unversioned relative references count. Historical versions, absolute references, private work and external sources are outside that inventory. A role reference alone establishes no entitlement.

Fetch a fresh comparison after any changes. The ETag tracks the case alone. The preview grants no approval and cannot move a login, grant, role, vote or attribution. Run `bash scripts/engine-check.sh --focus src/engine/service/identity.test.ts src/engine/service/identityPairs.test.ts` to check it against isolated PostgreSQL.

### Approve or retract an imported byline link

Use this when a reviewed Confluence account appears as an old byline and the corresponding person already has a Community profile. The protected case records a decision about **public navigation on both sites**. Source reconciliation happens first. A matching name, the case filer or a submitted record alone cannot create an eligible pair. Approval leaves original credits, sign-in, contacts, permissions and Practitioner records unchanged.

1. Run the [private profile navigation build](../../../docs/community-reconciliation.md#linking-an-old-byline-to-a-reviewed-profile) using the current importer. It retains the approval stamp and adds separate fingerprints of both full Practitioner versions to the private candidate packet. Earlier packets need regeneration. Use the matching full heads in the isolated native workspace.
2. Start the mixed rehearsal with the protected reviewer setup above and the following additional environment. The service checks the operator's private input against current public Practitioner destinations in PostgreSQL at startup. Restart after changing inputs. Keep both navigation files outside the web root.

```sh
export STOKE_PROFILE_LINK_CANDIDATES="$RUN/profile-navigation.json"
export STOKE_PROFILE_LINK_APPROVALS="$PRIVATE/inputs/profile-navigation.json"
```

3. File a merge review with the receiving profile as `retain` and the former inactive `cf-*` byline as `retire`. To retract, file a separate split review with that profile as `source` and the old byline as `destination`. Supply the versioned public evidence and a reason as above.
4. A different signed steward calls `GET Task/{id}/$identity-impact`. Check the optional `profileLink` part, especially the versioned `from` and `to`, reviewer, decision and public effect. Publication requires the exact reviewed candidate, unchanged heads, no sign-in binding on the old account and no competing approval. A missing or changed candidate cannot authorize publication. An existing approval can still be withdrawn.
5. To confirm, POST `Task/{id}/$confirm-profile-link` with the Task ETag in `If-Match`, a stable `Idempotency-Key` and FHIR Parameters. Copy the nested `decision` (`publish` or `retract`), `expires` and `digest` as three top-level parameters. Add a fourth `reason` with `valueString`. The plan expires in 15 minutes. Replay the identical request after a lost response. The completed Task records the action and points to a protected, versioned decision with Provenance.
6. With the same private inputs, identity bindings and isolated database owner connection, export the next proposed [approval file](../../../scripts/community-case-navigation.ts). Review the diff, including any other pending decisions. Use the reviewed file as `inputs/profile-navigation.json` in a fresh private build and verify its displayed links. Only a subsequent release of that build changes site navigation.

```sh
umask 077
bun --no-env-file scripts/community-case-navigation.ts "$PRIVATE/next-profile-navigation.json"
bash scripts/engine-check.sh --focus src/engine/service/identityNavigation.test.ts
```

The export requires a new output path. It keeps unrelated approvals, refuses changed or conflicting publication evidence and removes a retracted link. The regular build independently recomputes source eligibility and withholds a link after a hold, split or changed stamp. Preserve the private review database and the accepted approval file. A new blank installation cannot recover pending reviews from the displayed profiles.

### Correct one historical attribution

In the isolated workspace, the latest evidence on a pending case can be one public [imported Jira field change](../../workflow/source-field.ts). The single import author must match `retire` in a merge investigation or `source` in a split. The proposed attribution is `retain` or `destination`, respectively. A display name, ordinary issue, signed record or vote does not qualify.

1. With a signed steward session, GET `/fhir/Task/{id}/$attribution-plan` and keep the Task ETag. Check the case, reviewer, exact event version, original actor, effective actor and proposed actor. A protected consumer with the case ID can read these same Parameters. Show `effective.valueReference` alongside `original.valueReference` only for the specified event revision. Never use this interpretation for access or general identity lookup.
2. After checking independent evidence, explicitly confirm the proposed action. POST `/fhir/Task/{id}/$confirm-attribution` with the Task ETag in `If-Match`, a stable `Idempotency-Key` and FHIR JSON Parameters. Copy the three returned parameters `decision` (valueCode), `expires` (valueInstant) and `digest` (valueString) exactly. Add `reason` (valueString) explaining the review. Confirmation and the single private correction commit together. The plan lasts 15 minutes and binds this steward, case revision, citations, decision and previous correction version. A stale or changed plan returns 412. Another active case for the event returns 409.
3. Read the plan again to see the effective attribution. While the correction is active, the decision offered is `reverse`. To restore the original attribution, review and confirm that plan with its own ETag, reason and new key. Reverse before putting the case on hold or closing it. A later profile revision blocks a new attribution but allows reversal against the recorded versions while the cited resources remain visible.

The [case handler](identity.ts) keeps the case pending. Its output holds the effective Practitioner during an active correction. A private Basic tracks the current interpretation per event. Versioned Provenance covers the Basic and case together, including the steward who made the decision. The original public event, published author, permissions and import ledger stay unchanged. This workflow does not approve or execute an account merge or split. Those still need a complete impact inventory and verified source bindings.

Run `bash scripts/engine-check.sh --focus src/engine/service/identity.test.ts src/engine/service/identityAttribution.test.ts` on synthetic PG16 data.

### Approve or reverse one imported source attribution

A protected decision can change the credit for one reviewed Jira account or Confluence user key in a future private import. It leaves the original ledger, Practitioner records, signed history, live data, logins, current owners, membership, permissions and ballots unchanged. This applies to the whole reviewed key. Hold shared, recycled or ambiguous keys that need per-event or time-limited attribution. Neither a name nor the absence of a configured sign-in establishes a match.

1. Install the current identity workflow in a disposable mixed workspace. Set `STOKE_SOURCE_REPAIRS` to a private JSON array file before starting the workspace. Without the file the command is unavailable. Use the [input helpers](../../community/sourceRepair.ts) to construct one candidate for each reviewed correction. Do not put raw keys, names or reasons in the candidate file.
2. For a resolved row in the original private review, use `pin = sourcePin(row.source.key)`, `stamp = row.version`, `from = row.target` and `to` equal to the independently checked replacement Practitioner ID. Both IDs are bare. Compute `fromPin` and `toPin` from each full public Practitioner using [profilePin(version, body)](../../community/profileNavigation.ts). Supply `evidence` as the exact current public Task or Provenance reference including `/_history/{version}`. The seven fields form one object. Duplicate pins or repeated pairs with the same evidence are ambiguous. Pins are sensitive even though they omit the raw source key.
3. Open a merge review with `retain` set to the replacement, `retire` set to the original and the same evidence. No person is retired. A different signed steward who did not submit evidence checks `GET /fhir/metadata` for `confirm-source-repair` and calls `GET /fhir/Task/{id}/$identity-impact`. Match the optional `sourceRepair` part against the reviewed packet, including the source pin, versioned people, action, previous case when present and intended effect.
4. Within 15 minutes POST `/fhir/Task/{id}/$confirm-source-repair` with the case ETag as `If-Match`, a stable `Idempotency-Key` and FHIR Parameters. Copy the `decision`, `expires` and `digest` parts unchanged and add one `reason` valueString. The server records a completed Task, a versioned Basic per source pin and Provenance together. Reuse the identical request for a lost reply. A second case must obtain a fresh plan.
5. To reverse, open a new split review with `source` set to the replacement and `destination` set to the original. Use the same pinned mapping and evidence. Independently confirm `reverse`. The new Task links to the prior completed case. The export retains the reversal so the importer can restore the original credit.

For a new private build directory, set `STOKE_ENGINE_REHEARSAL` to the disposable loopback database and use the same `STOKE_SOURCE_REPAIRS` file. The [exporter](../../../scripts/community-case-source.ts) reads all current decisions in one snapshot and requires a new output path. The [import check](../../port/sourceCredits.ts) independently matches the original review versions, bindings and profile pins. Review drift before any new import. A stale candidate, changed account or superseded evidence cannot silently authorize a repair. Treat the private database, packet and output as trusted operator inputs. The JSON file is not a signed credential.

```sh
bun --no-env-file scripts/community-case-source.ts "$PRIVATE/inputs/source-decisions.json"
bash scripts/engine-check.sh --focus src/engine/service/identitySource.test.ts
```

### Rehearse decision policies

On an isolated native workspace the [offline operator tool](../../../scripts/engine-decision-provision.ts) accepts a FHIR transaction Bundle on standard input. Use the maintenance connection in `STOKE_ENGINE_REHEARSAL` to a disposable loopback `journey_` database and supply the responsible operator’s active Practitioner reference. This is a trusted import. The database operator attests the actor. No live administration endpoint or additional workflow login privileges are enabled.

```sh
bun --no-env-file scripts/engine-decision-provision.ts Practitioner/operator < reviewed.json
bun --no-env-file scripts/engine-decision-provision.ts Practitioner/operator --apply < reviewed.json
```

The first command runs validation and rolls back. The second commits the whole batch with one private Provenance targeting the versioned policies. Each entry contains a [tracker rule or appointment](../../community/authority.ts) or a [filing rule](../../community/intake.ts) and a PUT request to its relative URL. Use Basic for tracker rules and PractitionerRole for verified offices. Create with `ifNoneMatch` set to `*`. Update with `ifMatch` set to the reviewed weak ETag, keeping the ID, tracker subject and action. A stale update or conflicting policy prevents all writes. To disable a policy, submit the identical definition with `enabled` set to false. This remains possible after an eligible organization retires.

For filing, review the exact tracker, unique policy ID and audience. A named list requires one or more distinct active public Practitioners. The explicit string `"signed-in"` allows all active signed-in public Practitioners with tracker access, including accounts selected in a demo picker. No audience is installed automatically. Filing never grants tracker visibility or chair rights. Keep the transaction and resulting Provenance private.

This example constructs the contents of a transaction for one synthetic filer. Replace the references with reviewed ones for the isolated workspace. Submit the JSON output using the commands above.

```sh
bun --no-env-file -e '
  import { intakePolicy } from "./src/community/intake"
  const resource = intakePolicy("Basic/feedback", ["Practitioner/pat"], "file-feedback")
  const request = { method: "PUT", url: "Basic/" + resource.id, ifNoneMatch: "*" }
  console.log(JSON.stringify({ resourceType: "Bundle", type: "transaction", entry: [{ request, resource }] }))
'
```

To revoke filing, use the same three arguments and pass `false` as the fourth. Replace `ifNoneMatch` with `ifMatch` carrying the current weak ETag. Revocation remains possible after a named filer becomes inactive. A competing rule for the same tracker, including one with a version-pinned subject, fails validation. Enable the [tracker intake route](#file-a-new-issue) separately.

For example, construct a triage rule using `decisionPolicy({ id: "triage-fhir", tracker: "Basic/tracker-fhir", action: "triage", eligible: ["Organization/pc", "Organization/oo"], mode: "any-eligible-chair" })`. Omitted mode and `assigned-unit` restrict chairs to the responsible group. The optional `decision-mode` extension uses valueCode. In either mode the responsible group must be active and eligible. A separate reassignment policy determines who may route an issue. A chair still needs access to the Task.

To give a specific person responsibility for routing or a decision, supply `editors: ["Practitioner/…"]` on that action’s policy. Each grant applies only when that active person acts directly. It gives no chair appointment or read access. The tracker, eligible active groups and workflow checks still apply. **Tracker rules** shows each named participant. The FHIR operation `Basic/$tracker-rules` marks personal grants with `directOnly` and distinguishes first assignment by named grant (`firstNamed`) from appointment alone (`firstChair`).

First assignment during triage requires both policies. Either permission can come from a named grant or a current chair appointment.

* A routing Basic made by `reassignmentPolicy({id, tracker, eligible, mode: "any-eligible-chair", triage: true})`. This mode also permits routing among eligible groups.
* A separate `decisionPolicy` for the `triage` action on the same tracker. When relying on a chair appointment, its default limits the destination to a group chaired by the actor. The destination must appear in both rules.
* For a chair, a protected `verifiedChair({id, practitioner, unit, role, start, end})` PractitionerRole. Use a reviewed Practitioner reference, an Organization reference, `chair` or `cochair` and inclusive UTC calendar dates. The appointment applies to **every tracker** whose policy accepts that office. Never use a display role or a directory match as authorization evidence.

To revoke a named grant, replace the relevant policy with the account removed. To end a chair appointment immediately, submit the current appointment with `active: false`, the same dates and its current ETag. Preserve the old ID when correcting dates. A different person, office or unit requires a separate appointment. The installer rejects overlapping active terms for the same person and unit. Concurrent offices in different units and successive terms remain independent. Omit server-managed meta on writes.

Run `bash scripts/engine-check.sh --focus src/community/authority.test.ts src/community/intake.test.ts src/engine/service/decision-provision.test.ts src/engine/service/intake.test.ts src/engine/service/reassignment.test.ts` to verify the restricted tracker journey, concurrent updates and revocations.
