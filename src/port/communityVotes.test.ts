import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { COMMUNITY, EXT, issueToTask, taskToIssue } from "../model";
import { jiraTemplates } from "../workflow/jira-projects";
import { factsOf, IMPORTER, JIRA, Planner, stampExt, stampTask } from "../workflow/replay";
import { inventory, prepareUnits } from "./communityOrganizations";
import { updatePlanner } from "./communityUpdate";
import { jiraAccountSystem } from "./jiraAccounts";
import { sourceKey } from "./reconciliation";

function fixture() {
  const source = inventory([], []);
  const { issue } = prepareUnits(source, { version: source.version, reviewer: "test", reason: "fixture", units: [] });
  const key = "UP-35", created = "2026-01-01T10:00:00.000Z", updated = "2026-01-03T11:00:00.000Z";
  const author = { key: "account", name: "editor", displayName: "Source Editor" };
  const user = { username: author.name, name: author.displayName };
  const status = "Consensus Review";
  const event = (id: string, ms: string, items: any[]) => ({ id, author, created: updated.replace("000", ms), items });
  const item = (field: string, fromString: string | null, toString: string) =>
    ({ field, fieldtype: "custom", from: null, fromString, to: null, toString });
  const option = (id: string, value: string) => [{ value, id, disabled: false }];
  const flag = (field: string, from: string, to: string) =>
    ({ ...item(field, "No", "Yes"), from: "[" + from + "]", to: "[" + to + "]" });
  function revision(newer: boolean) {
    const when = newer ? updated : created;
    const histories = newer ? [
      event("10", "010", [item("Positive Voters", null, "")]),
      event("11", "110", [item("Positive Voters", null, "Private Name"),
        item("Vote Casters", "Prior Name", "Prior Name, Private Name")]),
      event("12", "890", [
        item("Positive Votes", null, "1"), item("Total Votes Cast", "1", "2"),
        flag("OSGVoter Family Requirement Met", "31", "32"), flag("OSGVoter FHIR Requirement Met", "33", "34"),
        flag("OSGVoter Requirement Met", "35", "36"),
        { field: "status", fieldtype: "jira", from: "101", fromString: status, to: "101", toString: status },
      ]),
    ] : [];
    const comments = newer ? [{ id: "7", author, created: updated.replace("000", "620"), body: "Check details" }] : [];
    const fields: any = { project: { key: "UP" }, status: { id: "101", name: status }, summary: "Proposal",
      description: "A correction", created, updated: when, issuetype: { name: "Change Request" },
      customfield_12303: newer ? 1 : null, customfield_12306: newer ? 2 : 1,
      customfield_13200: newer ? "Private Name" : null,
      customfield_12311: newer ? "Prior Name, Private Name" : "Prior Name",
      customfield_13108: newer ? option("32", "Yes") : option("31", "No"),
      customfield_13801: newer ? option("34", "Yes") : option("33", "No"),
      customfield_12600: newer ? option("36", "Yes") : option("35", "No"),
      comment: { startAt: 0, total: comments.length, comments } };
    const raw = { key, id: "35", fields, changelog: { startAt: 0, total: histories.length, histories } };
    const doc: any = { key, project: "UP", url: JIRA + "/browse/" + key, status, created_at: created,
      updated_at: when, summary: fields.summary, description: fields.description, issue_type: fields.issuetype.name,
      priority: "Medium", total_votes_cast: fields.customfield_12306, vote_casters: fields.customfield_12311,
      ...(newer ? { positive_votes: 1, positive_voters: "Private Name" } : {}),
      osg_voter_family_requirement_met: [newer ? "Yes" : "No"], osg_voter_fhir_requirement_met: [newer ? "Yes" : "No"],
      osg_voter_requirement_met: [newer ? "Yes" : "No"],
      comments: comments.map(c => ({ author: user, body: c.body, created_at: c.created })) };
    return { raw, doc };
  }
  const a = revision(false), b = revision(true);
  const prior = issue(a.doc, a.raw.id), current = issue(b.doc, b.raw.id);
  const facts = factsOf(a.doc, { id: () => "original", handle: s => s, fallback: "" }, s => s ?? "");
  const tracker = new Planner(jiraTemplates.UP, "tracker-up", "UP").tracker;
  const task = issueToTask({ id: facts.taskId, key, tracker: tracker.id, space: "jira-other", done: false,
    type: facts.type, priority: facts.priority, labels: [], links: [], summary: facts.summary, description: facts.description,
    ...facts.end, reporter: "original", created, updated: created, raw: { extension: [stampExt(facts, "2026-01-02")] } }, tracker);
  stampTask(task, IMPORTER.id, created, false);
  task.meta = { versionId: "1" };
  const head = { key: prior.subject, scope: "public", version: 1, body: JSON.stringify(task) };
  task.extension = task.extension.filter((e: any) => e.url !== EXT.issueSpace);
  const historical = { contract: COMMUNITY.version, key: prior.subject, jiraId: a.raw.id,
    body: JSON.stringify(task), before: { key: head.key, version: 1, scope: "public",
      sha256: createHash("sha256").update(head.body).digest("hex") } };
  const forms = new Map([...jiraTemplates.FHIR.forms, ...jiraTemplates.UP.forms].map(q => [q.url!, q]));
  const go = updatePlanner([{ key: sourceKey(jiraAccountSystem, author.key), names: [user.name], handles: [user.username],
    target: "writer", targetName: user.name }], [IMPORTER, { id: "writer", name: user.name }],
    "2026-02-01T00:00:00.000Z", forms);
  return { b, run() {
    b.doc.changelog = { histories: b.raw.changelog.histories.map(h => ({ ...h, author: user,
      items: h.items.map(({ fieldtype, ...item }) => item) })) };
    return go(head, current, a, b, { prior, current, historical });
  } };
}

test("UP consensus review retains distinct source edits, counts and flags without publishing voter strings", () => {
  const { run, b } = fixture(), proposal = run();
  if (!("resources" in proposal)) throw Error(proposal.hold);
  expect(run()).toEqual(proposal);
  const [task, ...rest] = proposal.resources;
  expect(taskToIssue(task)).toMatchObject({ reporter: "original", status: "consensus-review",
    tracker: "tracker-up", fields: { osgvoterrequirementmet: ["Yes"] }, updated: b.raw.changelog.histories[2].created });
  expect(JSON.stringify(proposal)).not.toMatch(/Private Name|Prior Name|QuestionnaireResponse/);
  const proofs = rest.filter((r: any) => r.entity);
  expect(proofs).toHaveLength(3);
  for (const [i, proof] of proofs.entries()) {
    const event = b.raw.changelog.histories[i];
    expect(proof).toMatchObject({ recorded: event.created, target: [{ reference: proposal.subject + "/_history/2" }],
      agent: [{ who: { reference: "Practitioner/writer" } }],
      entity: [{ role: "source", what: { identifier: { system: JIRA + "/changelog", value: event.id } } }] });
  }
  expect(proofs[0].activity.text).toContain("Positive Voters recorded empty");
  expect(proofs[1].activity.text).toContain("Vote Casters list changed");
  expect(proofs[2].activity.text).toContain("Total Votes Cast 1 → 2");
  expect(proofs[2].activity.text).toContain("OSGVoter FHIR Requirement Met No → Yes");
  expect(rest.filter((r: any) => r.resourceType === "Communication")).toMatchObject([
    { sender: { reference: "Practitioner/writer" }, sent: b.raw.fields.comment.comments[0].created },
  ]);
});

test("UP can record a simultaneous list and tally edit while the overall requirement stays No", () => {
  const { b, run } = fixture();
  const { fields } = b.raw;
  const [, addition, tally] = b.raw.changelog.histories;
  tally.items = [...addition.items, ...tally.items.filter(i => i.field !== "OSGVoter Requirement Met")];
  b.raw.changelog.histories.splice(1, 1);
  b.raw.changelog.total--;
  fields.customfield_12600 = [{ value: "No", id: "35", disabled: false }];
  b.doc.osg_voter_requirement_met = ["No"];
  const result = run();
  if (!("resources" in result)) throw Error(result.hold);
  expect(taskToIssue(result.resources[0]).fields.osgvoterrequirementmet).toEqual(["No"]);
  const proof = result.resources.find((r: any) => r.recorded === tally.created);
  expect(proof.activity.text).toContain("Positive Voters list changed");
  expect(proof.activity.text).toContain("Positive Votes unset → 1");
  expect(proof.activity.text).not.toContain("OSGVoter Requirement Met");
});

test("UP refuses inconsistent snapshots, voter edits, status moves, unrelated changes and unreviewed authors", () => {
  for (const mutate of [
    b => { b.doc.positive_votes = 2; },
    b => { b.raw.changelog.histories[1].items[1].fromString = "Different"; },
    b => { b.raw.changelog.histories[1].items[1].toString = "Prior Name, Wrong Name"; },
    b => { b.raw.changelog.histories[2].items[1].toString = "3"; },
    b => { b.raw.changelog.histories[2].items.shift(); },
    b => { b.raw.changelog.histories[2].items[2].to = "[99]"; },
    b => { b.raw.changelog.histories[2].items.at(-1).to = "102"; },
    b => { b.raw.changelog.histories[1].created = b.raw.changelog.histories[0].created; },
    b => { b.raw.fields.customfield_12301 = 3; },
    b => { b.raw.changelog.histories[1].author.key = "other"; },
  ] as ((b: ReturnType<typeof fixture>["b"]) => void)[]) {
    const { run, b } = fixture();
    mutate(b);
    expect(run()).toHaveProperty("hold");
  }
});
