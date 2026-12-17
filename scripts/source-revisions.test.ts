import { test, expect } from "bun:test";
import { revisionDocument, revisionDocuments } from "./source-revisions";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

const version = {
  number: 3,
  when: "2025-01-01T00:00:00Z",
  by: { displayName: "user@example.org" },
};
const page = {
  id: "42",
  space: { key: "FHIRI" },
  title: "Minutes",
  version,
  body: { storage: { value: "<p>Current</p>" } },
};
const old = {
  ...page,
  space: "FHIRI",
  version: { ...version, number: 1 },
  body: {
    value:
      "<p>Contact team@example.org. Passcode: avoidme</p><p><a href='https://example.org/?pwd=avoidme'>Call</a></p>",
  },
};
test("Historical Markdown uses the public import rules before base64 encoding", () => {
  const doc = revisionDocument(page, old, {});
  const md = Buffer.from(doc.content[0].attachment.data, "base64").toString();
  expect(md).toContain("team@example.org");
  expect(md).toContain("REDACTED");
  expect(md).not.toContain("avoidme");
  expect(doc.author?.[0].display).toStartWith("member-");
  expect(doc.context.related[0].reference).toBe("Composition/cf-42");
  for (const bad of [
    { ...old, id: 43 },
    { ...old, space: "FMG" },
    { ...old, version: { ...version, number: 4 } },
  ])
    expect(() => revisionDocument(page, bad, {})).toThrow();
  expect(() =>
    revisionDocument({ ...page, ancestors: [{ id: "990099" }] }, old, {})
  ).toThrow();
  expect(() =>
    revisionDocument(
      { ...page, space: { key: "OTHER" } },
      { ...old, space: "OTHER" },
      {}
    )
  ).toThrow();
});
test("History uses only the supplied pages and preserves source ordinals across gaps", () => {
  const dir = mkdtempSync(tmpdir() + "/stoke-revisions-");
  try {
    const file = dir + "/history.db";
    const db = new Database(file);
    db.exec(
      "create table revisions(page integer,version integer,status integer,data blob)"
    );
    db.query(
      "insert into revisions values(42,1,200,?), (42,2,404,null), (43,1,200,null)"
    ).run(Bun.zstdCompressSync(Buffer.from(JSON.stringify(old))));
    db.close();
    expect(
      [...revisionDocuments(file, [page], () => ({}))].map((r) => r.id)
    ).toEqual(["cf-rev-42-1", "cf-rev-42-3"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
