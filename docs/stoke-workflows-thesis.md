# One workspace, seen from both sides of a request

Design proposal · Companion to the [manifesto](stoke-manifesto.md), [composition thesis](stoke-thesis.md) and [balloting note](stoke-balloting.md)

**A project lead should be able to run a project from its page. A work group should be able to meet its obligations without visiting every project page.** The same request makes both possible.

Consider a Tuesday call. Devices owes another project a PSS review. Its own IG proposal is with FMG. A tester is waiting for an answer from Devices, and the group has a question for Patient Care. The chair needs to know what to discuss, what to chase and what can wait. A list of everything mentioning Devices won't answer any of those questions.

## Design the workspace around the direction of work

| Where I start | The question I bring | What should be one step away |
|---|---|---|
| My work | What can I do in my next twenty minutes? | Answer, assign, tick off or return to a draft |
| A group queue | What do we owe others? | Claim the request, put it on an agenda or answer as an authorized representative |
| A project page | What are we waiting for? | See the requests sent, missing answers and exactly what was submitted |
| A meeting | Which of those questions can we settle today? | Work on the actual items, then preserve what happened |
| A registry or event index | Which projects or tracks exist? | Open any one, even when its lead hasn't completed the paperwork |

**A queue is a view. A meeting is a place to act. The request stays with the work.** Once a chair records a PSS response in the meeting, it should leave the group's open queue, update the sponsor's count and stay visible in the record of the meeting. That is one action, with three readers.

The same idea applies to a two-line ask. If Devices asks Patient Care to clarify an issue, responsibility for the fix stays with Devices. Assignment, consultation and transfer need distinct actions. A contributor should never have to choose a new tracker just to get advice.

## How much structure does this need?

Start with the smallest thing that preserves the independence people need.

- A paragraph or a table needs only its page. People can organize a wiki however they like.
- A personal reminder in minutes can be a line. Show it in the person's inbox. Keep a useful route back to its context.
- A shared piece of work that needs an owner, discussion and state can be an issue in its own right.
- If someone must answer independently about something that already exists, link their request or answer to that thing. Five reviewers can answer separately about one revision. A participant can register two systems for one track.
- When the results depend on other people's choices, let the shared process enforce those rules. Ballot eligibility and overall votes need stronger guarantees than collecting answers to a poll.

This is also a limit on generalization. A new group should be able to change its minutes template and queues without permission from a developer. It should not be able to redefine what constitutes a valid HL7 ballot by editing a template.

## What groups configure, what HL7 maintains

A chair should be able to borrow another group's agenda, change the headings and point its live lists at the local queue. An event organizer should be able to reuse last year's track setup, with an explicit check on dates and destination groups. Neither operation should copy last year's decisions or participants.

HL7 should maintain a small number of named processes with versions. An administrator selects *FMG proposal review* and sees the required information, who receives it and what counts as a response. The team responsible for that process tests its transitions, authority and exceptions. A review already underway should retain its rules unless someone explicitly migrates it.

The product should make common changes easy before investing in a general workflow designer. Try configuring a second group's minutes, a second event and a second submission route. Compare which controls were actually needed.

## The FHIR promise, made testable

For an IG review, keep one Composition and a Task focused on the submitted version. For a PSS, keep the parent Task and child review Tasks for the selected groups. A Questionnaire can ask for the reason for a decision. The completed QuestionnaireResponse and Provenance preserve the answer and actor. A track and its participation responses already have separate identities. These cases can share a queue without sharing one storage shape.

A receiving queue needs a responsible group distinguishable from the sponsor and the individual doing the work. Use the receiving space for a review Task when that is its actual home. Preserve the sponsor through the target link. Bind the role check to the deciding group. Keep an unanswered request discoverable if no member has claimed it. Never compute “everyone replied” from just the replies that arrived.

**Every action should have a second client.** Give a human a link and an agent that same link with a narrower grant. Can both find the source version, see the outstanding question and allowed next actions, prepare the same response and verify what changed? Test a stale version, duplicate send, missing permission and an agent allowed to draft but forbidden to publish. This is how we find logic that accidentally lives only in React.

## What to try in the clickable mockup

The local walkthrough uses invented data and interchangeable roles. The process shortcuts in the sidebar are for comparing examples. They need not become permanent product navigation.

1. **Submit, then edit.** Send the IG proposal to FMG, change the text and compare. Open Group requests and return the old revision with a reason. Go back to the proposal.
2. **Run a meeting.** Assign a pilot issue, ask another group a question, add a personal action and use Agent preview to prepare follow-up. Publish. Change the issue again and compare the live agenda with the saved copy.
3. **Review a project.** Ask five groups to review a PSS. Reply from Group requests. Try a disagreement and start a second round. Check what survived.
4. **Run a track.** Accept Home Monitoring with the missing kickoff visible. Register a third system and submit a report. Find FMG's review in Group requests. Return the report and check that the track remains accepted.
5. **Reconcile feedback.** Close the ballot as coordinator. Resolve one issue as Devices. Withdraw its negative as Alex. One negative remains and the original close record survives.
6. **Publish.** Start from a separate release with prior evidence. Follow the WG decision into FMG review, a simulated TSC poll and publication. Try a failed poll as well.

The mockup demonstrates handoffs and screen behavior. It has no FHIR persistence, authentication, real agent, notification delivery or policy enforcement. Its separate release example and illustrative voting rules cannot establish publication readiness. Its page editor is a sketch. An ordinary wiki page still needs a way to start a review later, and the personal view needs testing with real workloads before deciding how to rank assignments versus projects.
