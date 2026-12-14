import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { freeze, releaseFilters } from "./demo-release";
import { coverage } from "./history-coverage";

test("release resolves only public dependencies of eligible queries", () => {
  const records = {
    10: { status: 200, shared: true, jql: "filter=20 and filter=30" },
    20: { status: 200, shared: true, jql: "filter=10" },
    30: { status: 200, shared: false, jql: "private" },
    40: { status: 200, shared: true, jql: "unrelated" },
  };
  expect(
    releaseFilters({ base: "existing" }, records, new Set(["10"]))
  ).toEqual({ base: "existing", 10: records[10].jql, 20: "filter=10" });
});
test("source bodies, analytics and coverage use the same fixed inventory", () => {
  const dir = mkdtempSync(process.env.HOME + "/hobby/.agent-scratch/release-");
  const db = new Database(dir + "/archive.db");
  try {
    db.exec(
      "create table pages(id integer primary key,space_key text,version_number integer,version_when text,is_deleted integer);insert into pages values(1,'FHIRI',4,'2025-03-01',0);create table revisions(page,version,status,data)"
    );
    const body = Bun.zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          id: 1,
          version: { number: 3, when: "2025-02-01" },
          space: "FHIRI",
          body: { value: "<p>v3</p>" },
        })
      )
    );
    db.query(
      "insert into revisions values(1,3,200,?),(1,2,204,null),(2,3,200,null)"
    ).run(body);
    const pages = [{ id: 1, space_key: "FHIRI", version_number: 4 }];
    const frozen = dir + "/snapshot.db";
    const index = freeze(
      dir + "/archive.db",
      frozen,
      pages,
      dir + "/archive.db"
    );
    db.exec("insert into revisions values(1,1,404,null)");
    expect(index.map((x) => x.slice(0, 3))).toEqual([
      [1, 4, "snapshot"],
      [1, 3, "recovered"],
      [1, 2, "missing"],
    ]);
    expect(coverage(pages, frozen)).toMatchObject({
      earlier: 3,
      pending: 1,
      verified: 1,
      unavailable: 1,
    });
    expect(coverage(pages, dir + "/archive.db").pending).toBe(0);
    expect(() =>
      freeze(
        dir + "/archive.db",
        dir + "/bad.db",
        [{ ...pages[0], space_key: "FMG" }],
        dir + "/archive.db"
      )
    ).toThrow();
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

import { loadIndex } from "./load-revision-index";
test("a refresh uses FHIR order across batch boundaries and refuses changed source rows", async () => {
  const store = new Map();
  const request = async (url: string, init?: RequestInit) => {
    const old = store.get(url);
    if (!init)
      return old ? Response.json(old) : new Response(null, { status: 404 });
    if (old) expect((init.headers as any)["If-Match"]).toBe('W/"1"');
    store.set(url, {
      ...JSON.parse(String(init.body)),
      meta: { versionId: "1" },
    });
    return new Response(null, { status: 200 });
  };
  const rows = Array.from({ length: 501 }, (_, i) => [
    i + 1,
    1,
    "snapshot",
    "2026-01-01T00:00:00.000Z",
  ]);
  expect(await loadIndex(rows, request)).toBe(2);
  expect(await loadIndex([...rows].reverse(), request)).toBe(0);
  expect(await loadIndex([[2, 2, "missing", null], ...rows], request)).toBe(1);
  await expect(loadIndex(rows, request)).rejects.toThrow("conflict");
});

import { downloadPolicy, extension, planDownloads } from "./attachment-policy";

test("rank before size filtering, rotate spaces, exclude inline duplicates", () => {
  const inventory = ["a", "a", "b", "c", "d", "d"].map((space, i) => ({
    key: String(i),
    space,
    ext: i < 4 ? "png" : "pdf",
    size: i === 3 ? 500000 : 499999,
  }));
  const { coverage, ordered } = planDownloads(inventory, new Set(["1"]), {
    inlineImages: "all",
    maxFileBytes: 20000000,
    otherFiles: { bytesBelow: 500000, priorityPerExtension: 2 },
  });
  expect(coverage).toEqual([
    { ext: "png", total: 4, belowLimit: 2, aboveLimit: 0 },
    { ext: "pdf", total: 2, belowLimit: 2, aboveLimit: 0 },
  ]);
  expect(ordered.map((x) => x.key)).toEqual(["0", "4", "2", "5"]);
  expect(extension("Minutes.v1.JSON")).toBe("json");
  expect(extension("v.2")).toBe("");
});

test("a policy override changes the cutoff and rejects invalid limits", async () => {
  const dir = mkdtempSync(process.env.HOME + "/hobby/.agent-scratch/policy-");
  try {
    const path = dir + "/rules.json";
    for (const bytesBelow of [900000, -1, 999999999]) {
      await Bun.write(
        path,
        JSON.stringify({
          inlineImages: "all",
          maxFileBytes: 20000000,
          otherFiles: {
            bytesBelow,

            priorityPerExtension: 8,
          },
        })
      );
      if (bytesBelow === 900000)
        expect(downloadPolicy(path).otherFiles.bytesBelow).toBe(900000);
      else expect(() => downloadPolicy(path)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

import { stageFiles,selectDemoFiles } from "./release-files";
test("cross-page inline images survive the download cutoff and renderer limits", async () => {
  const dir = mkdtempSync(process.env.HOME + "/hobby/.agent-scratch/inline-");
  const path = dir + "/source.db";
  const db = new Database(path);
  try {
    db.exec(`create table pages(id integer,space_key text,title text,is_deleted integer,body_storage text);
    insert into pages values(1,'WG','Index',0,'<ac:image><ri:attachment ri:filename="chart.png"><ri:page ri:content-title="Minutes"/></ri:attachment></ac:image>'),(2,'WG','Minutes',0,'');
    create table attachments(id integer,page_id integer,space_key text,title text,media_type text,file_size integer,version_number integer);
    insert into attachments values(42,2,'WG','chart.png','image/png',9000000,3)`);
    const report = stageFiles(
      path,
      [1, 2].map((id) => ({ id, space_key: "WG" })),
      dir
    );
    expect(report.images).toBe(1);
    expect(report.unsupported).toBe(1);
    expect(report.sample).toBe(0);
    expect((await Bun.file(dir + "/wanted.json").json())[0].page).toBe("2");
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("every extension can exceed the soft cutoff up to the inclusive hard cap", () => {
  const inventory = [20000001, 20000000, 500001, 500000, 3, 21000000].map(
    (size, i) => ({
      size,
      key: String(i),
      ext: i < 4 ? "mov" : i === 4 ? "pdf" : "mp3",
      space: "WG",
    })
  );
  const { ordered, coverage } = planDownloads(inventory, new Set(), {
    inlineImages: "all",
    maxFileBytes: 20000000,
    otherFiles: { bytesBelow: 500000, priorityPerExtension: 3 },
  });
  expect(ordered.map((x) => x.size)).toEqual([500000, 3, 500001, 20000000]);
  expect(coverage.find((x) => x.ext === "mp3")?.aboveLimit).toBe(0);
});

test("demo limits apply to reviewed payloads, preserve page groups and respect review order", () => {
  const rows = ["A", "B", "B", "C", "D"].map((page, i) => ({
    page,
    sha256: String(i),
    size: 2,
  }));
  const hashes = new Set(["1", "2", "0", "3"]);
  expect(selectDemoFiles(rows, hashes, { bytes: 4, count: 5 })).toEqual({
    selected: rows.slice(1, 3),
    bytes: 4,
  });
  expect(
    selectDemoFiles(rows, hashes, { bytes: 3, count: 5 }).selected
  ).toEqual([rows[0]]);
  expect(
    selectDemoFiles(rows, hashes, { bytes: 50, count: 1 }).selected
  ).toEqual([rows[0]]);
  expect(
    selectDemoFiles(rows, hashes, { bytes: 50, count: 50 }).selected
  ).not.toContain(rows[4]);
  expect(
    selectDemoFiles(rows, hashes, { bytes: 0, count: 50 }).selected
  ).toEqual([]);
});
