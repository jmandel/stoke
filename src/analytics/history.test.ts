import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { EXT } from "../model";
import { operationCoding, participantSystem } from "../provenance";
import { views } from "./catalog";
import { projector } from "./project";
import { activityReport } from "./history";
import { reports } from "./reports";
import { analytics } from "./server";
import { selectOnly } from "./query";

function rows(name: string, resource: any) {
  const result: Record<string, string | null>[] = [];
  projector(views.find((v) => v.name === name)!)(resource, (row) =>
    result.push(row),
  );
  return result;
}

test("only a single Task update receipt supplies an edit and its recorded author", () => {
  const receipt = {
    resourceType: "Provenance",
    id: "edit",
    target: [{ reference: "Task/t/_history/3" }],
    activity: { coding: [operationCoding("UPDATE")] },
    agent: [
      { who: { reference: "Device/a" } },
      {
        type: { coding: [{ system: participantSystem, code: "author" }] },
        who: { reference: "Practitioner/p" },
      },
    ],
  };
  expect(rows("issue_edits", receipt)).toMatchObject([
    { issue: "Task/t", revision: "Task/t/_history/3", actor: "Practitioner/p" },
  ]);
  expect(rows("issue_edits", { ...receipt, agent: [] })[0].actor).toBeNull();
  expect(
    rows("issue_edits", {
      ...receipt,
      target: [...receipt.target, { reference: "Task/u" }],
    }),
  ).toEqual([]);
  expect(
    rows("issue_edits", {
      ...receipt,
      activity: { coding: [operationCoding("DELETE")] },
    }),
  ).toEqual([]);
});

test("mark inferred Jira actions without exporting note text", () => {
  const form = {
    resourceType: "QuestionnaireResponse",
    id: "jr-t",
    status: "completed",
    subject: { reference: "Task/t" },
    extension: [
      {
        url: EXT.transitionRecord,
        extension: [{ url: "code", valueCode: "resolve" }],
      },
    ],
    item: [
      {
        linkId: "note",
        answer: [{ valueString: "Bridging Jira's move for a source change" }],
      },
    ],
  };
  expect(rows("transitions", form)[0].inferred).toBe("true");
  expect(rows("transitions", { ...form, item: [] })[0].inferred).toBe("false");
  expect(rows("transitions", { ...form, id: "local" })[0].inferred).toBe(
    "false",
  );
});

test.skipIf(!Bun.which("duckdb"))(
  "only sourced changes and observed opens survive the report joins",
  () => {
    const changes = activityReport("2026-01-01T00:00:00Z");
    const report = (name: string) => reports.find((r) => r.name === name)!.sql;
    const sql = `
    CREATE TABLE issues AS SELECT 't' id, '2025-01-01' created, NULL reporter;
    CREATE TABLE transitions AS SELECT * FROM (VALUES
      ('creation','create-default','false'), ('guess','open','true'), ('done','resolve','false')
    ) t(id,action,inferred) CROSS JOIN (SELECT '2025-01-03' authored, 'Task/t' issue, 'Practitioner/p' actor);
    CREATE TABLE issue_edits AS SELECT 'later' id, 'Task/t' issue, 'Task/t/_history/2' revision, '2028-02-01' recorded, NULL actor;
    CREATE TABLE ballot_links AS SELECT 'link' id, 'add' AS action, 'Task/t' issue, '2025-01-08' recorded;
    CREATE TABLE comments AS SELECT 'bad' id, 'Task/t' about, 'unknown' sent, NULL author;
    CREATE TABLE pages AS SELECT 'p' id, 'wiki-page' page_type;
    CREATE TABLE page_versions AS SELECT 'p' page_id, * FROM (VALUES
      ('1','2025-01-02T01:00:00+01:00'), ('2','2025-02-01'), ('3','2025-02-01'), ('4',NULL)
    ) t(version_id,published);
    CREATE TABLE source_revisions AS SELECT 'Composition/p' AS target, 'batch' AS batch, * FROM (VALUES
      ('1','2024-01-01','recovered'),('2',NULL,'missing'),('3','2025-01-02T00:00:00Z','snapshot')
    ) t(source_version,edited,availability);
    CREATE TABLE view_counts(hour VARCHAR, target VARCHAR, views VARCHAR);
    CREATE VIEW activity AS ${selectOnly(changes.sql, 100)};
    CREATE VIEW readership AS ${report("readership")};
    CREATE VIEW activity_history AS ${report("activity_history")};
    CREATE TABLE before_opens AS SELECT * FROM readership;
    INSERT INTO view_counts VALUES ('2025-01-01','Task/t','3'), ('2025-01-01','Task/t','4');
    SELECT (SELECT count(*) FROM before_opens) AS missing,
      (SELECT sum(views)::BIGINT FROM readership) AS opens, sum(views)::BIGINT AS timeline,
      string_agg(evidence, ',' ORDER BY evidence) FILTER (WHERE views=0) AS sources,
      string_agg(actor, ',') AS actors FROM activity_history`;
    const result = Bun.spawnSync([
      "duckdb",
      "-no-init",
      "-json",
      "-bail",
      "-c",
      sql,
    ]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual([
      {
        missing: 0,
        opens: 7,
        timeline: 7,
        actors: "Practitioner/p",
        sources: [
          "Composition/p/_history/2",
          "List/batch",
          "List/batch",
          "Provenance/link",
          "QuestionnaireResponse/done",
          "Task/t",
        ].join(","),
      },
    ]);
  },
);

test("a retired snapshot cannot serve old traffic through pinned links or SQL", async () => {
  const root = await mkdtemp(tmpdir() + "/retired-analytics-");
  const generation = "1234567890123-aaaaaaaa";
  const origin = "https://stoke.invalid";
  try {
    await Bun.write(root + "/current", generation);
    await Bun.write(
      root + "/" + generation + "/catalog.json",
      JSON.stringify({
        views: [{ name: "activity", resource: "AuditEvent" }],
        reports: [],
      }),
    );
    for (const path of [
      "/analytics/catalog.json",
      "/analytics/files/" + generation + "/activity.parquet",
      "/fhir/$sql-run?subject=activity",
    ]) {
      expect(
        (await analytics(new Request(origin + path), origin, root)).status,
      ).toBe(410);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});
