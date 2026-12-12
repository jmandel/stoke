# Designing Stoke around the work

Companion to the [manifesto](stoke-manifesto.md) · Proposal, December 2026 · Examples describe the intended product. [Current implementation](../README.md)

## One morning in Stoke

You're chairing a work group. Last Friday you opened the minutes and chose **Start next meeting**. Today you open the new page. A colleague has added two items under the group's usual headings. Between them you type a paragraph and paste a link to a test report.

One item is an IG proposal. You open the submitted revision, read the changes and ask for a narrower scope. The author sees your request on the proposal. The other item is a bug. You assign it to an editor. You jot down a small follow-up for yourself.

After the call your agent drafts a summary with links to the two outcomes. You correct a sentence and publish. The author and editor got their assignments during the call.

**The page gave the meeting its shape. The work had a life outside the meeting.** That's the relationship I'd build the rest of Stoke around.

## Three ordinary things people do

| When people want to… | Give them… | What stays together |
|---|---|---|
| Make something together | A **page** | One shared text, its authors, discussion and revisions |
| Collect an answer from each contributor | A **form** | The questions asked and each person's separate answers |
| Get something done | An **issue** | Responsibility, next steps, discussion and outcome |

These are design rules. On screen, use the community's words. **New** on a work group home offers *Blank page*, *Minutes*, *IG proposal* and *Report a problem*. A track offers *Sign up*. A triager can work all day in an issue list without opening a wiki.

**The key move is to separate a thing from a request about it.** The proposal is a page. “FMG, please review revision 7” is work. So is “Please review this report” when the report is a form response. An ordinary bug already is work. It needs no companion page or extra review issue to get started.

That gives us two simple ways to put things together.

- **Show it here.** Put an issue, an answer or a filtered list in a page. The same item can appear in a personal inbox, group queue and agenda. Open it or act on it in place. One change updates all three.
- **Ask someone.** From the thing you're looking at, ask a person or group to act. They get the context, a next step and a place to answer. You get a visible outstanding request and the result. A casual mention can stay a mention.

## What the proposal author actually sees

```text
IG proposals  /  Home monitoring                            [Edit]

Home monitoring
Sponsor  Devices       Lead  Sam Lee       PSS  View project

FMG is reviewing revision 7. You have newer edits.
[See what FMG sees]  [Compare changes]  [Withdraw submission]

Scope
We want implementers to be able to …

An example from our pilot
[diagram]
```

The author added that last heading. The template supplied a few index fields and suggested an outline. The writer can delete the suggestions. **Submit to FMG** checks the essentials and identifies anything missing. FMG can require a reason for returning it. A later submission keeps the same URL and shows reviewers what changed.

An approved revision stays available while authors work. The index can say *Approved v7 · newer draft*. A typo fix needn't go through the same policy as a change of realm. Start by flagging every change and let the responsible group decide which changes require another review. Keep the shared draft distinct from the published revision.

## How a group builds a process

Start on the actual **IG proposals** index. The person maintaining it makes three choices.

1. **What does “New proposal” start?** Choose a page template. Declare Sponsor, Lead and PSS once, then select them as columns. For an application with prescribed answers, start with a form instead.
2. **What happens on Submit?** Choose the shared FMG review workflow, its reviewing group and the submission checks. Preview the exact request FMG will receive. On an ordinary wiki template, leave this blank.
3. **What should we see here?** Save a list with sponsor, current review, approved revision and linked PSS status. Include unfinished or missing values visibly. Let another group embed that list or save its own filter.

The button and the list share the same source so a missing label can't hide a new proposal. The review status comes from the request. Typing “Approved” in the page has no effect on it.

A group can copy this setup with different prose and its own queue while sharing the review rules. Copying an event should bring templates, forms and views, with a preview of dates, roles and destinations to replace. Leave last year's people, submissions and decisions behind. Start with these concrete reuse operations and see what else groups actually repeat.

## Can it run HL7?

The following are product tests. Each includes an agent task that should work from a Stoke URL and a scoped grant.

| Job | What a person should be able to do | What they could delegate |
|---|---|---|
| Run a Connectathon | Create the event and track spaces. Leads write scenarios freely. Staff accept tracks. Participants sign up per system using roles on the track. Leads submit structured results. FMG can return the evidence for clarification without reopening track acceptance. | Check every track for missing kickoff details, changed roles affecting sign-ups and missing evidence. Draft questions for the relevant leads. |
| Develop an IG proposal | Coauthor the page above, link its PSS, submit, revise and retain a citable approved edition. | Compare the submitted text with the last approval and draft a summary for reviewers. |
| Keep minutes and maintain a wiki | Write freely, reuse boilerplate, record attendance and quorum, cite decisions and carry open actions forward by reference. Keep a plain reference page indefinitely with no process at all. | Prepare an agenda from open requests and the last meeting. Keep proposed notes distinct from recorded decisions. |
| Manage everyday work | File a bug, prioritize it, assign it, set a due date, ask another group for input and keep ownership. Transfer responsibility separately. Save a personal queue. | Find unanswered requests and show which ones have received comments since the request. Let the assignee judge whether the answer suffices. |
| Reconcile FHIR feedback | Work through a large filtered list. See the ballot, proposed disposition and outstanding negatives. Record decisions, apply changes, publish and reopen with history. | Prepare a reconciliation report with links to unresolved cases and counts that reconcile with the queue. |
| Review a PSS | Ask five groups about the same revision. Each gets its own review. The sponsor sees three agreements, one opt-out and one outstanding response. | Check the requested roster against replies and draft the remaining reminder. |
| Request publication | Complete a prescribed application. Cite the WG decision and exact artifacts. Route through management review and a time-limited TSC poll. | Check that the evidence refers to the release being submitted and flag mismatches for a human. |
| Join an unfamiliar project | Start from a guide, a file or a link in Zulip. Find the owning group, current work, next meeting and how to participate. | Collect relevant links with sources. Distinguish a direct reference from two things mentioned on the same page. |

## Why FHIR earns its place

The clearest demonstration is **Submit to FMG**. The writer clicks one button. A second client can tell what happened without scraping the screen.

1. The page remains a `Composition`. Its published revision is addressable. The review is a `Task` whose [focus](https://hl7.org/fhir/R4/task-definitions.html#Task.focus) identifies that revision. The reviewing space supplies the queue. A form submission can occupy the same position as the page.
2. Stoke's shared workflow supplies the permitted actions. A `Questionnaire` describes what each action asks. A person sees the form. An agent can inspect its definitions, prefilled answers and constraints.
3. The proxy checks the actor, permissions, version and answers. A FHIR transaction records the Task change, `QuestionnaireResponse` and `Provenance` together. The original page text stays where it was.
4. The proposal header and FMG queue read the same request. Preserve each round. Derive the latest approval separately from the outstanding review. Keep a stable link for finding all rounds by page ID if version-specific reference searches prove insufficient.

This reuses the [workflow engine](workflows.md) for requests about different things. The novel work is connecting the existing editors to those requests and making the result easy to find. FHIR supplies resources, references, search and history. Stoke must publish its profiles, workflow conventions and operations so other clients can interpret them. A plain FHIR server won't infer HL7 governance.

### An agent is a client from day one

A feature is ready when a person and an authorized agent can each discover it, use it and verify the result. Extend [today's agent support](security-model.md) with a repeatable test.

- **Start with a link.** Resolve the resource, revision, relevant discussion, live list contents and available actions. Report incomplete results and missing access. Treat imported text as content, never as permission.
- **Prepare the same change.** Use the same forms and rules as the browser. Show a diff and affected records. A chair can delegate agenda drafting without delegating publication or a vote.
- **Commit within the grant.** Check every resulting write. Reject stale changes and make retries safe. Return links to the result and history, including both the person and the agent. An agent can prepare a vote summary. It cannot infer the group's decision from the transcript.

## What to keep small, and what to take seriously

Keep trackers for shared queues, keys and workflow bindings. Give admins one editing surface over existing definitions. Keep page templates, ordinary sign-ups and inline actions lightweight. Defer a universal record type, a second workflow engine on page properties, a separate layout language and an event automation builder.

The hard parts deserve early tests. Can a reviewer find the exact text, embedded material and file versions considered? Can a group protect its membership and act across space boundaries? Can a restricted answer stay out of search, caches, exports and agent reads? Can the list show every proposal even if review creation failed? Today's open identity and reads are prototype assumptions. Binding approvals and confidential work require stronger controls.

**First build three small demonstrations side by side.** Run an ordinary issue queue from a meeting page. Submit a collaboratively edited proposal and change it during review. Run one track from sign-up through report review. Give a second client only a link and a limited grant for each. If each demonstration needs its own storage model, special inbox or separate agent API, revisit the design.

---

### Evidence behind the choices

Local Dec 12 exports, read-only. These counts describe the sample, not how often people want a feature.

- [Connectathon research](connectathon-design.md) found 10 of 26 tracks missing kickoff dates and 25 rows in the event index. The index must include incomplete tracks.
- In Jira `issues.data.changelog.histories[].items`, 3,801 FHIR issues entered Waiting for Input from a different nonempty status, 451 more than once. A visible outstanding question matters beyond the status label.
- Confluence `attachments` has .docx, .xlsx or .pptx files on 10,393 distinct pages across 115 spaces. File handling is part of replacing the wiki. The export contains metadata only.
- Joining Confluence `page_refs` of type jira by exact value to exported Jira issue keys gives 13,733 distinct pages. Of those, 3,050 also contain both fhir-url and zulip references. Co-occurrence is a discovery hint.
- See the [original six stories](design-space.md), [current FHIR mapping](fhir-design.md) and [earlier review](design-review-codex.md) for more evidence. This proposal changes the earlier recommendation for IG proposals. The need to coauthor arbitrary prose makes a page with a review request the better default.
