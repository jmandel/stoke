# People, groups and work in Stoke

**Agreed relationships · December 15, 2026 · Proposed implementation and migration**

Give each person one Stoke account, each workgroup and accelerator a home space, and each issue a tracker. A person can serve in many capacities. A space can exist for any purpose. A tracker can serve many workgroups. **Assigning an issue changes who is responsible for it. It leaves the issue in the same tracker with the same audience.**

See the [migration plan and release criteria](community-migration.md) for delivery order, the [combined group and space picker](community-migration.md#one-picker-for-groups-and-spaces), dependency changes and removal of the old fields.

## Agreed model

| Relationship | How many | What it means |
| --- | --- | --- |
| Person → Stoke identity | Exactly one per person, including people who have never signed in | One profile connects contributions, participation, memberships, offices and voting capacities. |
| Person ↔ organization | Many to many | Each affiliation, office or designation has its own dates. A person can have several roles in the same organization. |
| Membership → member and granting body | One individual **or** one organization, and one granting body per membership | Each party can have several memberships over time. Representation through an organization is a separate relationship. |
| Organizational unit → parent | Zero or one immediate parent, many possible children | Workgroups, committees, councils, accelerators and affiliates share the organizational model. Record an actual hierarchy only where it exists. |
| Workgroup or accelerator → official home | Exactly one home each. A space is home to at most one unit. | Other units can have a home. Standalone spaces are welcome. |
| Unit ↔ related spaces | Zero to many in either direction | A group may sponsor several project spaces and a project may have several sponsors. These links are optional. |
| Tracker ↔ spaces and eligible groups | Many to many, independently | Each tracker controls its workflow and who may act. Spaces display relevant issues. |
| Issue → tracker, responsible group and assignee | One tracker, zero or one group, zero or one person | A committee and a workgroup use the same assignment field. An issue can be awaiting triage. |

**Group kind describes the organization. Tracker policy determines eligibility.** For example, FMG can be the responsible group on a tracker item through the very same field as Orders & Observations. Its formal classification can follow the authoritative roster. Changing that classification should never require moving issues between fields. Sponsorship, space administration and leadership each describe different responsibilities.

**Scope of agreement.** The relationships above are the design baseline. The detailed permissions, FHIR profiles, operations, importer changes and cutover plan below remain proposals. The [current architecture](workspace-architecture.md#spaces-workgroups-and-trackers) still uses a space reference for issue authority. None of the new administration operations below is a live endpoint.

## 1. What someone using Stoke would see

Imagine Alex, an implementer whose name appears on old wiki pages. Alex now works at Example Health, participates in Patient Care and co-chairs Orders & Observations. The following names and issue key are illustrative.

**One profile** opens from a mention, a ballot, the member directory or a meeting roster. The profile for Alex can exist years before Alex signs in. Select Alex from a directory listing, a co-chair badge, an issue, a meeting attendance list or a page byline to reach the same profile. From there, open the relevant group, organization, issues or contributions and return to the original context. Show each role beside the body it applies to, with current roles ahead of past ones.

| Profile section | What a viewer with appropriate access sees |
| --- | --- |
| About | Alex Rivera · Example Health · preferred display name and permitted contact methods |
| Membership | Individual membership through HL7 International, if verified, with its own dates |
| Leadership | Co-chair · Orders & Observations · term dates · link to the group |
| Participation | Patient Care participant, with meeting attendance available separately |
| Work | Authored pages, reported issues, assignments and relevant activity |
| Private controls | My sign-in methods, verified contacts, acting capacities, ballots and requests to correct my record |

Every section has its own audience. Public authorship does not make a private membership, address, access grant, ballot or even the existence of a restricted group public. The directory and profile draw from the same records. Switching between People, Organizations and Leadership changes the view.

**One group home** opens from the space selector, directory or a workgroup chip. Orders & Observations has Pages, Issues, Calendar and People. People shows who leads, who participates and where the information came from. The authorized administrator can manage appointments there. Access settings answer who can read, edit or manage the workspace. A meeting scribe can add an attendee without making an appointment.

**One issue** has a permanent address. The tracker supplies its fields, states and available actions. Show the fields that matter to the current workflow.

| FHIR-12345 · Illustrative issue | Value |
| --- | --- |
| Tracker | FHIR Specification Feedback |
| Responsible group | Orders & Observations ↗ |
| Assignee | Alex Rivera |
| Specification | FHIR Core · Observation |
| Labels | `implementer-feedback` · `connectathon` |
| Related work | Referenced by an accelerator's implementation guide and a Patient Care meeting |

The responsible group chip opens its home, or its organizational profile if it has no space. Its menu can filter to the group's queue. Editing it offers eligible units by name, code or alias. Assignee names the person doing the work. A label is an ordinary searchable topic. Adding a label called `OO`, `chair`, `private` or `ballot` changes none of the other fields, access or voting rights. Ballot references and a voter's item response have their own controls.

## 2. The model and its boundaries

| Concept | One authoritative fact | Cardinality and consequences |
| --- | --- | --- |
| Person and Stoke account | A durable person ID carries authorship and is the subject of sign-in, relationships and permissions. | One account per known human. Zero or more verified login bindings. No login required for attribution. |
| Organization or HL7 unit | A named body has its own stable ID, kind, codes and aliases. | Kinds include workgroup, accelerator, council and committee. Membership in HL7 is a dated relationship. An organization keeps its identity when its membership changes. |
| Home space | A space can be the official home of a unit. | Every workgroup and accelerator has exactly one. A space is home to at most one unit. Other bodies may have one. |
| Other space | A workspace has its own key, content, access policy and administrators. | Projects, events, products, ad hoc teams and internal operations can have standalone spaces. Links to sponsors or related spaces are optional. |
| Tracker | One process supplies a key namespace, workflow, allowed fields and action policy. | A tracker stands independently. Many spaces may surface it. A space may surface zero or several trackers. |
| Issue | Each issue belongs to exactly one tracker. | Zero or one responsible unit, zero or one assignee, many references and labels. An unassigned issue has an explicit route to triage. |
| Appointment or affiliation | A person serves a particular organization or unit in a specific capacity for a period. | A person can hold several simultaneous roles. Each can start or end independently. |
| Access group | A managed list of people used in policies. | Optional and reusable. Its owner maintains the list. No implicit workgroup status or home space. |

**Keep the administration simple.** “Create workgroup” creates the unit and its home together in one transaction. Do the same for an accelerator. “Create space” offers an ordinary standalone space, with no fictitious committee or roster. A steward can attach an existing space as a home after checking both sides. Enforce uniqueness in PostgreSQL. A home takes its default title from its unit. Preserve old codes and routes as aliases when names change. Replacing an active home requires an atomic handover. Retiring a group preserves its historical links and closes or routes outstanding work.

An accelerator may sponsor a project, convene calls and work with several committees. Sponsorship does not make it the decision maker on an issue. Each tracker specifies eligible responsible units. The same picker, queue and permission checks apply to every eligible unit, including committees and, where appropriate, accelerators. Do not classify every historical Jira option as a workgroup.

### What belongs where

* A page, draft and attachment live in a space. The space governs access to its content. Sharing a link across spaces never expands that access.
* A call has one host and may appear on several calendars. Hosting a call, attending it and holding office in the host unit are three distinct facts. Standalone project spaces can host calls under their own policy.
* An issue lives in a tracker. Comments, history and supporting workflow records follow the issue audience. A restricted attachment retains its own protections. References to restricted objects are filtered before returning titles, previews or counts.
* A product, specification, release, ballot and workgroup are structured references where those concepts apply. A page mention, subject label or meeting citation cannot create an assignment.
* A person can star a space, subscribe to calls or watch an issue. Those are preferences. They grant no access and create no membership.

An issue can have zero or more explicit links to spaces. An assigned group’s home is derived. A link to a project or accelerator can make the issue discoverable from that space without changing who can edit it. Show each destination once, with its kind and the relationship to the issue.

## 3. Issue search, routing and permission

A space can show issues through a saved query. Show that query as editable filters with an **Open in Issues** link. A responsible group's default is its assigned issues across visible trackers. A product space might show one tracker. An accelerator might show several specifications. A private project might show explicitly linked issues. A space with no issue relationship can omit the tab. These views store references and predicates, never copies of issues.

| What the user means | User-facing search behavior |
| --- | --- |
| Everything useful around Patient Care | In the masthead, `space:PC` uses PC pages, its calendar and its configured issue view. Show “Issues · Assigned to Patient Care” beside that group. |
| All issues assigned to Patient Care | In Issues, `workgroup = PC` resolves the workgroup ID, including FHIR and CDA. |
| FHIR work for either committee | `tracker = FHIR AND workgroup IN (PC, OO)` |
| A project that cited the issue | An explicit link filter, separate from assignment. |
| Topical feedback | A label filter, independent of tracker, group and assignee. |

The masthead and expanded search use the same definitions. Multiple spaces form a union within each result type with duplicate issue IDs removed. Ordinary query words still narrow that set. Show the actual scope when jumping to the workbench. Preserve existing saved searches for exact legacy space ownership as described in the migration. Never silently reinterpret them as workgroup queries.

### A transfer within FHIR

1. A reporter files feedback against FHIR Core. Stoke suggests Patient Care from the current context. The reporter confirms or leaves it for triage. The system creates the issue in the FHIR tracker.
2. A triager changes **Responsible group** from Patient Care to Orders & Observations. The server checks the actor against the current issue and tracker policy, verifies the destination is eligible and writes one version with the before and after values.
3. The issue leaves one workgroup queue and enters the other. The key, tracker, access scope, history, votes, page links, labels and assignee survive. A separate reassignment can change the person. Followers can see the routing event.
4. Under the assigned-group rule, current OO co-chairs can act immediately. Patient Care co-chairs lose that route to authority. Under the any-workgroup rule, the same people remain eligible across both assignments. There is no dual ownership or acceptance workflow.

### Configure actions at the tracker

Use a short list of named rules. Apply them to actions, then let the workflow constrain which transitions are currently valid. The defaults below are product recommendations for discussion, not a statement of official HL7 policy.

| FHIR feedback action | Suggested default | Available variation |
| --- | --- | --- |
| Read | Public for the public tracker | Restricted tracker with a named audience |
| File, comment, propose | Signed-in participant with read access | Restricted contributors |
| Set or change the responsible group | Current co-chair of the existing assigned group or tracker triager | Any current workgroup co-chair |
| Edit controlled fields, record a disposition, advance state | Current co-chair of the assigned workgroup | Any current workgroup co-chair or a named decision group |
| Route an unassigned issue | Tracker triager | Any current workgroup co-chair |
| Change tracker policy | Tracker administrator | Explicitly delegated administrator |

Keep existing narrow workflow exceptions such as reporter withdrawal and assignee response. Decide explicitly whether each chair rule includes chairs or interim co-chairs. Preserve existing rights during cutover until a steward approves differences. “Any workgroup co-chair” excludes an accelerator lead, an affiliate contact and a generic committee member unless separately eligible. A chair's role cannot open a private tracker without a matching read policy. Access to the space that links an issue is never sufficient.

For a write, authenticate the account, intersect any agent delegation, check read access, validate the action against the **stored** assignment and current appointments, then check workflow preconditions. Use the same decision to explain “Why can I do this?” in the UI. The server repeats it at commit. Serialize against relevant policy, identity, appointment and Task changes. Check time boundaries even when no record changed. A concurrent transfer or expired term must stop a stale approval. Do not allow a combined “assign to my group and approve” request to grant its own authority.

## 4. One person, many relationships

Create a Stoke account for each identifiable person imported from an authoritative source, including a leader who never appeared in the member listing and a contributor who has never signed in. A stable source account can support historical attribution even when its owner cannot yet sign in. An unresolved name in prose stays a mention pending identification. Avoid making a new account for every spelling, placeholder or anonymized author.

**Account state** is provisioned, claimed, suspended or retired. A provisioned person can appear in permitted directories, receive attribution and hold verified appointments. They cannot act until a verified login is bound. A suspended account cannot act regardless of valid appointments. A retired duplicate retains a protected redirect. A profile's existence, FHIR active flag and last sign-in date are insufficient proof of identity. Keep demo impersonation isolated from real authentication.

| Relationship | What to record | What it can establish |
| --- | --- | --- |
| Employee or other affiliation | Person, organization, relationship, dates, source | Directory context. Concurrent affiliations are allowed. End a relationship only when the evidence says it ended. Preserve its dates and history. |
| HL7 membership | Person or organization, granting body, class, effective dates, status and source | Verified membership benefits for that subject. Record a person's entitlement through an organization explicitly when applicable. |
| Affiliate relationship | Affiliate and HL7 International, with a distinct relationship for each member or representative | The body through which someone participates. Do not label every member organization an affiliate. |
| Unit participation | Person, unit, capacity and period | The roster for that unit. Distinguish a participant from an officer, an attendee and a subscriber. |
| Office | Person, unit, role, effective period and appointing authority | Current or historical leadership. Use the applicable tracker or unit policy to decide what it permits. |
| Organizational key contact | Person, organization, dates and verified designation | Manage that organization's representatives within the seat allocation. No automatic voting seat. |
| Voting designation | Person, represented organization or other eligible capacity, seat, period and authorizer | Eligibility for registration under the applicable ballot rules. A registration and the vote remain separate records. |

**Example.** Example Health has an organizational membership in HL7 International. Alex works there, Pat is its key contact and Lee is one of its designated voting representatives. Pat can designate representatives within the organization’s seat limit. Pat may also occupy a seat if separately designated. Alex can hold an individual membership at the same time. If Alex changes jobs, the individual membership, past authorship and unrelated committee terms stay with Alex. Review any rights that depended on representing Example Health.

Each relationship can carry its own evidence, visibility, source revision, effective dates and review status. Distinguish **reported** from **verified**. A leadership page can support a displayed listing with a source and observation date. Where a term is missing, show “Term unconfirmed” and seek confirmation before granting time-sensitive authority. An explicit open-ended mandate may be valid when the issuing authority says so. A blank date alone cannot establish one.

The directory is a view of these records. **People** can include contributors who have never been HL7 members. **Membership** shows actual membership and permitted organization listings. **Leadership** shows offices with their units and dates. Display “Member of HL7 International,” “Member through [affiliate]” or “Affiliation reported” as supported by the evidence. The People view also includes nonmembers. A leadership page can list just the officers of a larger committee.

**Balloting** uses the same verified capacities. A voter selects a capacity at enrollment. A ballot records the exact designation and authorization used. A key contact sees permitted coordination information and can fill seats. The voter controls their own response and following choice. Changing jobs, an account correction or the end of a term must not rewrite an existing vote. Recheck future eligibility under the ballot's rules and route ambiguous active registrations to ballot staff. Preserve the recorded identity and represented organization at close.

## 5. FHIR records and PostgreSQL enforcement

Keep existing FHIR references where their meaning survives. The profiles and codes below are proposed Stoke conventions. The R4 resources supply the underlying structure.

| Domain fact | Proposed representation |
| --- | --- |
| Person | One [Practitioner](https://hl7.org/fhir/R4/practitioner.html) with an opaque stable ID. Use it for authorship, reporter, assignee and all person references. Keep login bindings in the authentication service. Use Practitioner.telecom for permitted direct contacts and PractitionerRole.telecom for an employer-specific address. |
| Organization, affiliate, workgroup, committee or accelerator | [Organization](https://hl7.org/fhir/R4/organization.html) with typed identifiers, kind, aliases and lifecycle. Use `partOf` only for an actual hierarchy. An affiliate or sponsor relationship alone does not imply parenthood. |
| Individual membership, employment, appointment or designation | One [PractitionerRole](https://hl7.org/fhir/R4/practitionerrole.html) for each independently managed person–organization capacity. Separate co-chair and employee terms. Link evidence, trust state and optional seat or entitlement basis. |
| Organization membership or affiliation | [OrganizationAffiliation](https://hl7.org/fhir/R4/organizationaffiliation.html) identifies the registering body and participating organization, capacity and period. Store the authorized seat limit with the relevant membership agreement. |
| Space | Keep the existing [Group](https://hl7.org/fhir/R4/group.html) ID and space profile for page subjects and URLs. A single typed home-unit reference points to the Organization. Its inverse is derived. Optional, repeatable references describe project sponsors and related units independently of the official home. Any direct collaborators are a workspace team, separate from the unit's official roster. |
| Team or maintained access group | Separately profiled Group of people. Use an explicit scope and purpose. A role-based audience is evaluated from offices rather than a second editable chair list. |
| Tracker | Existing Basic with workflow, field set, prefix and counter. Attach a versioned action policy, read scope, eligible unit rules and optional default issue views. Space shortcuts reference trackers or saved searches in one direction. |
| Issue | [Task](https://hl7.org/fhir/R4/task.html) with required tracker reference, optional responsible-unit reference to Organization, individual assignee in `owner`, specification references, links and labels. Drop the editable space owner and duplicate free-text workgroup. Derive the displayed chip, code, facets and search postings from the reference. |
| Ballot and participation | Retain the [cycle, ballot, registration and submission distinctions](ballot-plan.md#the-words-on-screen). Record the source role and version used at enrollment. Keep imported Jira ballot artifacts traceable as historical records. |
| Evidence | Versioned records and Provenance for actual changes. Preserve actor, responsible human, delegated client, source and time. A protected administrative decision record stores the reason, affected versions and reversible changes. |

**Storage boundaries.** Use one authorized FHIR write path for domain facts. Keep sensitive login bindings and recovery factors in the authentication service. Protect private contacts, verification status and identity matches separately from public attribution. Never place secrets or private identifiers in a public Practitioner or rely on the browser to remove fields. A restricted profile may have only a minimal public attribution if publication is permitted. A shared profile URL resolves a permitted view, including for search, history, export and agent access.

Use PostgreSQL uniqueness for login issuer plus subject, verified source keys, active home links, and seat allocations. Enforce completeness of a unit and home together at transaction commit. Keep history of bindings and corrections. Maintain derived search columns and role lookups transactionally. Current-role lookup must check the effective instant and revocation state. A membership or leadership summary is rebuildable. It cannot become a competing authority.

New tracker scopes follow existing read filtering before counts, includes, suggestions, snippets, search ranking and paging. The engine already has Organization and PractitionerRole search. Verify the new references, OrganizationAffiliation support, profile constraints, write controls and indexes before advertising them. Do not expose protected affiliations through reverse chains or old snapshots.

## 6. Account administration through FHIR

Use FHIR operations from the first release. The initial admin client can be an agent helping a steward review a case. Later screens use the same operations. No agent needs SQL access, the identity provider's credentials or unrestricted FHIR writes.

### Administrative capabilities

| Who | Allowed work |
| --- | --- |
| Account holder | Verify additional addresses, choose primary contact, manage their own verified sign-ins with reauthentication, report a duplicate, request correction. |
| Identity steward | Provision, investigate, bind or recover a login through verified processes, suspend, merge, split, correct source associations and retire duplicates. |
| Membership or unit steward | Verify affiliations and terms within their remit. A roster editor cannot bind logins or merge people. |
| Organizational key contact | Designate representatives within that organization's active seat limit. Cannot administer another person's account. |
| Tracker, space or ballot administrator | Manage the relevant policy or resolve conflicts within that domain. The title alone provides no general identity powers. |

Authorize every operation against the acting human, delegated client, allowed operations and target scope. An agent with investigation access can receive a masked comparison. A separate grant is required for changes. For a login takeover risk, a merge, a split or a transfer of privileged authority, require explicit confirmation by an authorized human bound to the reviewed plan. An independent steward reviews conflicts involving the actor's own account or administrative powers. Agents may initiate verification but cannot read verification codes or impersonate the target. Existing demo agent tokens acquire no new rights.

### FHIR contract for people and administration

Use the same **Stoke FHIR R4 endpoint** for the UI, imports and delegated agents. Discovery starts at `GET /fhir/metadata`. Publish the applicable StructureDefinitions, SearchParameters, Questionnaires, ValueSets and OperationDefinitions there or through their canonical references. Follow Stoke's [scoped service conventions](../src/engine/service/README.md). A server advertising an operation still checks authorization on every call.

Use ordinary FHIR search and read for records. Use a [FHIR R4 operation](https://hl7.org/fhir/R4/operations.html) for an action that has to verify authority, make a decision or coordinate several writes. Keep identity-provider sign-in and delivery of verification challenges outside resource data. Enforce every protected write on direct resource requests and inside batches and transactions.

| Intent | Proposed FHIR interaction |
| --- | --- |
| Open a profile | `GET /fhir/Practitioner/p17` and `GET /fhir/PractitionerRole?practitioner=Practitioner/p17`. Follow authorized organization references and Bundle paging. |
| Find the people serving a unit | `GET /fhir/PractitionerRole?organization=Organization/oo&active=true&_include=PractitionerRole:practitioner`. For a particular day also constrain the effective period and role. The server evaluates authority independently. |
| Compare candidate identities | Public name search uses `Practitioner?name=…`. For sensitive identifiers propose `POST /fhir/Practitioner/$identity-candidates` with Parameters and a purpose, returning a scoped Bundle of minimum necessary candidates. It never binds them. Suppress private inputs in logs and links. |
| Inspect a person's permitted account details | Use the Practitioner reference in a protected administrative case. Expose lifecycle and masked binding descriptions only. Keep credential material out of FHIR entirely. |
| Correct a work email | [Scoped rehearsal](../src/engine/service/README.md#correct-a-private-work-email) uses `GET /fhir/Practitioner/p17/$work-contacts` then `POST /fhir/PractitionerRole/job-24/$correct-contact`. Review the employer and dates. Other jobs, memberships, login and history remain intact. |
| Verify a replacement contact | Propose `POST /fhir/Practitioner/p17/$verify-contact` with Parameters naming the intended use and contact. Initiate an out-of-band challenge and return a protected Task reference. The server records proof after the account holder completes it. Never return a secret to the agent. |
| Repair an account | Create a restricted administrative Task using the workflow below. Read the case and its version with `GET /fhir/Task/{id}`. Its authorized inputs, outputs, status and linked evidence describe what has been requested or decided. |
| Correct a completed decision | Open another scoped Task whose `basedOn` references the earlier case. Inspect its Provenance and versions. Reconcile subsequent changes before applying a correction. |
| Manage units, terms or policies | Use the same validated form and operation pattern on the relevant resource. Keep versions and scope checks on each edited Organization, PractitionerRole, Group and tracker Basic. Reserve privileged writes to the authorized operation handlers. |
| Reassign feedback | Use `Task/{id}/$populate`, `$validate-transition` and `$transition` with a workgroup reference answer. Determine authority from the existing Task, tracker and verified appointments. |

The new candidate operation accepts a single Identifier or ContactPoint, a coded purpose and any required case reference. The verification operation accepts a ContactPoint, a coded use and request ID. Its result is a reference to the verification Task. Describe inputs, output, cardinality and side effects in each OperationDefinition. Use `application/fhir+json`. Unsupported operations must remain absent from the CapabilityStatement. Keep the [standalone FHIR agent](../scripts/engine-agent.ts) as the pattern for a client that discovers its contract.

For example, after retrieving the current issue, its ETag and the populated form, use this proposed Parameters body for both validation and commit of the Patient Care transfer. The new answer is a reference. The assignee, labels and space do not need to be posted. The server determines the actor from the credential.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {"name": "transition", "valueCode": "assign-group"},
    {"name": "questionnaireResponse", "resource": {
      "resourceType": "QuestionnaireResponse",
      "questionnaire": "https://stoke.exe.xyz/fhir/Questionnaire/assign-group|2",
      "status": "completed",
      "item": [
        {"linkId": "workgroup", "answer": [{"valueReference": {"reference": "Organization/oo"}}]}
      ]
    }}
  ]
}
```

**A repair is a protected FHIR Task.** Use an internal identity administration workflow with its own tracker and read scope. Generic issue lists, people search, notifications, analytics, subscriptions and agent access cannot reveal these cases. Even a public reference to an administrative case is disallowed. Store proposed values and evidence in restricted QuestionnaireResponses. Bind the reviewed plan to the case version, affected resource versions, source bindings, expiry, reviewer and a digest of the exact changes. The Task's status and business status capture progress. Preserve actual changes and the acting Practitioner and Device in Provenance.

**Implemented locally.** A signed identity steward can [open and inspect a protected review](../src/engine/service/README.md) and call `GET /fhir/Task/{id}/$identity-impact` on an open case. The comparison shows the referenced Practitioner versions, configured binding presence, eligible work contacts, and counts and examples of selected direct public links. A warning flags differing read permissions without disclosing private scopes. Check the import ledger, login provider, grants, ballots and private work separately. This operation has no authority to transfer a login, permission or activity record.

The proposed workflow extends [Stoke's current transition contract](workflows.md#submit-through-the-api-or-an-agent). Today the generic create form expects a space, the scoped service handles existing issue transitions and the demo admin routes reject agent credentials. Implement tracker-scoped creation and case delegation, including read filtering and operation metadata, before enabling these actions. Never insert a dummy space to satisfy the old contract.

1. An authorized steward or delegated agent calls `GET /fhir/Task/$populate?tracker=IDENTITY`. Use the returned Questionnaire and initial QuestionnaireResponse. Choose the operation and supply references, evidence and reason. Populate forms per operation, including provision, link, detach, suspend, replace contact, merge, split and correct.
2. `POST /fhir/Task/$create` creates a review case. A request ID prevents duplicate cases. This does not change either account. The server calculates the impact using a consistent snapshot. The case lists affected records by category and protected references to detailed results. Return a redacted blocker if an affected record needs review by another steward.
3. Read the case and ETag. Use `GET /fhir/Task/{id}/$populate?transition=apply` for the exact current plan. An authorized human records any necessary approval through the `approve` transition using a human session. Approvals bind to the plan digest and affected versions. Changing the plan invalidates them. A delegated Device cannot supply its own approval.
4. To check the proposed action, `POST /fhir/Task/{id}/$validate-transition` with Parameters containing the transition code and completed QuestionnaireResponse. Use the current Task ETag in `If-Match`. Return an OperationOutcome with actionable issues and item expressions. Validation rolls back. It reserves no right to apply.
5. Apply through `POST /fhir/Task/{id}/$transition` using the same body and precondition, with a stable `Idempotency-Key`. Check authority again, lock affected identities and enforce all versions, including relationships, in the transaction. Return the resulting Task and its ETag. Persist its outputs and Provenance with the changes. Any external revocation or delivery uses durable retry with an immediate local access cutoff. Track outstanding external work explicitly.
6. After a lost response, reuse the identical key and request. Check current read rights before replaying a receipt. Use 428 for a missing precondition, 412 for stale state and 409 for a conflicting decision or request-key reuse with a different body. Failures return OperationOutcome. Re-read and repopulate after a conflict.

Here is a synthetic `POST /fhir/Task/$create` body. The new identity tracker and its Questionnaire are proposals. The client takes the versioned canonical and link IDs from the populated form.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {"name": "requestId", "valueString": "35f1b1ed-ed06-4f58-bf97-627c978e8945"},
    {"name": "tracker", "valueString": "IDENTITY"},
    {
      "name": "questionnaireResponse",
      "resource": {
        "resourceType": "QuestionnaireResponse",
        "questionnaire": "https://stoke.exe.xyz/fhir/Questionnaire/identity-review|1",
        "status": "completed",
        "item": [
          {"linkId": "action", "answer": [{"valueCoding": {"system": "https://stoke.exe.xyz/fhir/CodeSystem/account-action", "code": "merge-people"}}]},
          {"linkId": "retain", "answer": [{"valueReference": {"reference": "Practitioner/p17/_history/9"}}]},
          {"linkId": "retire", "answer": [{"valueReference": {"reference": "Practitioner/p82/_history/4"}}]},
          {"linkId": "evidence", "answer": [{"valueReference": {"reference": "Task/verification-46"}}]},
          {"linkId": "reason", "answer": [{"valueString": "Confirmed duplicate after an employer change"}]}
        ]
      }
    }
  ]
}
```

If both accounts have registered on one ballot, a validation failure could return the following resource to a reviewer allowed to see that conflict. An identity steward cannot decide which vote counts.

```json
{
  "resourceType": "OperationOutcome",
  "issue": [{
    "severity": "error",
    "code": "conflict",
    "details": {"text": "Ballot staff must resolve overlapping registrations before these accounts can be merged."}
  }]
}
```

Provide the Questionnaire for each action, typed references and coded answers, validation examples, worked requests and agent guidance in the first delivery. A replacement contact references a verified challenge and specifies permitted uses. Ending employment identifies a PractitionerRole version and effective date. A split identifies source bindings and periods to reassign. Reject arbitrary flags such as `isMember` or `isChair`. A grant requires evidence and the authorized steward for that domain.

### Four account repairs

**New job, new address.** Add a separate dated employment role. Keep simultaneous employments and memberships independent. An ended role stays visible to authorized readers and stops granting current authority. Add and verify the new address before making it primary. Separate contact, sign-in, recovery and notification uses. Retire the old address from each applicable use and stop sending there. End the former employment term, start the new one and review employer-dependent seats, grants and login bindings. Preserve unrelated individual membership, elected terms, authorship and personal settings. A new employer domain proves no affiliation or seat. A recycled mailbox cannot claim the previous owner's history.

**Lost access to the old mailbox.** Allow a still-bound strong sign-in or an independently verified recovery case. When compromise is suspected, suspend affected sign-ins and revoke sessions and tokens immediately. Verify identity through an authorized process before adding a new login. Send appropriate security notices without disclosing the new contact to an untrusted mailbox. Neither a name match nor possession of the new address is sufficient.

**Two accounts for one person.** Review both source histories and choose a surviving ID. Inventory verified logins, contacts, memberships, roles, private grants, organizational seats, active ballots, settings, subscriptions, drafts and pending edits. Agree on each conflict. Rebind only verified identities, revoke existing sessions, API tokens and personal feed secrets as needed, and re-evaluate rights. Never automatically combine permissions or import another login as a recovery factor. A duplicate registration or conflicting legal capacity goes to ballot staff. Resolve conflicting private settings and drafts without overwriting either copy.

Keep the original IDs on signed records, source evidence, past votes and immutable attribution. Resolve former IDs to the survivor for authorized profile navigation and aggregate person queries. New writes use the survivor. A historical alias alone never authorizes a request. Persist the source-to-person decisions and old ID mappings so a refresh cannot recreate the duplicate. Detect cycles, lock both accounts in deterministic order and serialize against claim, grant and ballot writes.

**A mistaken merge or shared historical identity.** Suspend questionable bindings first. A split plan can reactivate a former ID or provision another person and allocate individual source accounts, logins, contact records and relationship periods. Attribute historical records by source and interval. Hold ambiguous records for review. Keep post-merge actions with their recorded actor unless a documented correction supplies evidence. Publish a correction alongside sealed records. Revoked credentials stay revoked. Rebuild affected indexes and check access as each resulting person before closing the case.

### First UI after the API

Start with **Find a person → Compare accounts → Review impact → Confirm → Receipt**. Show source, dates, verification and the proposed survivor side by side. Put blocked decisions first. Offer a timeline and “Correct this change” on the receipt. A self-service **Contact and sign-in** screen handles the common job-change case without an administrator. A unit's **People** screen manages terms. A tracker's **Permissions** screen previews an action as a particular person on a particular issue and explains the rule without impersonation.

## 7. What changes in Stoke

| Today | Proposed change | Improvement |
| --- | --- | --- |
| The wiki and Jira importers can reuse a Practitioner by display name. Membership is a separate snapshot. | Cross-reference source identities to a canonical person and keep independent sign-in bindings. | A new job or a new login does not create a new career. Two people with the same name can stay separate. |
| Leadership listings, public terms, private rosters and ballot roles can each tell a different story. | Store each verified appointment once. Derive permitted directory, roster and policy views from it. Preserve unverified observations separately. | A correction reaches all dependent screens. A public edit cannot grant access. |
| Workgroup labels become search tokens. The importer also picks a space owner, sometimes a fallback. | Assign a stable organization reference within the tracker. Resolve names and codes at the input boundary. | Renames preserve identity, and responsibility works without a legacy wiki match. |
| Issue authority follows a space roster, while scoped discovery can follow a different field. | Apply the tracker's action policy to the current assignment. | Routing, visible queue and decision authority use the same fact. |
| Different space keys imply different issue filters in client code. | Use named, inspectable issue views attached to spaces. | An accelerator can span specifications without special cases. |
| Some downstream consumers call the space owner “workgroup”. | Separate responsible unit, tracker and linked workspace throughout. | Reports and notifications describe the relationship they actually measure. |

### Migration evidence

The [read-only inventory](../scripts/community-model-audit.ts) examined current public Jira Tasks in an isolated native clone and the local community export. These are different snapshots. The source inventory checks flattened fields and explicit restrictions. The production import must still apply all security vetoes, including raw revisions and subsequent restrictions. These counts are diagnostics, not authorization to publish.

| Public clone | Issues | One known workgroup label | Matched an existing home candidate | Assigned without a matched home | Unassigned |
| --- | ---: | ---: | ---: | ---: | ---: |
| FHIR | 53,269 | 52,620 | 49,838 | 2,782 | 649 |
| CDA | 2,213 | 2,168 | 2,168 | 0 | 45 |
| Combined | 55,482 | 54,788 | 52,006 | 2,782 | 694 |

* Across all 161,196 imported public Jira Tasks, the current workgroup, tracker and legacy space projections matched their stored values. The other five trackers had no Work Group field values. Do not make assignment mandatory for them. No FHIR or CDA Task in this sample had a free label. Test tags with additional fixtures and the other trackers.
* The flattened source had 53,325 FHIR and 2,213 CDA issues after the inventory's filters. All 54,843 populated assignments used one of 44 recognizable codes. For 55,482 shared keys, **55,479 assignments agreed**. In the other three the source had a later modification timestamp and supplied an assignment absent on the clone. It also held 56 additional keys. Reconcile by revision and access, never by totals alone.
* The 44 codes include committees, regions and a leadership designation. Code recognition establishes the legacy value only. For example, “HL7 Director” needs an explicit routing decision. A missing wiki home is not grounds to drop an issue or grant a random group's chairs authority.
* The local directory contained 1,063 person rows for 1,061 distinct person source IDs and 361 organization rows for 341 distinct organization source IDs. Four normalized person name strings each matched multiple source IDs. Five organization keys had multiple labels. Preserve the listing evidence.
* There were 255 leadership rows across 43 units and 199 distinct contact IDs. Of those IDs, 166 also occurred among directory people and 33 did not. Forty-two occurred in multiple units. Forty-eight role rows had no term end. These are source-ID comparisons. They establish neither unique natural persons nor current eligibility.

### Import contracts

Source-specific details stay in adapters. Require each adapter to emit a stable source namespace, source key, revision or observation time, evidence pointer, entity kind, field ownership and audience. Keep raw evidence in its original protected archive. Support a review queue for incomplete and conflicting facts. A missing field can remain unknown. Do not turn uncertainty into a new permanent business concept.

| Input | Adapter changes | Cases to hold for review |
| --- | --- | --- |
| [HL7 directory](../scripts/directory-demo.ts) and leadership | Ingest source records into the person, organization and relationship model before deriving the directory. Keep the affiliate code, record kind and source ID together. Join listing contact details by position only within a snapshot. Join a leadership contact across sources only using a documented common namespace or verified mapping. | Conflicting profiles, unclear membership class, unconfirmed term dates and leadership-only entries. Create a provisioned person for an identifiable leader even without a member listing. |
| [Confluence](../scripts/port-confluence.ts) | Bind source user keys to person IDs. Preserve page IDs, titles, prior URLs, authors, history and restrictions. Map spaces using reviewed IDs, including project and administrative spaces. | Name-only mentions, missing user keys, suspected reused accounts, ambiguous space matches. Keep unresolved text attributable to the source. |
| [Jira](../scripts/mirror-jira.ts) and [field replay](../src/workflow/replay.ts) | Map project to tracker, source issue ID and keys to Task, and raw `work_group` code to an eligible unit. Preserve labels, specification, links, actor, history and old keys separately. Stop assigning `jira-other` to new issues. | Ambiguous or multiple assignments, obsolete units, embedded titles, changes made independently in Stoke. Preserve evidence and leave the current assignment unresolved until reviewed. |
| [Calls](../scripts/import-calls.ts), attendance and meetings | Map stable host and list IDs to units and space calendars. Import meetings and attendee observations separately from appointments. | An alias shared by several series, a guest, a missing attendee identity or evidence only in minutes. |
| [Ballot records](ballot-plan.md) | Preserve historical tracker keys and links. Migrate verified registrations and appointments only from authoritative sources. Preserve capacity and source version at decision time. | Duplicate participation, disputed seat or ambiguous identity. A Jira label, directory listing or imported demo appointment cannot create a live vote. |

### Sequence and cutover

1. **Establish the identity registry and repair API.** Reserve opaque IDs, create verified source bindings, and stage suspected duplicates. A matching name, employer, email or alias is a suggestion only. Test claim, merge and split using synthetic records before linking people to privileges. Keep private contact information outside the public demo.
2. **Create the institution directory.** Review the 44 code mappings and independent unit and accelerator lists. Make each workgroup and accelerator with its existing home or a new minimal home. Use reviewed publication settings. Do not create workgroups merely to absorb unmatched spaces or invent a chair to populate a blank roster.
3. **Load memberships, offices and access evidence.** Keep observations separate until certified. Reconcile current terms with trusted sources. Rebuild directory, roster, attendance suggestions and entitlement views. Resolve conflicts with an explicit field owner. A complete authoritative feed may end a source-owned relationship under its rules. A missed or partial refresh cannot erase a human correction.
4. **Migrate trackers and issues in shadow.** Stage stable references and tracker policies. Compare old and proposed permissions for representative people and all affected units. A missing appointment denies the role-based path. Keep private exceptions in their original protected scope until equivalent controls are verified. Never flatten restricted history into a public tracker. Preserve the current operating path while any unexplained access expansion remains.
5. **Switch readers and writers together.** Update forms, issue drawer, workflow checks, mentions, notifications, calendar, policy evaluation, agent prompts, FHIR definitions, inclusion and search plans, exports and reports. Use one command path for the UI and agents. Build new indexes from versioned source records, catch up intervening writes, verify then publish one generation. Invalidate affected cursors, sessions and permission caches. Retain a tested restoration point and replayable changes.
6. **Retire duplicate writers.** Stop name-based identity reuse, editing parallel rosters, assigning owners from space names, and writing workgroup strings as independent state. Preserve historical URLs, issue keys, wiki redirects, imported versions and attribution. Resolve literal old ownership filters through a labeled historical mapping. Convert saved views only when intent and result parity are established. Otherwise present a review with the proposed replacement and its differences.

On refresh, upsert by source identity and version. Ignore an identical replay. Protect corrections and prior merge decisions through durable mappings. Detect an older source arriving late or a source identifier being recycled. Compare the previous import, new source and current Stoke record before overwriting a field. Once Stoke is authoritative for a field, an external discrepancy goes to review. A partial batch never becomes the active directory or a source of privileges.

## 8. Acceptance before rollout

| Test | Required result |
| --- | --- |
| Account with no login, then first sign-in | Same person ID, history, directory link and verified terms. An unverified login cannot claim it. |
| Same name, changed employer, recycled address | Distinct people remain separate. Old recovery paths stop working. Existing authorship survives. |
| Merge, reverse, split and reimport | No silent privilege union, orphaned links, duplicated seats or changed historical votes. Concurrent claims and stale plans fail safely. |
| Person profile | A byline, mention, directory listing, appointment and assignment all lead to the same permitted profile. A job change preserves that destination. |
| Committee and workgroup | An eligible committee can receive a transfer from a workgroup using the same field. Policy checks follow the new group. Its formal classification survives. |
| Shared project | Two groups can sponsor a standalone space. Removing one link preserves both official homes, issue assignments and the project’s access policy. |
| Workgroup, accelerator and standalone space | One home for each required unit. A project can exist alone. A rename preserves routes, references and access. |
| FHIR reassignment under both policy modes | Stable issue ID, audience and history. Authority follows the selected policy. A stale approval fails. No label, link or space shortcut changes authority. |
| Membership and appointments | Expiry, suspension and revocation affect the next decision. Previous attendance and certified votes remain intelligible. Duplicate or conflicting official records fail closed for the disputed authority. |
| Privacy and search | Anonymous, signed-in, member, co-chair, manager and delegated-agent checks cover direct reads, chains, includes, snippets, counts, links, exports, history and notifications. No disclosure of hidden records or relationships. |
| Import and recovery | Replaying a complete snapshot creates no duplicates. Missing data remains explainable. Restore and reindex reproduce the same assignments and permissions. Reconcile every key, including excluded records in a protected report. |
| Performance | Compare like-for-like before and after on the same snapshot. Exercise the directory, profile, workgroup queues, mixed search, transfers, reads during role churn and concurrent writes. Measure p50, p95, p99, error rate and visibility correctness under load. |

**Recommended first delivery.** Start with the private identity registry, reviewable account repairs, verified appointment sources and unit directory. Then move issue authority into trackers using the shadow comparison. Keep the current administration and demo routes until their replacements pass the checks. The proposal intentionally leaves the live data and existing permissions untouched.

### Reproducing the inventory

Use a private local copy of the community export and a disposable PostgreSQL journey clone. The first two commands only read SQLite. The third uses a public reader and a read-only repeatable-read transaction. Store any intermediate listing privately.

```sh
bun scripts/community-model-audit.ts directory "$COMMUNITY_DB"
bun scripts/community-model-audit.ts source "$COMMUNITY_DB"
bun scripts/community-model-audit.ts issues
bun scripts/community-model-audit.ts links
```

For the key comparison, run the following query on the same isolated clone. Pipe tab-separated rows with no headers into `bun scripts/community-model-audit.ts source "$COMMUNITY_DB" --compare`. A dash represents a missing workgroup. Compare modification times separately when resolving exceptions.

```sql
select upper(substr(key,11)), coalesce(workgroup,'-')
from task_listing join index_state on slot=active
where not deleted and scope='public'
  and key ~ '^Task/jira-(fhir|cda)-[0-9]+$';
```

### Reviewed links from old bylines

The [steward workflow](../src/engine/service/README.md#approve-or-retract-an-imported-byline-link) now supports a reversible link from an eligible inactive Confluence author to a reviewed profile. The private build matches an exact source key and pins both full public Practitioner heads. The server checks both heads again and excludes a source with a configured login binding. An independent steward reviews the impact through FHIR and confirms or retracts the link. [Export the decisions](../scripts/community-case-navigation.ts) into the existing private navigation overlay before rebuilding. A published redirect takes effect on the next reviewed build. An approval leaves the original byline, authentication, grants and ballot history intact.

R126 compared all 3,860 public Practitioner heads in the upgraded Woodear copy to the pinned R121 profile input. Every corresponding digest matched. Only the 400 synthetic load readers were absent from Woodear. R121 contained 83 already matching identities, three missing records and five distinct empty placeholders without page credits. There were zero eligible new links. Approval, publication and retraction were verified with fixtures. Never infer a link from a name or an Unknown placeholder alone.
