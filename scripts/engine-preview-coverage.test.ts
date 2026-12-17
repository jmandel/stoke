import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { queueFormat } from "../src/engine/archive/streams";
import { SYS_ISSUE_KEY, SYS_SOURCE, EXT } from "../src/model";
import { JIRA } from "../src/workflow/replay";
import { digest } from "./community-resources";
import { previewCoverage } from "./engine-preview-coverage";
import { useContentFixture } from "./fixtures/content";

useContentFixture();

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });

function issue(key: string, id = "jira-" + key.toLowerCase()) {
  return { resourceType: "Task", id, description: "Never report this text", meta: { versionId: "2" },
    identifier: [{ system: SYS_ISSUE_KEY, value: key }, { system: SYS_SOURCE, value: JIRA + "/browse/" + key }],
    extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-" + key.split("-")[0].toLowerCase() } }] };
}

function fixture(tasks: any[]) {
  const dir = mkdtempSync(join(tmpdir(), "coverage-"));
  dirs.push(dir);
  const run = join(dir, "runs/combined"), stage = join(dir, "stage"), input = join(dir, "inputs/community.db");
  for (const path of [join(dir, "inputs"), join(run, "recovery"), join(stage, "database")]) mkdirSync(path, { recursive: true });
  const db = new Database(input, { create: true });
  db.exec("create table issues(key primary key,data); create table restricted(key); create table raw(id,kind,body)");
  for (const key of ["FHIR-1", "FHIR-2", "CDA-4", "FHIR-87", "FHIR-88", "FHIR-89"])
    db.run("insert into issues values (?,?)", [key, JSON.stringify({ key, project: key.split("-")[0],
      ...(key === "FHIR-89" && { security: "hidden" }) })]);
  db.run("insert into restricted values ('FHIR-87')");
  db.run("insert into raw values (1,'search',?)", [gzipSync(JSON.stringify({
    issues: [{ key: "FHIR-88", fields: { security: { id: "secret" } } }],
  }))]);
  db.close();

  const file = (path: string, value: unknown) => {
    writeFileSync(path, JSON.stringify(value) + "\n");
    return digest(path);
  };
  const old = issue("FHIR-100");
  const combined = file(join(run, "recovery/issue-heads.ndjson"), {
    key: "Task/" + old.id, scope: "public", body: JSON.stringify(old),
  });
  const pin = file(join(run, "manifest.json"), { inputs: { "community.db": digest(input) }, recovery: { combined } });
  const archive = (table: string, rows: any[]) => {
    const path = join(stage, "database", table + ".ndjson");
    writeFileSync(path, rows.map(row => JSON.stringify(row) + "\n").join(""));
    return { rows: rows.length, sha256: digest(path), bytes: statSync(path).size };
  };
  const resource = archive("resource", tasks.map(t => ({
    key: "Task/" + t.id, kind: "Task", scope: t.scope ?? "public", current_version: 2, deleted: !!t.deleted,
  })));
  const revision = archive("revision", tasks.flatMap(t => [1, 2].map(version => ({
    key: "Task/" + t.id, version, body: JSON.stringify({ ...t, meta: { versionId: String(version) } }),
  }))));
  const database = file(join(stage, "database/manifest.json"),
    { format: queueFormat, generation: "test", files: { resource, revision } });
  const seal = file(join(stage, "preview.json"), { database, generation: "test", heads: resource.rows, versions: revision.rows, pin });
  return { run: () => previewCoverage(stage, seal, run), input, stage };
}

const baseline = () => [issue("FHIR-1"), issue("FHIR-2"), issue("CDA-4")];

test("counts unassigned public heads once, distinguishes historical extras, excludes three restriction paths", async () => {
  const report = await fixture([...baseline(), issue("FHIR-100")]).run();
  expect(report).toMatchObject({ ok: true, expected: 3, matched: 3, restricted: 0 });
  expect(report.byTracker.find(t => t.tracker === "FHIR")).toMatchObject({ ok: true, expected: 2, matched: 2, legacyExtras: 1 });
  expect(JSON.stringify(report)).not.toContain("Never report");
});

test("deleted or private heads are missing, duplicate issue keys cannot hide them", async () => {
  const report = await fixture([issue("FHIR-1"), issue("FHIR-1", "other"),
    { ...issue("FHIR-2"), scope: "private" }, { ...issue("CDA-4"), deleted: true }]).run();
  expect(report).toMatchObject({ ok: false, matched: 0 });
  expect(report.byTracker.find(t => t.tracker === "FHIR")).toMatchObject({ ok: false, missing: ["FHIR-2"], duplicates: ["FHIR-1"] });
  expect(report.byTracker.find(t => t.tracker === "CDA")?.missing).toEqual(["CDA-4"]);
});

test("wrong tracker, source URL and fresh extras fail independently", async () => {
  const tasks = baseline();
  tasks[0].extension[0].valueReference.reference = "Basic/tracker-cda";
  tasks[1].identifier.pop();
  const report = await fixture([...tasks, issue("FHIR-99")]).run();
  expect(report).toMatchObject({ ok: false, matched: 1 });
  expect(report.byTracker.find(t => t.tracker === "FHIR")).toMatchObject({
    mismatched: ["FHIR-1", "FHIR-2"], legacyExtras: 0, unexpected: 1,
  });
});

test("restricted keys are never printed, and cannot be treated as extra public issues", async () => {
  const report = await fixture([...baseline(), issue("FHIR-87"), issue("FHIR-88"), issue("FHIR-89")]).run();
  expect(report).toMatchObject({ ok: false, restricted: 3 });
  expect(report.byTracker.find(t => t.tracker === "FHIR")?.ok).toBe(false);
  expect(JSON.stringify(report)).not.toContain("FHIR-8");
});

test("source and archive digests must still match the pinned receipt", async () => {
  const source = fixture(baseline());
  appendFileSync(source.input, "changed");
  await expect(source.run()).rejects.toThrow();
  const archive = fixture(baseline());
  appendFileSync(join(archive.stage, "database/revision.ndjson"), "{}\n");
  await expect(archive.run()).rejects.toThrow();
});


test("a second claim on the same source URL cannot pass under a different issue key", async () => {
  const tasks = baseline();
  tasks[1].identifier[1].value = tasks[0].identifier[1].value;
  const report = await fixture(tasks).run();
  expect(report).toMatchObject({ ok: false, matched: 1 });
  expect(report.byTracker.find(t => t.tracker === "FHIR")).toMatchObject({
    duplicates: ["FHIR-1"], mismatched: ["FHIR-2"],
  });
});
