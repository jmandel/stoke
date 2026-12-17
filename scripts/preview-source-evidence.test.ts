import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { factsOf } from "../src/workflow/replay";
import { digest } from "./community-resources";
import { commentCoveragePasses, evidence } from "./preview-source-evidence";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

for (const approved of [false, true]) test(approved
  ? "the reviewed Submitters comment counts as an eligible public comment"
  : "a new Submitters comment can be omitted without blocking its public issue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "source-evidence-"));
  try {
    const run = join(dir, "runs/combined"), stage = join(dir, "stage"), input = join(dir, "inputs/community.db");
    for (const folder of ["inputs", "runs/combined", "stage/database", "review"]) mkdirSync(join(dir, folder), { recursive: true });
    const created = "2026-01-01T00:00:00Z", key = "FHIR-9999999", body = "private example";
    const doc = { key, created_at: created, updated_at: created,
      comments: [{ created_at: created, body, author: { name: "Test", username: "tester" } }] };
    const raw = { key, fields: { updated: created, comment: { startAt: 0, total: 1, comments: [{
      id: approved ? "999998" : "12", created, body, author: { key: "account", name: "tester", displayName: "Test" },
      visibility: { type: "role", value: "Submitters" },
    }] } } };
    const db = new Database(input, { create: true });
    db.exec("create table issues(key primary key,data); create table restricted(key); create table raw(id,kind,body)");
    db.run("insert into issues values (?,?)", [key, JSON.stringify(doc)]);
    db.run("insert into raw values (1,'search',?)", [gzipSync(JSON.stringify({ issues: [raw] }))]);
    db.close();
    const write = (name: string, ...values: any[]) => {
      const path = join(dir, name);
      writeFileSync(path, values.map(v => JSON.stringify(v) + "\n").join(""));
      return digest(path);
    };
    const pin = write("runs/combined/manifest.json", { inputs: { "community.db": digest(input) } });
    const policy = write("manifest.json", { bindings: write("review/bindings.json", []) });
    const id = factsOf(doc, { id: () => undefined, handle: h => h, fallback: "" }, () => "").comments[0].id;
    const comment = { key: "Communication/" + id, kind: "Communication", current_version: 1, scope: "public" };
    const resource = write("stage/database/resource.ndjson", comment,
      { key: "Practitioner/test", kind: "Practitioner", current_version: 1, scope: "public" });
    const revision = write("stage/database/revision.ndjson", { key: comment.key, version: 1,
      body: JSON.stringify({ id, sent: created, partOf: [{ reference: "Task/jira-fhir-9999999" }],
        sender: { reference: "Practitioner/test" }, payload: [{ contentString: body }] }) });
    const database = write("stage/database/manifest.json", { files: { resource: { sha256: resource }, revision: { sha256: revision } } });
    const seal = write("stage/preview.json", { pin, policy, database });
    const report = await evidence(stage, seal, run, dir);
    expect(commentCoveragePasses(report)).toBe(approved);
    expect(report).toMatchObject({ approvedRoleComments: approved ? 1 : 0,
      publicRestrictedComments: approved ? 0 : 1, publicRestrictedOwners: approved ? 0 : 1, missingComments: 0 });
    expect(JSON.stringify(report)).not.toContain("private");
    write("stage/database/revision.ndjson");
    await expect(evidence(stage, seal, run, dir)).rejects.toThrow("Invalid source evidence");
    const retained = write("stage/database/resource.ndjson",
      { key: "Practitioner/test", kind: "Practitioner", current_version: 1, scope: "public" },
      { key: "Task/jira-fhir-9999999", kind: "Task", current_version: 1, scope: "public" });
    const task = write("stage/database/revision.ndjson", { key: "Task/jira-fhir-9999999", version: 1, body: "{}" });
    const clean = write("stage/database/manifest.json", { files: { resource: { sha256: retained }, revision: { sha256: task } } });
    const cleanSeal = write("stage/preview.json", { pin, policy, database: clean });
    const withoutComment = await evidence(stage, cleanSeal, run, dir);
    expect(commentCoveragePasses(withoutComment)).toBe(!approved);
    expect(withoutComment).toMatchObject({
      omittedRestrictedComments: approved ? 0 : 1, missingComments: approved ? 1 : 0, publicRestrictedComments: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
