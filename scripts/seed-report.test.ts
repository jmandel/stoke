import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { conversion, recordCheck } from "./seed-report";

test("seed run distinguishes checked imports, changed input and failures without publishing page details", async () => {
  const out = mkdtempSync(join(homedir(), "hobby/.agent-scratch/seed-test-"));
  try {
    const data = join(out, "exports");
    for (const f of [
      "confluence/export-port.ts",
      "exports/jira/jira.db",
      "exports/jira/jira.db.filters.json",
      "exports/confluence/data.db",
      "event.json",
      "tracks.json",
      "templates.json",
    ]) {
      await Bun.write(join(out, f), "fixture", { createPath: true });
    }
    const run = (phase: string) =>
      Bun.spawnSync([process.execPath, "scripts/seed-report.ts", phase, out, data, out, "seed"]);
    const report = () => Bun.file(join(out, "summary.json")).json();
    expect(run("begin").exitCode).toBe(0);
    expect((await report()).status).toBe("running");
    await Bun.write(
      join(out, "pages-linked.json"),
      JSON.stringify({
        pages: 5,
        templates: 0,
        comments: 2,
        images: 0,
        pageGrades: { exact: 4, approximate: 0, lossy: 1, dropped: 0, notes: "private-fixture-content" },
        perPage: [{ title: "private-fixture-content" }],
        jira: {
          jqlTables: { exact: 3, approximate: 0, untranslated: 0, total: 3 },
          untranslated: ["private-fixture-content"],
        },
      }),
    );
    const projects = { FHIR: 10, UP: 1, PSS: 2, HTA: 3, ignored: "private-fixture-content" };
    await recordCheck("projects", projects, out);
    await recordCheck(
      "workspace",
      {
        expectedTasks: 16,
        foundTasks: 16,
        excludedKeys: 1,
        localEdits: 0,
        pssSubtasks: 1,
        expectedPages: 5,
        foundPages: 5,
        tracks: 2,
      },
      out,
    );
    await recordCheck(
      "jiraEvents",
      {
        meetingFieldChanges: 10,
        supplementalStatusMoves: 2,
        ballotLinkEvents: 15,
        issuesWithBallotLinks: 12,
      },
      out,
    );
    expect(run("finish").exitCode).toBe(1);
    expect((await report()).status).toBe("missing checks");
    await expect(recordCheck("pss", { subtasks: -1, parents: 1 }, out)).rejects.toThrow("invalid verification");
    expect(run("begin").exitCode).toBe(0);
    await recordCheck("pss", { subtasks: 1, parents: 1 }, out);
    expect(run("finish").exitCode).toBe(0);
    const checked = await report();
    expect(checked.status).toBe("verified");
    expect(checked.converted.pageGrades.lossy).toBe(1);
    expect(checked.verification.projects).toEqual({ FHIR: 10, UP: 1, PSS: 2, HTA: 3 });
    expect(checked.verification.workspace.foundTasks).toBe(16);
    expect(checked.verification.jiraEvents.ballotLinkEvents).toBe(15);
    expect(checked.verification.pss).toEqual({ subtasks: 1, parents: 1 });
    expect(JSON.stringify(checked)).not.toContain("private-fixture-content");
    expect(run("begin").exitCode).toBe(0);
    await Bun.write(join(data, "jira/jira.db-wal"), "changed");
    expect(run("finish").exitCode).toBe(1);
    expect((await report()).status).toBe("source changed");
    expect(run("failed").exitCode).toBe(0);
    expect((await report()).status).toBe("source changed");
    expect(run("begin").exitCode).toBe(0);
    expect(run("failed").exitCode).toBe(0);
    expect((await report()).status).toBe("failed");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("conversion gaps distinguish files, image references and unavailable Jira dependencies", () => {
  const report = {
    pages: 1, templates: 0, comments: 0, images: 0,
    pageGrades: { exact: 0, approximate: 0, lossy: 1, dropped: 0 },
    perPage: [{ title: "private", attachments: 2 }],
    elements: [{what:"image:link-only",count:3,details:["private"]},{what:"attachment:missing",count:1}],
    jira: {
      jqlTables: {total: 10, exact: 1, approximate: 1, untranslated: 8},
      untranslated: [
        {jql:"private (This saved Jira filter was not exported)",tables:3},
        {jql:"private (project PRIVATE is not mirrored)",tables:2},
        {jql:"private (issueFunction has no Stoke field)",tables:1},
        {jql:"private (Stoke cannot reproduce this saved Jira filter)",tables:1},
        {jql:"private (something else)",tables:1}
      ]
    }
  };
  const summary=conversion(report);
  expect(summary.queryGaps).toEqual({absentFilter:3,absentProject:2,unsupportedFunction:1,unsupportedFilter:1,other:1});
  expect(summary.attachments).toMatchObject({listedFiles:2,inlineImagesLinkOnly:3,fileReferencesMissing:1});
  expect(JSON.stringify(summary)).not.toMatch(/private/i);
  report.jira.untranslated[0].tables=8;
  expect(()=>conversion(report)).toThrow("exceed total");
});
