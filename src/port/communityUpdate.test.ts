import { CREDITED_AUTHOR, commentPeople } from "../model";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { COMMUNITY, EXT, taskToIssue } from "../model";
import { jiraTemplates } from "../workflow/jira-projects";
import { IMPORTER, JIRA } from "../workflow/replay";
import { inventory, prepareUnits } from "./communityOrganizations";
import { intakePlanner } from "./communityIntake";
import { updatePlanner } from "./communityUpdate";
import { jiraAccountSystem } from "./jiraAccounts";
import { sourceKey } from "./reconciliation";

function fixture(credits?: import("./sourceCredits").Credits) {
  const source = inventory([], [{ key: "PC", name: "Patient Care" }]);
  const { issue } = prepareUnits(source, { version: source.version, reviewer: "test", reason: "fixture", units: [
    { id: "pc", home: "PC", name: "Patient Care", kind: "workgroup", routes: [{ tracker: "FHIR", code: "pc" }] },
  ] });
  const key = "FHIR-240", t = "2026-01-01T09:00:00.000Z", stamp = "2026-01-02T11:00:00.000Z";
  const author = { key: "actor", name: "account", displayName: "Test Author" };
  const user = { username: author.name, name: author.displayName };
  const people = [{ id: "known", name: user.name }, IMPORTER];
  const bindings = [{ key: sourceKey(jiraAccountSystem, author.key), names: [user.name],
    handles: [user.username], target: "known", targetName: user.name }];
  const asOf = "2026-03-01T00:00:00.000Z";
  function rev(update: boolean) {
    const when = update ? stamp : t;
    const summary = update ? "Correct title" : "Earlier title";
    const notes = [{ id: "62", author, body: "Existing", created: t.replace(".000", ".008") }];
    if (update) notes.push({ id: "63", author, body: "New", created: stamp });
    const histories = update ? [{ id: "600", created: when, author, items: [
      { field: "summary", fromString: "Earlier title", toString: summary },
      { field: "Work Group", from: null, to: "pc", fromString: null, toString: "Patient Care" },
    ] }] : [];
    const values = update ? ["pc"] : [];
    const raw = { key, id: "314", changelog: { startAt: 0, total: histories.length, histories },
      fields: { project: { key: "FHIR" }, status: { name: "Submitted" }, summary, description: "Preserve",
        created: t, updated: when, reporter: author, customfield_11400: values,
        issuetype: { name: "Change Request" }, comment: { startAt: 0, total: notes.length, comments: notes } } };
    const doc = { key, project: "FHIR", url: JIRA + "/browse/" + key, reporter: user, status: "Submitted",
      priority: "Medium", summary, description: "Preserve", created_at: t, updated_at: when, work_group: values,
      issue_type: "Change Request", comments: notes.map(c => ({ author: user, created_at: c.created, body: c.body })),
      changelog: { histories: histories.map(h => ({ ...h, author: user })) } };
    return { doc, raw };
  }
  const a = rev(false), b = rev(true);
  const prior = issue(a.doc, a.raw.id), current = issue(b.doc, b.raw.id);
  const created = intakePlanner(bindings, people, asOf)(prior, a);
  if (!("resources" in created)) throw Error(created.hold);
  const task = created.resources[0];
  task.meta = { versionId: "1" };
  const head = { key: prior.subject, scope: "public", version: 1, body: "" };
  const historical = { contract: COMMUNITY.version as string, jiraId: a.raw.id, key: head.key,
    before: { key: head.key, version: 1, scope: "public", sha256: "" }, body: JSON.stringify(task) };
  task.extension.splice(1, 0, { url: EXT.issueSpace, valueReference: { reference: "Group/jira-other" } });
  head.body = JSON.stringify(task);
  historical.before.sha256 = createHash("sha256").update(head.body).digest("hex");
  const go = updatePlanner(bindings, [...people, { id:"other", name:"Other" }], asOf,
    new Map(jiraTemplates.FHIR.forms.map(q => [q.url!, q])), undefined, credits);
  return { head, b, run: () => go(head, current, a, b, { current, prior, historical }) };
}

test("one conditional Task update, no repeated comment and exact target versions", () => {
  const { run } = fixture();
  const result = run();
  if (!("resources" in result)) throw Error(result.hold);
  expect(run()).toEqual(result);
  expect(result.before.version).toBe(1);
  const [task, ...children] = result.resources;
  expect(taskToIssue(task)).toMatchObject({ summary: "Correct title", description: "Preserve",
    reporter: "known", placement: { responsibleUnit: "pc" }, space: "" });
  const comments = children.filter((c:any) => c.resourceType === "Communication");
  expect(comments.map((c:any) => c.payload[0].contentString)).toEqual(["New"]);
  const proofs = children.filter((c:any) => c.resourceType === "Provenance");
  expect(proofs.some((p:any) => p.target[0].reference === result.subject + "/_history/2" &&
    p.agent[0].who.reference === "Practitioner/known")).toBe(true);
  expect(proofs.some((p:any) => p.target[0].reference === "Communication/" + comments[0].id + "/_history/1")).toBe(true);
});

test("uncertain updates never emit partial children or overwrite newer local content", () => {
  const stale = fixture();
  stale.head.version++;
  expect(stale.run()).toMatchObject({ hold: "head-changed" });
  const unknown = fixture();
  unknown.b.raw.changelog.histories[0].author.key = "other";
  expect(unknown.run()).toMatchObject({ hold: "attribution-review" });
  const route = fixture();
  route.b.raw.changelog.histories[0].items[1].to = "elsewhere";
  expect(route.run()).toMatchObject({ hold: "assignment-history" });
  const text = fixture();
  text.b.raw.changelog.histories[0].items[0].fromString = "Other title";
  expect(text.run()).toMatchObject({ hold: "text-history" });
  const more = fixture();
  Object.assign(more.b.raw.fields, { customfield_999: ["x"] });
  expect(more.run()).toMatchObject({ hold: "unsupported-fields" });
});

test("only the new keyed comment changes credit on refresh", () => {
  const original = fixture().run();
  const corrected = fixture(new Map([[sourceKey(jiraAccountSystem, "actor"),
    { from: "known", to: "other", name: "Other" }]])).run();
  if (!("resources" in original && "resources" in corrected)) throw Error("Unexpected hold");
  expect(original.before).toEqual(corrected.before);
  const untouched = structuredClone(corrected.resources);
  delete untouched.find((r:any) => r.resourceType === "Communication").extension;
  expect(untouched).toEqual(original.resources);
  const [comment] = corrected.resources.filter((r:any) => r.resourceType === "Communication");
  expect(comment.sender.reference).toBe("Practitioner/known");
  expect(commentPeople(comment)).toEqual(["known"]);
  expect(comment.extension).toEqual([{ url: CREDITED_AUTHOR,
    valueReference: { reference: "Practitioner/other" } }]);
  expect(comment.payload[0].contentString).toBe("New");
});
