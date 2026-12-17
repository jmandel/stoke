# Permissions and attribution

Stoke answers three questions for each application write. Who is acting? What authority did they delegate to this client? Does this change make sense for this particular resource and its current state?

**The demo lets anyone choose an account.** An author check protects a comment while you act as someone else, but you can switch to the author's account. Treat every page, draft, response, attachment and historical version as public. A successful transition in Stoke has no standing as an HL7 decision.

See [workspace architecture](workspace-architecture.md) for the request path and [live synchronization](realtime-design.md) for delivery and recovery.

## How Bun identifies the caller

[The request handler](../server.ts) resolves a single principal before applying resource rules. Credentials take precedence over the demo picker.

| Request | Identity used | What it establishes |
| --- | --- | --- |
| Configured import credential and acting account | Named Practitioner | A trusted importer supplied the historical attribution |
| Agent bearer token | Token owner's Practitioner and agent Device | The caller holds an active delegation |
| Signed GitHub session | Linked Practitioner | The browser has a valid session |
| `X-Stoke-Acting-As` | Selected Practitioner | The account exists |
| None | Anonymous | No account claim |

Invalid tokens fail even on public reads. An unknown picked account also fails. When GitHub sign-in is configured, minting an agent token requires the user's own GitHub session. The picker remains available for ordinary requests. Without GitHub, demo accounts can issue tokens for themselves.

On a mixed workspace, sign-in resolves the numeric GitHub subject using the host’s private `STOKE_IDENTITY_BINDINGS`. A bound account must have a live public Practitioner. An unbound login can use an unreserved login-based profile. First sign-in creates the profile with `If-None-Match: *` to preserve any concurrent creation. Returning users keep their existing profile. The signed session takes precedence over a saved demo selection and hides the picker until sign-out. The account menu offers Manage spaces to authorized administrators. Identity stewardship requires its own explicit grant.

Anonymous visitors can submit a completed response to an active public form, subject to the form rules. They cannot save an in-progress response, fulfill a personal request, sign up for a track or record attendance. They can open temporary read streams.

## What an agent can change

Use an `Authorization: Bearer` header. Only share the private handoff with the intended agent. Never put a token in a link, log or webhook URL. The token service stores a keyed digest in Basic and identifies the agent with a Device. Expiry and revocation apply to reads and writes. The service caches records briefly and evicts them on revocation.

On the scoped native preview, choose one issue, one public wiki draft, **All issues**, or **All my delegable permissions**. The last two choices are available from any Agent dialog. Filters and starting pages do not limit either grant. Administrative changes, protected directory listings, credential management, ballot voting, publishing and discarding remain with the person. Form, fixed-list and space grants apply only to the original service.

| Scope | Examples within the grant |
| --- | --- |
| `draft:<page id>` | Save one shared draft. The scoped native service permits public wiki drafts only. This includes unsaved text received by the live session. The [passage operation](agent-pivots.md#edit-together) generates a Yjs update and a labeled selection inside the server. It accepts no caller-supplied lineage or cursor identity. The original service also supports attached in-progress attendance responses. This grant excludes publishing, deleting, voting and file uploads. |
| `form:<canonical URL>` | Submit and amend the account's answers to that form |
| `issue:<Task id>` | Perform permitted workflow actions on that issue. The original service also supports comments on it |
| `issues:<Task id>,<Task id>,…` | Update a fixed set of 2–50 distinct Tasks and post or edit your own comments. Rerunning a query cannot expand this grant. |
| `space:<Group id>` | Create issues in the space, edit its drafts and publish pages |
| `all-issues` | On the scoped native preview, search accessible issues across trackers, file, comment and run permitted workflow actions |
| `account` | On the scoped native preview, add permitted workspace FHIR reads and public wiki draft editing to All issues. On the original service, exercise the account's ordinary permissions across the workspace |

The grant limits each submitted transaction entry. Resource and workflow rules still apply. A scoped action can cause server-managed changes, such as advancing a tracker counter or closing a form request. Bun attributes those effects to the initiating principal. An agent replacing an existing resource with PUT must supply `If-Match`. A first PUT of a new draft has no prior version.

**An issue-scoped agent can read other public issues.** The scope limits writes and subscription filters. It provides no confidentiality boundary for public search or downloads.

## Where issue permissions live

Stoke uses [FHIR R4](https://hl7.org/fhir/R4/resourcelist.html). The [R5 Permission resource](https://hl7.org/fhir/R5/permission.html) describes declarative access policies and has Trial Use status. Stoke does not store or evaluate Permission resources. On the native preview, the engine reads tracker policies from protected Basic resources and dated chair appointments from protected PractitionerRoles. A Task refers to its tracker and optionally to its responsible Organization. The individual assignee and links to spaces are independent. The [workflow handler](../src/workflow/server.ts) checks the current state and [tracker authority](../src/community/authority.ts) when writing.

Workspace administrators can open **Tracker rules** from their account menu or use `GET /fhir/Basic/$tracker-rules` in the same browser session. The native service evaluates the current policies, tracker definitions and appointments together for trackers the administrator can read. The report includes the intersection of routing and triage eligibility for first assignment. Refresh to see changed permissions. A policy cannot authorize an otherwise unavailable workflow transition. Agent tokens and space management alone do not provide access.

### Legacy space-based workflow

The following table and example describe the earlier HAPI workflow. Bun applies [the legacy action rules](../src/workflow/access.ts) before it sends writes to HAPI.

| Fact | Source |
| --- | --- |
| Responsible group, original submitter, current assignee | Stored Task’s `issue-space` reference, `requester` and `owner` |
| Actions available from this state and issue type | The tracker's workflow Basic and transition Questionnaire |
| Who currently chairs the group | [Group.member](https://hl7.org/fhir/R4/group.html) on `Group/roster-<space-id>`, with a capacity and inclusive term dates checked against the current UTC day |
| Who manages terms and has administrative access to FHIR issues | Active members of `Group/stoke-issue-admins`. The [demo setup](../scripts/demo-admin.ts) seeds Demo User. The operator maintains this Group directly in HAPI. |

For example, consider **Provide requested information**. The [workflow handler](../src/workflow/server.ts) reads the Task and checks its version, type and source state. The FHIR tracker permits the current assignee, responsible chair or co-chair, or an issue administrator to respond. The server validates the form, checks any agent scope and writes the Task, QuestionnaireResponse and Provenance together. If assignment changes after a preview, a stale request fails. Reading the newer version and trying again as the former assignee fails the role check.

The [action table](workflows.md#who-can-change-fhir-feedback) covers the other exceptions. Other trackers retain their workflow roles. A meeting roll, a page mention and a ballot registration confer no issue authority. The public account picker still lets visitors impersonate an administrator.

### Extending the policy

Today the action grants are code. The identities and term dates are data. A future delegation could give a named practitioner or a group permission to record a particular transition in one work group for a limited period. That would require a narrower grant than the current general transition privilege. If those rules need to travel between systems, evaluate Permission as the exchange format. The receiving service must still evaluate each attempted change against the current issue and authenticated caller.

## Which changes are allowed?

In `server.ts`, follow `write`, `buildTransaction`, `check`, `RULES` and `sendChecked`. The generic path rejects unsupported resource types. Bun evaluates the proposed result of a patch or restore against the current resource. HAPI then enforces the transaction's version conditions. Client-side button visibility has no authority.

| Resource | Rule to remember |
| --- | --- |
| Task | Create issues through `Task/$create`. The tracker and key remain fixed. Only workflow actions can change state, resolution and locked fields. A linked submission retains its published page revision. |
| Communication | The author controls edits and deletion. Removing the parent can also remove comments. Bun sets the original posting time and checks thread references. |
| Group | Ordinary space edits cover members and associated trackers. A separate term roster uses a stable ID, validated participants and a version check on replacement. Only issue administrators may edit terms. The proxy refuses changes to the administrator Group. |
| Basic | Saved filters and workspace preferences belong to their users. Trackers, workflows and field sets have their own consistency checks. Clients cannot repurpose arbitrary Basic records or assign tracker counters. |
| Composition | Save revisions of the shared preliminary draft. Publication is a separate operation requiring its own authority. Direct replacement of published text is blocked. Narrow operations can move or archive a page, tick an action or rename a label. Bun derives searchable properties and references from the content. |
| Questionnaire | An ordinary form's owner controls revisions. A new version uses a new resource with the same canonical URL. Retire forms with answers. Generated and workflow forms follow their own rules. |
| QuestionnaireResponse | Embedded responses inherit the original page’s audience at submission. A participant who can read the page can submit, and only the author with continued access can amend. Copying a block does not confer access. Authors can amend ordinary answers within the allowed status changes. The author or form owner can remove an ordinary response. Only the workflow writes transition evidence. Deleting an issue can remove its records. |
| Library | Save a new report definition to preserve existing shared links. |

### Why an action can be unavailable

The workflow engine evaluates the stored transition against the current issue state and role. “Anyone” requires an account. Member and lead checks use the responsible space's membership. The server validates the answers against the applicable Questionnaire. The [FHIR tracker](workflows.md#who-can-change-fhir-feedback) applies a separate status policy using the saved issue, term roster and administrator Group. The demo opens some other imported member transitions to signed-in participants.

For example, proposing a disposition can leave the issue Triaged. Resolving it requires its own eligible transition. Neither authoring the proposal nor appearing on a meeting roll grants that permission. Check the active workflow, issue space and actor before diagnosing a missing action.

### Attendance

A schedule owner revises the schedule while preserving existing session IDs. Either the attendee or schedule owner can maintain that person's response for the group and event. Replacements require the current version. Attendance embedded in minutes has a separate check that binds edits to the active response on a shared draft. A term roster, attendance record and ballot registration each serve distinct purposes.

### Images and attachments

The upload handler checks content, size, rate and the referenced target. A DocumentReference must link the caller's own upload to its original page or issue. The uploader can remove the attachment record. The sweeper rechecks references before collecting unused bytes. File ownership controls modification. Readers can still retrieve public files.

## Subscriptions

Bun assigns the owner. Only that owner can change or delete the registration, open its stream or request its status and events. Anonymous registrations rely on a client address association, which can be shared at a venue. Agent subscriptions must fit the token scope. Treat subscription metadata and webhook endpoints as public.

The [webhook handler](../src/live/server/subscriptions.ts) encrypts delivery headers using a key derived from `SESSION_SECRET`. Production endpoints require HTTPS. Bun checks resolved addresses at registration and delivery and refuses redirects. Resolution and connection happen separately, leaving a timing window. Apply network egress controls where internal services need protection.

### Presence

Observers can watch public presence. Sending it requires an account and a valid subject within scope. Bun supplies the actor, agent, space and timestamp. An online indicator cannot establish formal attendance.

### Co-editing

Joining and sending document updates require permission to write the draft. Bun briefly caches successful permission checks and supplies the name shown on remote cursors. A live message cannot publish a page. The draft checkpoint and publish request each pass through application checks.

## Importing history

The configured import credential permits historical times, source identifiers and mirrored definitions. Replay can bypass selected role and required-answer checks to preserve historical actions. Bulk loaders, account maintenance and token administration can also reach HAPI directly. Restrict that network path and keep import credentials out of browsers.

Replay through the proxy can produce a Task version per step. Bulk Jira seeding can preserve the transition responses and Provenance with only one Task version. See the [workflow import notes](workflows.md).

Resource history preserves versions. Provenance identifies the recorded actor and action. A QuestionnaireResponse preserves the submitted answers. These records can be removed or pruned. Public traffic counts are a separate measure and cannot identify reviewers.

## Demo ballot authority

The [authority checks](../src/ballot/authority.ts) use active, time-bounded PractitionerRole records from the synthetic roster. A key contact can fill or release existing seats only in their organization. A candidate must belong to that organization. An existing seat assignment or an active registration can block a change. A version precondition protects the selected seat. A contact cannot vote on behalf of another person.

The demo account picker allows impersonation. Its FHIR records are readable and the coordination view limits what is displayed. Before admitting actual voters, enforce visibility on the records themselves, verify appointment provenance and serialize competing assignments across seats.

## Before admitting private work

Require verified identity on every route, remove picked identities, govern membership and workflow changes, and review existing token grants. Apply one visibility policy to reads, references, searches, history, attachment bytes, live delivery, shared caches and exports. A downloaded snapshot cannot inherit a later permission change.

For regression coverage see [proxy tests](../scripts/test-proxy.ts) and [workflow tests](../scripts/test-workflows.ts). Both exercise writes. Use a disposable workspace.
