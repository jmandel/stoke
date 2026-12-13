import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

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
        pageGrades: { exact: 4, lossy: 1 },
        perPage: [{ title: "excluded" }],
        jira: { jqlTables: { exact: 3, total: 3 }, untranslated: ["excluded"] },
      }),
    );
    expect(run("finish").exitCode).toBe(0);
    const checked = await report();
    expect(checked.status).toBe("verified");
    expect(checked.converted.pageGrades.lossy).toBe(1);
    expect(JSON.stringify(checked)).not.toContain("excluded");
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
