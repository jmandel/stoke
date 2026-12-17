import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { COMMUNITY, EXT, taskToIssue } from "../model";
import { jiraTemplates } from "../workflow/jira-projects";
import { IMPORTER, JIRA } from "../workflow/replay";
import { intakePlanner } from "./communityIntake";
import { reviewedLinks, settleLinks } from "./communityLinks";
import { inventory, prepareUnits } from "./communityOrganizations";
import type { SourceRevision } from "./communityRefresh";
import { updatePlanner } from "./communityUpdate";
import { jiraAccountSystem } from "./jiraAccounts";
import { sourceKey } from "./reconciliation";

const shared = { key: "system-link-12", name: "private-login", displayName: "Private operator pool" };
const human = { key: "human", name: "writer", displayName: "Test Author" };
const asOf = "2026-02-01T00:00:00.000Z";
const people = [{ id: "known", name: human.displayName }, IMPORTER];
const bindings = [{ key: sourceKey(jiraAccountSystem, human.key), names: [human.displayName],
  handles: [human.name], target: "known", targetName: human.displayName }];
const forms = new Map(jiraTemplates.FHIR.forms.map(q => [q.url!, q]));

function fixture() {
  const { issue } = prepareUnits(inventory([], []));
  const created = "2026-01-01T09:00:00.000Z", updated = "2026-01-02T11:00:00.000Z";
  const make = (key: string, id: string): SourceRevision => ({
    doc: { key, project: "FHIR", url: JIRA + "/browse/" + key, summary: key, description: "Test",
      reporter: { username: human.name, name: human.displayName }, priority: "Medium", status: "Submitted",
      created_at: created, updated_at: created, issue_type: "Change Request" },
    raw: { key, id, self: JIRA + "/rest/api/2/issue/" + id, changelog: { startAt: 0, total: 0, histories: [] },
      fields: { project: { key: "FHIR" }, summary: key, description: "Test", updated: created, created,
        reporter: human, issuetype: { name: "Change Request" }, status: { name: "Submitted", id: "10" },
        priority: { name: "Medium" }, comment: { startAt: 0, total: 0, comments: [] } } },
  });
  const old = [make("FHIR-17", "104"), make("FHIR-19", "108")];
  const [source, target] = structuredClone(old);
  const { key, id, self, fields: { summary, status, priority, issuetype } } = target.raw;
  source.raw.fields.customfield_14909 = { key, id, self, fields: { summary, status, priority, issuetype } };
  source.raw.fields.status = { name: "Duplicate", id: "20" };
  Object.assign(source.doc, { status: "Duplicate", duplicate_of: { key, summary }, links: [{
    source: "duplicate_of", relation: "duplicate", direction: "out", label: "duplicates", key, summary,
    inward_label: "is duplicated by", outward_label: "duplicates",
  }] });
  const entries = [source, target].map((next, n) => {
    const previous = old[n];
    const peer = n ? source.doc.key : target.doc.key;
    const phrase = n ? "is duplicated by" : "duplicates";
    const records: any[] = [{ id: n ? "72" : "71", author: shared, created: updated.replace(".000", n ? ".003" : ".001"),
      items: [{ field: "Link", fieldtype: "jira", from: null, fromString: null, to: peer,
        toString: "This issue " + phrase + " " + peer }] }];
    if (!n) records.push({ id: "73", author: human, created: updated.replace(".000", ".040"), items: [
      { field: "Duplicate Issue", fieldtype: "custom", from: null, fromString: null, to: null, toString: peer },
      { field: "status", fieldtype: "jira", from: "10", to: "20", fromString: "Submitted", toString: "Duplicate" },
    ] });
    next.raw.changelog = { startAt: 0, total: records.length, histories: records };
    next.doc.updated_at = next.raw.fields.updated = updated;
    const prior = issue(previous.doc, previous.raw.id), current = issue(next.doc, next.raw.id);
    const result = intakePlanner(bindings, people, asOf)(prior, previous);
    if (!("resources" in result)) throw Error(result.hold);
    const task = result.resources[0];
    task.meta = { versionId: "1" };
    const historical = { contract: COMMUNITY.version as string, jiraId: prior.jiraId, key: prior.subject,
      body: JSON.stringify(task), before: { key: prior.subject, version: 1, scope: "public", sha256: "" } };
    task.extension.splice(1, 0, { url: EXT.issueSpace, valueReference: { reference: "Group/jira-other" } });
    const head = { key: prior.subject, version: 1, scope: "public", body: JSON.stringify(task) };
    historical.before.sha256 = createHash("sha256").update(head.body).digest("hex");
    return { prior, current, historical, previous, next, head };
  });
  const bySubject = <T>(pick: (e: typeof entries[number]) => T) =>
    new Map(entries.map(e => [e.current.subject, pick(e)]));
  function links(policy = [shared]) {
    for (const { next } of entries)
      next.doc.changelog = { histories: next.raw.changelog.histories.map((h: any) => ({
        id: h.id, created: h.created, author: { username: h.author.name, name: h.author.displayName },
        items: h.items.map(({ fieldtype, ...item }: any) => item),
      })) };
    return reviewedLinks(bySubject(e => e.current), bySubject(e => e.head),
      bySubject(e => e.previous), bySubject(e => e.next), policy);
  }
  function plan() {
    const pair = links();
    const run = updatePlanner(bindings, people, asOf, forms, pair);
    return settleLinks(pair, entries.map(e => run(e.head, e.current, e.previous, e.next, e)));
  }
  return { entries, source, target, links, plan };
}

test("duplicate decision keeps its human author, one edge and two unattributed shared-account records", () => {
  const { plan } = fixture();
  const results = plan();
  expect(plan()).toEqual(results);
  for (const [n, result] of results.entries()) {
    if (!("resources" in result)) throw Error(result.hold);
    const [task, ...children] = result.resources;
    expect(taskToIssue(task).links).toEqual(n ? [] : [{ type: "duplicates", target: "jira-fhir-19" }]);
    const sharedProofs = children.filter((c: any) => c.agent?.[0]?.who?.display === "Shared Jira account");
    expect(sharedProofs).toHaveLength(1);
    const proof = sharedProofs[0];
    expect(proof.agent[0].who).toEqual({ display: "Shared Jira account" });
    expect(proof.target).toEqual([{ reference: result.subject + "/_history/2" }]);
    expect(proof.entity.map((e: any) => e.what.identifier.value)).toEqual(n ? ["72", "71"] : ["71", "72"]);
    if (!n) expect(children.some((r: any) => r.recorded?.endsWith(".040Z") &&
      r.agent?.[0].who.reference === "Practitioner/known")).toBe(true);
    for (const value of Object.values(shared)) expect(JSON.stringify(result.resources)).not.toContain(value);
  }
});

test("shared-actor review requires exact key, login and display, and cannot approve a decision", () => {
  const { links, plan, source } = fixture();
  expect(links([]).size).toBe(0);
  expect(() => links([shared, shared])).toThrow();
  for (const field of Object.keys(shared)) expect(links([{ ...shared, [field]: "changed" }]).size).toBe(0);
  source.raw.changelog.histories[1].author = shared;
  expect(plan().map(r => "hold" in r && r.hold)).toEqual(["attribution-review", "link-review"]);
});

test("a missing reciprocal witness, mixed change or disagreement cannot certify a pair", () => {
  for (const mutate of [
    ({ target }: Cases) => { target.raw.changelog.histories[0].items[0].to = "FHIR-2"; },
    ({ target }: Cases) => { target.raw.changelog.histories[0].items.push({ field: "summary" }); },
    ({ target }: Cases) => { target.raw.changelog.histories[0].author = human; },
    ({ source }: Cases) => { source.raw.fields.customfield_14909.id = "119"; },
    ({ source }: Cases) => { source.doc.links.push(source.doc.links[0]); },
    ({ source }: Cases) => { source.raw.changelog.histories[1].items[0].toString = "FHIR-2"; },
    ({ entries }: Cases) => { entries[1].head.scope = "private"; },
    ({ target }: Cases) => { target.raw.fields.security = { id: "1" }; },
    ({ entries }: Cases) => { entries.pop(); },
  ]) {
    const f = fixture();
    mutate(f);
    expect(f.links().size).toBe(0);
  }
});
type Cases = ReturnType<typeof fixture>;

test("a missing or stale result, a missing edge or a damaged proof holds the pair", () => {
  const f = fixture();
  const valid = f.plan();
  const links = f.links();
  expect(settleLinks(links, valid.slice(0, 1))).toEqual([expect.objectContaining({ hold: "link-review" })]);
  for (const change of [
    (rows: any[]) => { rows[1].before.sha256 = "changed-head"; },
    (rows: any[]) => { rows[0].source = "changed-source"; },
    (rows: any[]) => { rows[0].resources[0].extension = rows[0].resources[0].extension.filter((e: any) => e.url !== EXT.link); },
    (rows: any[]) => { rows[1].resources.pop(); },
    (rows: any[]) => { rows[0].resources.at(-1).entity.reverse(); },
    (rows: any[]) => { rows[0].resources.at(-1).agent[0].who = { reference: "Practitioner/known" }; },
  ]) {
    const rows = structuredClone(valid);
    change(rows);
    for (const row of settleLinks(links, rows)) {
      expect(row).toMatchObject({ hold: "link-review" });
      expect(row).not.toHaveProperty("resources");
      expect(row).not.toHaveProperty("before");
    }
  }
});
