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

// Each passing check writes only its own aggregate counts. An interrupted
// verification cannot be mistaken for a successful run. Never parse stdout.
const fields = {
  projects: ["FHIR", "HTA", "PSS", "UP"],
  workspace: [
    "expectedTasks",
    "foundTasks",
    "excludedKeys",
    "localEdits",
    "pssSubtasks",
    "expectedPages",
    "foundPages",
    "tracks",
  ],
  jiraEvents: ["meetingFieldChanges", "supplementalStatusMoves", "ballotLinkEvents", "issuesWithBallotLinks"],
  pss: ["subtasks", "parents"],
} as const;
type Check = keyof typeof fields;
function counts(keys: readonly string[], input: Record<string, number>) {
  return Object.fromEntries(
    keys.map((key) => {
      const value = input?.[key];
      if (!Number.isSafeInteger(value) || value < 0) throw Error("Missing or invalid verification count: " + key);
      return [key, value];
    }),
  );
}
export async function recordCheck<K extends Check>(
  name: K,
  values: Record<(typeof fields)[K][number], number>,
  out = process.env.STOKE_VERIFICATION_DIR,
) {
  if (out)
    await Bun.write(join(out, "verified-" + name + ".json"), JSON.stringify(counts(fields[name], values)) + "\n");
}
async function verification(out: string) {
  const results: Partial<Record<Check, Record<string, number>>> = {};
  for (const name of Object.keys(fields) as Check[]) {
    const file = Bun.file(join(out, "verified-" + name + ".json"));
    if (await file.exists()) results[name] = counts(fields[name], await file.json());
  }
  return results;
}

export function conversion(report: any) {
  return {
    ...counts(["pages", "templates", "comments", "images"], report),
    pageGrades: counts(["exact", "approximate", "lossy", "dropped"], report.pageGrades),
    tables: counts(["total", "exact", "approximate", "untranslated"], report.jira.jqlTables),
  };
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
    const checks = await verification(out);
    const complete = Object.keys(checks).length === Object.keys(fields).length;
    let status = "verified";
    if (!passed) status = "failed";
    else if (!stable) status = "source changed";
    else if (!converted) status = "missing report";
    else if (!complete) status = "missing checks";
    await save({ ...run, finished: new Date().toISOString(), status, converted, verification: checks });
    if (passed && status !== "verified") throw new Error("Seed verification incomplete: " + status);
  } else throw new Error("Unknown seed-report phase");
}
