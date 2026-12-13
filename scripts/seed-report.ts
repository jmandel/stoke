// Local operator evidence only. Never copy titles, per-page notes or queries into the summary.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import { demoSpaces, rehearsal } from "./demo-target";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
async function hash(path: string) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest("hex");
}

export async function snapshot(data: string, event: string) {
  const files: Record<string, string> = {};
  for (const name of [
    "confluence/data.db",
    "confluence/raw.db",
    "jira/jira.db",
    "jira/jira.db.filters.json",
    "connectathon/event.json",
    "connectathon/templates.json",
    "connectathon/tracks.json",
  ]) {
    const path = name.startsWith("connectathon/") ? join(event, name.split("/")[1]) : join(data, name);
    if (name === "confluence/raw.db" && !existsSync(path)) continue;
    files[name] = await hash(path);
    if (name.endsWith(".db") && statSync(path + "-wal", { throwIfNoEntry: false })?.size)
      files[name + "-wal"] = await hash(path + "-wal");
  }
  return { id: digest(JSON.stringify(files)), files };
}

export function conversion(report: any) {
  const { pages, templates, comments, images, pageGrades, jira } = report;
  const { total, exact, approximate, untranslated } = jira.jqlTables;
  return { pages, templates, comments, images, pageGrades, tables: { total, exact, approximate, untranslated } };
}

if (import.meta.main) {
  const [phase, out, data, event, mode] = Bun.argv.slice(2);
  const path = join(out, "summary.json");
  const save = async (record: unknown) => {
    await Bun.write(path + ".new", JSON.stringify(record, null, 2) + "\n");
    renameSync(path + ".new", path);
  };
  if (phase === "begin") {
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", ...args])
        .stdout.toString()
        .trim();
    const revision = git("rev-parse", "HEAD") || undefined;
    const converter = {
      revision,
      dirty: revision ? !!git("status", "--porcelain", "--", "scripts", "src", "bun.lock") : undefined,
      exporter: await hash(join(data, "../confluence/export-port.ts")),
      porter: await hash("scripts/port-confluence.ts"),
    };
    await save({
      started: new Date().toISOString(),
      mode,
      rehearsal,
      spaces: demoSpaces,
      converter,
      source: await snapshot(data, event),
      status: "running",
    });
  } else if (phase === "finish" || phase === "failed") {
    const run = await Bun.file(path).json();
    if (run.status !== "running") process.exit(0);
    const passed = phase === "finish";
    const stable = passed ? (await snapshot(data, event)).id === run.source.id : undefined;
    const linked = join(out, "pages-linked.json");
    const converted = existsSync(linked) ? conversion(await Bun.file(linked).json()) : undefined;
    const status = !passed ? "failed" : !stable ? "source changed" : !converted ? "missing report" : "verified";
    await save({ ...run, finished: new Date().toISOString(), status, converted });
    if (passed && status !== "verified") throw new Error("Seed verification incomplete: " + status);
  } else throw new Error("Unknown seed-report phase");
}
