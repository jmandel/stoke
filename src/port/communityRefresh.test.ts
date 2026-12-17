import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { importSourceExt, importSourceOf } from "../connectathon/model";
import { checkCommunityIssue } from "../engine/validation/community";
import { COMMUNITY, EXT, SYS_ISSUE_KEY, SYS_SOURCE, fieldExtension } from "../model";
import { JIRA, MIRROR_VERSION } from "../workflow/replay";
import { inventory, prepareUnits } from "./communityOrganizations";
import { reviewRevision, type SourceRevision } from "./communityRefresh";

function fixture() {
  const key = "FHIR-17";
  const source = inventory([], [{ key: "PC", name: "Patient Care" }]);
  const { issue } = prepareUnits(source, {
    version: source.version, reviewer: "fixture", reason: "test", units: [
      { id: "pc", home: "PC", name: "Patient Care", kind: "workgroup", routes: [{ tracker: "FHIR", code: "pc" }] },
    ],
  });
  const t = (n: number) => "2026-03-01T00:00:0" + n + ".000Z";
  const values = [["alpha"], ["intermediate"], ["beta", "gamma"]];
  function revision(n: number): SourceRevision {
    const histories = Array.from({ length: n }, (_, i) => ({
      id: String(i + 1), created: t(i + 1), author: { displayName: "Example", name: "alias", key: "acct-1" },
      items: [{ field: "Grouping", fieldtype: "custom", from: null, to: null,
        fromString: values[i].join(" "), toString: values[i+1].join(" ") }],
    }));
    const raw = { key, id: "72",
      fields: {
        project: { key: "FHIR" }, updated: t(n), customfield_11402: values[n],
        status: { id: "1", name: "Triaged" }, comment: { startAt: 0, total: 0, comments: [] },
      },
      changelog: { startAt: 0, total: n, histories },
    };
    const doc = { key, project: "FHIR", updated_at: t(n), work_group: ["pc"], grouping: values[n],
      status: "Triaged", changelog: { histories: histories.map(h => ({
        ...h, author: { name: "Example", username: "alias" },
        items: h.items.map(({ fieldtype, ...item }) => item),
      })) },
    };
    return { raw, doc };
  }
  const a = revision(0), b = revision(2);
  const prior = issue(a.doc, a.raw.id), current = issue(b.doc, b.raw.id);
  const url = JIRA + "/browse/" + key;
  const removed = [{ url: EXT.issueSpace, valueReference: { reference: "Group/cf-pc" } },
    fieldExtension({ key: "workgroup", type: "choice" }, "Patient Care")];
  const task = {
    resourceType: "Task", id: "jira-fhir-17", meta: { versionId: "1" }, status: "accepted", intent: "order",
    identifier: [{ system: SYS_ISSUE_KEY, value: key }, { system: SYS_SOURCE, value: url }],
    owner: { reference: "Practitioner/keeper" }, description: "Original", lastModified: t(0),
    businessStatus: { text: "Triaged" }, code: { text: "Issue" }, priority: "routine",
    extension: [
      prior.tracker, fieldExtension({ key: "grouping", type: "choice" }, "alpha"),
      { url: "https://example.org/value", valueDecimal: "decimal" },
      importSourceExt({ url, title: key, imported: "2026-03-02", lastEdited: t(0), note: MIRROR_VERSION }),
      { url: EXT.modifiedBy, valueReference: { reference: "Practitioner/original" } },
    ],
  };
  const body = (extras: any[]) => JSON.stringify({ ...task, extension: [...task.extension, ...extras] })
    .replace('"decimal"', "0.12345678901234567891");
  const head = { version: 1, scope: "public", key: prior.subject, body: body(removed) };
  const historical = { key: head.key, contract: COMMUNITY.version as string, jiraId: current.jiraId,
    removed, body: body([current.responsibility]),
    before: { version: 1, scope: "public", key: head.key, sha256: createHash("sha256").update(head.body).digest("hex") } };
  function rebuild() {
    head.body = body(removed);
    historical.before.sha256 = createHash("sha256").update(head.body).digest("hex");
    historical.body = body([current.responsibility]);
  }
  const run = () => reviewRevision(head, current, a, b, { historical, prior, current });
  return { head, historical, prior, current, a, b, run, rebuild, task };
}

test("a narrow grouping refresh retains both source events and the original receipt", () => {
  const f = fixture(), initial = f.head.body;
  const result = f.run();
  expect(f.run()).toEqual(result);
  expect(result.candidate?.before).toEqual(f.historical.before);
  expect(result.evidence?.events.map(e => e.id)).toEqual(["1", "2"]);
  expect(result.evidence?.events[0].items[0].toString).toBe("intermediate");
  const body = result.candidate!.body;
  expect(body).toContain("0.12345678901234567891");
  expect(body).not.toContain("alpha");
  expect(body).not.toContain("acct-1");
  expect(body).toContain("Practitioner/jira-import");
  expect(body).toContain("beta");
  expect(body).toContain("gamma");
  expect(importSourceOf(JSON.parse(body))!.lastEdited).toBe(f.b.doc.updated_at);
  expect(checkCommunityIssue(JSON.parse(body))).toEqual({
    tracker: "Basic/tracker-fhir", responsibleUnit: "Organization/pc", assignee: "Practitioner/keeper",
  });
  expect(f.head.body).toBe(initial);
});

const blocked: [string, (r: ReturnType<typeof fixture>) => void][] = [
  ["local edit", f => { f.head.body = f.head.body.replace("Original", "Edited"); }],
  ["advanced version", f => { f.head.version++; }],
  ["scope move", f => { f.head.scope = "private"; }],
  ["unexpected scope override", f => { Object.assign(f.historical, { scope: "private" }); }],
  ["wrong placement contract", f => { f.historical.contract = "other"; }],
  ["wrong placement source ID", f => { f.historical.jiraId = "73"; }],
  ["unreviewed assignment", f => { f.current.status = f.prior.status = "review"; }],
  ["additional space metadata", f => {
    Object.assign(f.historical.removed[0], { id: "local-space" });
    f.rebuild();
  }],
  ["additional workgroup metadata", f => {
    Object.assign(f.historical.removed[1], { id: "local-group" });
    f.rebuild();
  }],
  ["stale grouping index on another field", f => {
    const e = fieldExtension({ key: "grouping", type: "choice" }, "beta");
    e.extension[0].valueCode = "local";
    f.task.extension.push(e);
    f.rebuild();
  }],
  ["subsetted body", f => {
    Object.assign(f.task.meta, { tag: [{ code: "SUBSETTED" }] });
    f.rebuild();
  }],
  ["different source URL", f => { f.task.identifier[1].value += "0"; f.rebuild(); }],
  ["forged placement", f => { f.historical.body = f.historical.body.replace("keeper", "real"); }],
  ["reused Jira key", f => { f.b.raw.id = "77"; }],
  ["hidden original", f => { f.a.raw.fields.security = { id: "closed" }; }],
  ["hidden replacement", f => { f.b.doc.security = "closed"; }],
  ["claiming a different account", f => { f.b.doc.changelog.histories[0].author.username = "new"; }],
  ["unkeyed source", f => { delete f.b.raw.changelog.histories[0].author.key; }],
  ["partial history", f => { f.b.raw.changelog.total++; }],
  ["new changelog metadata", f => { f.b.raw.changelog.note = "Other change"; }],
  ["new flattened changelog metadata", f => { f.b.doc.changelog.extra = true; }],
  ["unrecognized event", f => { f.b.raw.changelog.histories[0].note = "Correction"; }],
  ["extra change item fields", f => {
    for (const s of [f.b.raw, f.b.doc]) s.changelog.histories[0].items[0].more = true;
  }],
  ["change later than precise issue stamp", f => {
    f.current.updated = f.b.doc.updated_at = f.b.raw.fields.updated = "2026-03-01T00:00:02.001Z";
    for (const s of [f.b.raw, f.b.doc]) s.changelog.histories[1].created = "2026-03-01T00:00:02.999Z";
  }],
  ["change earlier than precise issue stamp", f => {
    f.current.updated = f.b.doc.updated_at = f.b.raw.fields.updated = "2026-03-01T00:00:02.001Z";
  }],
  ["missing comment", f => { f.b.raw.fields.comment.total++; }],
  ["wrong source revision", f => { f.b.raw.fields.updated = f.a.doc.updated_at; }],
  ["real status transition", f => { f.b.raw.fields.status.id = "2"; }],
  ["other issue edit", f => { f.b.doc.summary = "New"; }],
  ["work group changed", f => { f.b.doc.work_group = []; }],
  ["mismatched intermediate", f => {
    for (const s of [f.b.raw, f.b.doc]) s.changelog.histories[1].items[0].fromString = "other";
  }],
  ["duplicate change", f => {
    for (const s of [f.b.raw, f.b.doc]) s.changelog.histories[1].id = "1";
  }],
  ["mismatched final", f => { f.b.doc.grouping = ["gamma"]; }],
];
for (const [reason, mutate] of blocked) test("holds " + reason, () => {
  const f = fixture();
  mutate(f);
  const res = f.run();
  expect(res.candidate).toBeUndefined();
  expect(res.hold).toBeTruthy();
});

test("an identical status marker stays in evidence, while different IDs require workflow review", () => {
  const f = fixture();
  const status = { field: "status", from: "1", to: "1", fromString: "Triaged", toString: "Triaged" };
  const raw = { ...status, fieldtype: "jira" };
  f.b.raw.changelog.histories[0].items.push(raw);
  f.b.doc.changelog.histories[0].items.push(status);
  const result = f.run();
  expect(result.candidate).toBeDefined();
  expect(result.evidence?.events[0].items).toHaveLength(2);
  raw.to = status.to = "3";
  expect(f.run().hold).toBe("grouping-history");
});

test("whole-second issue stamps retain the precise final event time", () => {
  const f = fixture();
  const at = "2026-03-01T00:00:02.791Z";
  for (const s of [f.b.raw, f.b.doc]) s.changelog.histories[1].created = at;
  expect(JSON.parse(f.run().candidate!.body).lastModified).toBe(at);
});

test("a new comment is retained for review without a partial Task refresh", () => {
  const f = fixture();
  f.b.raw.fields.comment = { startAt: 0, total: 1, comments: [
    { id: "101", created: f.b.doc.updated_at,
      author: { key: "raw", name: "user", displayName: "Guest" }, body: "Private body" },
  ] };
  f.b.doc.comments = [{ created_at: f.b.doc.updated_at, body: "Private body",
    author: { username: "user", name: "Guest" } }];
  const result = f.run();
  expect(result.hold).toBe("other-source-edits");
  expect(result.candidate).toBeUndefined();
  expect(result.evidence?.comments[0]).toMatchObject({ id: "101", actorKey: "raw" });
  expect(JSON.stringify(result.evidence)).not.toContain("Private body");
  f.b.doc.comments[0].body = "Divergent";
  expect(f.run().hold).toBe("comment-review");
  expect(f.run().evidence).toBeUndefined();
});
