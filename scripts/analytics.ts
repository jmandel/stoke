import { revisionView } from "../src/analytics/revisions";
import { countsView } from "../src/analytics/counts";
import { mkdir, rename, rm, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { views } from "../src/analytics/catalog";
import { activityReport } from "../src/analytics/history";
import { canonical, definition, projector } from "../src/analytics/project";
import { extract as hapiExtract } from "../src/analytics/extract";
import { reports } from "../src/analytics/reports";

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--engine"))
  throw Error("Usage: bun scripts/analytics.ts [--engine]");
const extract: typeof hapiExtract = args.length ? async (start, visit) => {
  const dsn = process.env.STOKE_ENGINE_DSN;
  if (!dsn) throw Error("--engine requires STOKE_ENGINE_DSN");
  const { extract: nativeExtract } = await import("../src/engine/analytics");
  const db = new Bun.SQL(dsn);
  try {
    await nativeExtract(db, start, visit);
  } finally {
    await db.close();
  }
} : hapiExtract;

if (!process.env.STOKE_ANALYTICS_DIR)
  throw Error("Set STOKE_ANALYTICS_DIR to the private build directory for this public demo");
process.umask(0o077);
const root = resolve(process.env.STOKE_ANALYTICS_DIR);
const generation = Date.now().toString() + "-" + crypto.randomUUID().slice(0, 8);
const dir = root + "/building-" + generation;
await mkdir(root, { recursive: true });
await mkdir(dir);
const log = (...v: any[]) => console.log(new Date().toISOString(), ...v);
const defs = [...views, revisionView, countsView];
const names = new Set<string>();
const ident = (s: string) => {
  if (!/^[a-z][a-z0-9_]*$/.test(s)) throw Error("Invalid column " + s);
  return '"' + s + '"';
};
const write = (path: string, v: unknown) => Bun.write(dir + "/" + path, JSON.stringify(v, null, 2));
function sql(script: string) {
  const p = Bun.spawnSync(
    [
      "duckdb",
      "-batch",
      "-no-init",
      "-bail",
      "-json",
      "tables.db",
      "-c",
      "SET TimeZone='UTC'; SET threads=1; SET memory_limit='1GB'; SET preserve_insertion_order=false; SET temp_directory='spill'; " +
        script,
    ],
    { cwd: dir }
  );
  if (p.exitCode) throw Error("DuckDB build failed: " + p.stderr.toString().split("\n")[0].slice(0, 140));
  return p.stdout.toString();
}
async function build() {
  const perType = new Map<string, ((r: any, past: boolean) => void)[]>();
  const writers = defs.map((v) => {
    ident(v.name);
    if (names.has(v.name)) throw Error("Duplicate view " + v.name);
    names.add(v.name);
    const w = Bun.file(dir + "/" + v.name + ".jsonl").writer({ highWaterMark: 65536 });
    const project = projector(v);
    const emit = (row: any) => {
      w.write(JSON.stringify(row) + "\n");
    };
    const fs = perType.get(v.resource) || [];
    fs.push((r, past) => {
      if (!past || ("history" in v && v.history)) project(r, emit);
    });
    perType.set(v.resource, fs);
    return w;
  });
  let snapshot = "",
    n = 0;
  await extract(
    (s) => {
      snapshot = s;
      log("Reading snapshot", s);
    },
    (r, past) => {
      for (const project of perType.get(r.resourceType) || []) project(r, past);
      if (++n % 200000 === 0) log(n, "inputs");
    }
  );
  for (const w of writers) await w.end();
  const prefix = "/analytics/files/" + generation + "/";
  const entries = [];
  for (const v of defs) {
    const fields = { ...v.columns, ...v.child };
    const cols = Object.keys(fields)
      .map((k) => ident(k) + " VARCHAR")
      .join(",");
    const input = v.name + ".jsonl";
    const load = (await stat(dir + "/" + input)).size
      ? `INSERT INTO "${v.name}" SELECT * FROM read_ndjson('${input}',columns={${Object.keys(fields)
          .map((k) => "'" + k + "':'VARCHAR'")
          .join(",")}});`
      : "";
    sql(`CREATE TABLE "${v.name}" (${cols});${load}`);
    await rm(dir + "/" + input);
    await write(v.name + ".json", definition(v));
    entries.push({
      name: v.name,
      resource: v.resource,
      columns: fields,
      title: v.title,
      description: v.description,
      canonical: canonical(v.name),
      parquet: prefix + v.name + ".parquet",
      definition: prefix + v.name + ".json",
    });
  }
  sql(`COPY (SELECT 'Composition/'||id FROM pages UNION ALL SELECT 'Task/'||id FROM issues) TO 'targets.txt' (FORMAT CSV, HEADER false);
       DELETE FROM source_revisions WHERE target NOT IN (SELECT 'Composition/'||id FROM pages);
       DELETE FROM issue_edits WHERE issue NOT IN (SELECT 'Task/'||id FROM issues);
       DELETE FROM ballot_links WHERE split_part(issue,'/_history/',1) NOT IN (SELECT 'Task/'||id FROM issues);
       DELETE FROM view_counts WHERE target NOT IN (SELECT 'Composition/'||id FROM pages UNION ALL SELECT 'Task/'||id FROM issues);
       DELETE FROM attendance WHERE page NOT IN (SELECT 'Composition/'||id FROM pages);
       DELETE FROM transitions WHERE issue NOT IN (SELECT 'Task/'||id FROM issues);
       DELETE FROM issue_votes WHERE issue NOT IN (SELECT 'Task/'||id FROM issues);
       DELETE FROM comments WHERE about NOT IN (SELECT 'Composition/'||id FROM pages UNION ALL SELECT 'Task/'||id FROM issues);`);
  const queries: (typeof reports[number] & { canonical: string; definition: string; parquet: string })[] = [];
  for (const q of [activityReport(snapshot), ...reports]) {
    const relatedArtifact = [...entries, ...queries]
      .filter((v) => new RegExp("\\b(?:from|join)\\s+" + v.name + "\\b", "i").test(q.sql))
      .map((v) => ({ type: "depends-on", resource: v.canonical, label: v.name }));
    const url = canonical(q.name, true);
    const ig = "http://hl7.org/fhir/uv/sql-on-fhir";
    await write(q.name + ".json", {
      resourceType: "Library",
      url,
      name: q.name,
      title: q.title,
      description: q.description,
      status: "active",
      meta: { profile: [ig + "/StructureDefinition/SQLQuery"] },
      type: { coding: [{ system: ig + "/CodeSystem/LibraryTypesCodes", code: "sql-query" }] },
      relatedArtifact,
      content: [
        {
          contentType: "application/sql",
          data: Buffer.from(q.sql).toString("base64"),
          extension: [{ url: ig + "/StructureDefinition/sql-text", valueString: q.sql }],
        },
      ],
    });
    sql("CREATE VIEW " + ident(q.name) + " AS " + q.sql);
    queries.push({
      ...q,
      canonical: url,
      definition: prefix + q.name + ".json",
      parquet: prefix + q.name + ".parquet",
    });
  }
  for (const entry of [...entries, ...queries]) {
    const name = entry.name;
    const [{ rows }] = JSON.parse(
      sql(
        `COPY "${name}" TO '${name}.parquet' (FORMAT PARQUET, COMPRESSION ZSTD); SELECT count(*) AS "rows" FROM '${name}.parquet';`
      )
    );
    const bytes = (await stat(dir + "/" + name + ".parquet")).size;
    if (!rows && ["issues", "transitions", "pages"].includes(name))
      throw Error("Missing required data in " + name);
    Object.assign(entry, { rows, bytes });
    log(name, rows, bytes);
  }
  await write("catalog.json", { snapshot, generation, views: entries, reports: queries });
  await rename(dir, root + "/" + generation);
  await Bun.write(root + "/next-" + generation, generation);
  await rename(root + "/next-" + generation, root + "/current");
  const old = (await readdir(root))
    .filter((x) => /^\d{13}-[a-f0-9]{8}$/.test(x))
    .sort()
    .reverse()
    .slice(2);
  for (const name of old) await rm(root + "/" + name, { recursive: true, force: true });
}
try {
  await build();
} finally {
  await rm(dir, { recursive: true, force: true });
}
