import { gzipSync } from "node:zlib";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { factsOf } from "../workflow/replay";
import { approvedJiraComment, jiraCommentPolicyVersion, jiraSelection, restrictedJiraComments, reviewedJiraComments } from "./jiraExport";
import { useContentFixture } from "../../scripts/fixtures/content";

useContentFixture();

function fixture(change?: (raw: any) => void, key = "FHIR-1") {
  const created = "2026-01-01T00:00:00Z";
  const comments = ["private", "public", "also private", "last"].map(body => ({
    created_at: created, author: { username: "tester", name: "Example" }, body,
  }));
  const doc = { key, created_at: created, updated_at: created, comments };
  const raw = { key, fields: { updated: created, comment: {
    startAt: 0, total: 4, comments: comments.map(({ body }, i) => ({
      body, created, id: String(i + 1), author: { key: "account", name: "tester", displayName: "Example" },
      ...(i % 2 === 0 && { visibility: { type: i === 0 ? "role" : "group", value: "reviewers" } }),
    })),
  } } };
  change?.(raw);
  const db = new Database(":memory:");
  db.exec("create table issues(key text primary key, data text); create table raw(id, kind, body)");
  db.run("insert into issues values(?,?)", [key, JSON.stringify(doc)]);
  db.run("insert into raw values(1,'search',?)", [gzipSync(JSON.stringify({ issues: [raw] }))]);
  return { db, doc, key };
}

const people = { id: () => undefined, fallback: "unknown", handle: (u: string) => u };
test("raw comment restrictions exclude only those records, before rendering and without renumbering public comments", () => {
  const { db, doc, key } = fixture();
  try {
    const before = factsOf(doc, people, t => t ?? "").comments;
    const blocked = restrictedJiraComments(db);
    expect(blocked).toEqual(new Set([before[0], before[2]].map(c => "Communication/" + c.id)));
    const selected = jiraSelection(undefined, "full", "required");
    selected.include(db);
    expect(selected.restrictedComments).toEqual(blocked);
    const visible = selected.byKey.get(key);
    expect(visible.comments.map((c: any) => c.body)).toEqual(["public", "last"]);
    const after = factsOf(visible, people, t => {
      if (t?.includes("private")) throw Error("private text reached renderer");
      return t ?? "";
    });
    expect(after.comments).toEqual([before[1], before[3]]);
  } finally {
    db.close();
  }
});

test("incomplete, stale or ambiguous raw comment evidence stops the public import", () => {
  for (const change of [
    (raw: any) => { raw.fields.updated = "older"; },
    (raw: any) => { raw.fields.comment.comments[0].body = "changed"; },
    (raw: any) => { raw.fields.comment.total++; },
    (raw: any) => { raw.fields.comment.comments[1].id = "1"; },
    (raw: any) => { delete raw.fields.comment; },
  ]) {
    const { db } = fixture(change);
    try {
      expect(() => restrictedJiraComments(db)).toThrow(/comment/);
      expect(() => jiraSelection(undefined, "full", "required").include(db)).toThrow(/comment/);
    } finally {
      db.close();
    }
  }
});

test("the public review applies only to the exact issue, comment and role combinations", () => {
  expect(jiraCommentPolicyVersion).toBe(1);
  expect(reviewedJiraComments()).toHaveLength(1);
  expect(new Set(reviewedJiraComments().map(row => row.comment)).size).toBe(1);
  for (const row of reviewedJiraComments()) {
    const c = { id: row.comment, visibility: { type: "role", value: row.role } };
    expect(approvedJiraComment(row.issue, c)).toBeTrue();
    expect(approvedJiraComment(row.issue + "0", c)).toBeFalse();
    expect(approvedJiraComment(row.issue, { ...c, id: row.comment + "0" })).toBeFalse();
    for (const visibility of [
      { type: "group", value: row.role }, { type: "role", value: "submitters" },
      { type: "role", value: "Other" }, { ...c.visibility, additional: true },
    ]) expect(approvedJiraComment(row.issue, { ...c, visibility })).toBeFalse();
  }
});

test("approval keeps an existing comment and preserves the other restrictions in the same issue", () => {
  const row = reviewedJiraComments()[0];
  for (const security of [undefined, "internal"]) {
    const { db, doc, key } = fixture(raw => {
      const [first, , third] = raw.fields.comment.comments;
      first.id = row.comment;
      first.visibility = third.visibility = { type: "role", value: row.role };
      first.security = security;
    }, row.issue);
    try {
      const before = factsOf(doc, people, t => t ?? "").comments;
      const allowed = security ? [before[1], before[3]] : [before[0], before[1], before[3]];
      const selection = jiraSelection(undefined, "full", "required");
      selection.include(db);
      expect(selection.restrictedComments).toEqual(restrictedJiraComments(db));
      expect(factsOf(selection.byKey.get(key), people, t => t ?? "").comments).toEqual(allowed);
    } finally {
      db.close();
    }
  }
});

test("withheld issue keys suppress an otherwise eligible issue without changing unrelated counts", () => {
  const { db, key } = fixture(undefined, "FHIR-9999998");
  try {
    const source = jiraSelection();
    source.include(db);
    expect([...source.excluded]).toEqual([key]);
    expect(source.byKey.size).toBe(0);
    expect(source.restrictedComments.size).toBe(0);
  } finally {
    db.close();
  }
});
