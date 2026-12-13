import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { compositionToPage, draftComposition, publishedFrom } from "../src/wiki/model";
import { toText } from "../src/wiki/draft";

test("rerunning refresh after a publication race preserves local edits and open drafts", async () => {
  const dir = mkdtempSync(join(homedir(), "hobby/.agent-scratch/wiki-refresh-"));
  const local = "Composition/cf-1",
    open = "Composition/cf-2",
    clean = "Composition/cf-3",
    race = "Composition/cf-4";
  const source = async (version: number) => {
    for (const id of ["1", "2", "3", "4"]) {
      const page = {
        id,
        title: "Fixture " + id,
        space: { key: "TEST", name: "Test" },
        ancestors: [],
        restrictions: { read: { restrictions: { user: [], group: [] } } },
        body: { storage: { value: `<p>Revision ${version}</p>` } },
        version: {
          number: version,
          when: `2026-01-0${version}T12:00:00Z`,
          by: { userKey: "writer", displayName: "Source writer" },
        },
      };
      await Bun.write(join(dir, "pages", id + ".json"), JSON.stringify(page), { createPath: true });
    }
  };
  const run = async (records: Record<string, any>, concurrent?: { url: string; page: any }) => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/wiki-refresh.ts"),
        "http://127.0.0.1:0/fhir",
        "--export",
        dir,
        "--imported",
        "2026-02-01",
      ],
      { stdin: Buffer.from(JSON.stringify({ records, concurrent })) },
    );
    if (concurrent) {
      expect(proc.exitCode).not.toBe(0);
      expect(proc.stderr.toString()).toContain("transaction failed (HTTP 412)");
    } else if (proc.exitCode !== 0) throw Error(proc.stderr.toString());
    return Bun.file(join(dir, "mock.json")).json();
  };
  const draft = (p: any) => ({
    ...draftComposition(p, { title: p.title, sections: [{ markdown: "Local notes" }] }),
    meta: { versionId: "1" },
  });
  const publish = (p: any) => ({
    ...publishedFrom(p, draft(p), "local-user", "2026-01-03T09:00:00Z"),
    meta: { versionId: "2" },
  });
  try {
    await source(1);
    const { records } = await run({});
    expect(records[clean].meta.versionId).toBe("1");
    records[local] = publish(records[local]);
    records[open + "-draft"] = draft(records[open]);
    const concurrent = { url: race, page: publish(records[race]) };
    await source(2);
    const failed = await run(records, concurrent);
    expect(failed.transactions).toEqual([]);
    expect(failed.records).toEqual({ ...records, [race]: concurrent.page });
    const retry = await run(failed.records);
    expect(retry.transactions).toEqual([[clean, "Provenance"]]);
    expect(retry.records[clean].meta.versionId).toBe("2");
    expect(toText(compositionToPage(retry.records[clean]))).toContain("Revision 2");
    expect(retry.records).toEqual({ ...failed.records, [clean]: retry.records[clean] });
    expect((await run(retry.records)).transactions).toEqual([]);
    // Once the open draft is discarded, its untouched published page can advance.
    delete retry.records[open + "-draft"];
    const resumed = await run(retry.records);
    expect(resumed.transactions).toEqual([[open, "Provenance"]]);
    expect(toText(compositionToPage(resumed.records[open]))).toContain("Revision 2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
