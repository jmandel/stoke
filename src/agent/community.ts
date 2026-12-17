// Shared by the two guides and the browser. Never put directory records,
// personal ballot positions, access grants or credentials in a handoff.
import { sectionUrl } from "./llms-sections";
import type { AgentTarget } from "./targets";

const topics = {
  administration: {
    title: "Space administration",
    path: "/admin/spaces",
    tasks: [
      ["Plan access", "Help me choose a space audience and managers. Explain who would gain or lose access."],
      ["Set up a group", "Walk me through creating a reusable group and verifying its access."],
    ],
    help: `Open Space administration from the space directory with Manage spaces. Members & terms records appointments and attendance. It does not set visibility.
- In a simulation, the user can pick Demo Super Admin from Switch account if offered. It manages spaces, groups, Community and tracker decisions, including triage. Private reads still require access and a vote always belongs to the voter. Never select an identity on the user's behalf.
- Workspace administrators can open Tracker rules from their account menu or /admin/spaces?view=rules. Choose the tracker and expand an action to see policy versions, eligible groups and current appointments. Refresh before relying on an earlier review. GET /fhir/Basic/$tracker-rules returns FHIR Parameters to the administrator in their browser. Agent tokens cannot read the report. A missing appointment in Stoke says nothing about an actual vacancy.
- Create space makes a standalone space. For an official workgroup or accelerator, first ask the signed-in steward to check /fhir/metadata for Organization/$create-with-home. Only that steward can submit the operation. It creates a public unit and public home together. Verify both returned references and Group?home-unit=Organization/<id>. The operation grants no appointments or access rights. Agent tokens cannot perform it.
- As a workspace operator, use Create space, choose a name and unique key, then choose Public or Restricted where available. Public allows anonymous reads. Restricted starts with a manager. Keep at least one active manager.
- For a reusable audience, open Groups, create a group, add people and save. Use Edit members to change it. An empty group grants nothing. Groups contain people directly.
- Use Manage access on a space. Choose named readers, groups, signed-in users, verified members or co-chairs where supported. Any matching grant allows reading. Managers may change grants. Only operators can change visibility, and only for eligible empty spaces. View access explains locks on imported spaces.
- Before opening a space to everyone, review its history. After saving, reopen the settings and check both a reader and an excluded account. Removal from one group may leave other grants in effect. Restricted pages are read-only here.
- An authorized person completes these steps in Stoke. Agent tokens cannot use /api/admin/spaces. Ordinary Group edits cannot configure private access.`,
  },
  membership: {
    title: "Community",
    path: "/community",
    tasks: [
      ["Find an organization", "Guide me through finding an organization and its listed members."],
      ["Find a co-chair", "Help me find the current co-chairs for a work group and verify the role shown."],
      ["Review a representative term", "Help me check the organization, membership and dates for one reported role."],
    ],
    help: `Open Community to browse workspace people. A directory-authorized account also sees membership and leadership. In the simulation the person using Stoke can choose Demo User.
- Search People or Organizations by name. Combine HL7 members, Leadership, membership source, group and role to narrow the list. HL7 membership shows where a person appears in the directory. A blank cell means no linked listing is visible. Check the role and work group together. The membership source identifies the listing provider. An organization listed under HL7 International need not itself be an affiliate.
- Copy the Community URL to share a search and its filters. Recipients see only records they can access. Email and phone searches stay in the current tab.
- A directory listing does not establish a voting appointment, permissions or identity in Stoke. The compact FHIR Practitioner/$directory lists workspace accounts for mentions.
- On native installations with imported Community records, follow the byline to /people/<id>. Search PractitionerRole?practitioner=Practitioner/<id>&_include=PractitionerRole:organization for visible appointments and representative terms. For an organizational claim, verify its membership-basis extension against the visible OrganizationAffiliation and check the participating organization and both periods. Show self-reported roles as such. List?item=Practitioner/<id>&status=current can also return directory snapshots. A directory label alone is not a membership declaration.
- For a change, ask a signed-in membership steward to check /fhir/metadata for OrganizationAffiliation/{id}/$representative. Only the steward can POST FHIR Parameters on a visible private membership. Agent tokens cannot perform it. Provide action, practitioner and reason. To record or correct, include capacity (representative, key-contact or voting-representative) and period with start. To end, supply end as the last day. Both correct and end need role as PractitionerRole/{id}/_history/{version}.
- Send the reviewed membership ETag as If-Match and a unique Idempotency-Key. After a lost response retry the identical request and key. On 412 review the role and membership again. Check the resulting profile. Each role stands alone and grants no access or ballot rights.
- For mistaken Jira or Confluence credit, guide a signed identity steward to check /fhir/metadata for Task/{id}/$confirm-source-repair. A separate human steward reviews the sourceRepair plan from $identity-impact. Only the next reviewed private import can use the decision. A split needs its own case. Never treat a matching name as proof or infer login, ownership, membership, votes or access from authorship. Agent tokens cannot inspect or confirm identity cases. Keep case IDs, evidence, source keys and decisions out of handoffs.
- Community uses FHIR Practitioner, PractitionerRole, Organization and List records. Practitioner/$community and Practitioner/$profile require a participant browser session. Agent tokens cannot read these operations. Guide the user through the screen. Never request cookies, export contact details or infer that a person is absent from a denied or partial view.`,
  },
  ballots: {
    title: "Ballots",
    path: "/ballots",
    tasks: [
      ["Plan signup", "Help me find open ballots and walk me through signing up for several in one cycle."],
      ["Review my options", "Explain how to return an overall vote and how issue feedback affects it."],
    ],
    help: `A cycle groups ballots. Each ballot covers one specification and round. A cycle name is a label. Check each ballot’s actual signup and voting windows, including out-of-cycle exceptions.
- In Ballots choose a cycle and a participant with a voting appointment. Ballots have no signup limit. During signup, check individual ballots or Select all open. With a filter, Select all shown applies to visible eligible ballots. Choose Sign up, review capacity and interest, adjust individual choices and confirm. Check each receipt and verify Registered. Registration alone returns no vote.
- During voting open a registered ballot and review My submission. If registration changes or you see a conflict, reopen the current registration and verify the ballot and latest submission before confirming. Affirmative or abstain can stand alone. To vote negative, attach a negative to an eligible change request from its issue page. An active negative determines the overall position. Verify the returned position and linked issues before close.
- Following an eligible representative applies to that ballot. A key contact can designate voting representatives from their organization’s appointments. Each voter controls their own choices.
- Imported ballots and feedback links to historical BALDEF definitions and BALLOT submissions. Those trackers do not register anyone. Space access grants no voting authority. Private issues cannot be attached to public demo ballots.
- Demo actions have no official effect. Agents can explain choices and inspect public ballot definitions. Registration, designation, following, voting and cycle management require a participant in Stoke. Never submit a QuestionnaireResponse directly to simulate a ballot action.`,
  },
} as const;
type Topic = keyof typeof topics;
export function communityGuide(origin: string, topic: Topic) {
  const t = topics[topic];
  return [
    origin + t.path,
    t.help,
    ...(topic === "ballots" ? ["Public demo cycle list via GET " + origin + "/fhir/Basic/$cycles"] : []),
  ].join("\n\n");
}
export function communityTarget(topic: Topic, ballot?: { cycle: string; round?: string }): AgentTarget {
  const { title, tasks, path } = topics[topic];
  const query = new URLSearchParams();
  if (topic === "ballots" && ballot) {
    if (ballot.cycle) query.set("cycle", ballot.cycle);
    if (ballot.round) query.set("round", ballot.round);
  }
  return {
    title,
    section: topic,
    what: title,
    guidanceOnly: true,
    scopes: [],
    suggestions: tasks.map(([label, task]) => ({ label, task })),
    curl: (origin) => "curl -fsS '" + sectionUrl(origin, topic) + "'",
    prompt: ({ origin, task, scopedWorkspace, token }) =>
      [
        task?.trim() || tasks[0][1],
        scopedWorkspace && token
          ? "Guide me in Stoke. Changes on this screen must be made by me. Use the token only for explicitly requested work within its scope."
          : "Guide me in Stoke. Leave account selection and all changes to me. Do not ask for credentials or impersonate anyone.",
        "Open " + origin + path + (query.size ? "?" + query : ""),
        sectionUrl(origin, topic),
        topics[topic].help,
      ].join("\n\n"),
  };
}
