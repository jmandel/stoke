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
    const path = name === "jira/jira.db.filters.json" && process.env.STOKE_JIRA_FILTERS
      ? process.env.STOKE_JIRA_FILTERS
      : name.startsWith("connectathon/") ? join(event, name.split("/")[1]) : join(data, name);
    if (name === "confluence/raw.db" && !existsSync(path)) continue;
    files[name] = await hash(path);
    if (name.endsWith(".db") && statSync(path + "-wal", { throwIfNoEntry: false })?.size)
      files[name + "-wal"] = await hash(path + "-wal");
  }
  for (const key of ["STOKE_IMAGE_INDEX", "STOKE_DOWNLOAD_INDEX", "STOKE_HISTORY_DB"]) {
    if (process.env[key]) files[key] = await hash(process.env[key]!);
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

// Counts only. A raw diagnostic can include filter text, names and URLs.
// Unknown diagnostics remain visible in "other" rather than disappearing.
function queryGaps(report: any, missing: number) {
  const totals = { absentFilter: 0, unsupportedFilter: 0, absentProject: 0, unsupportedFunction: 0, other: missing };
  for (const detail of report.jira.untranslated ?? []) {
    if (typeof detail?.jql !== "string") continue;
    const { tables } = counts(["tables"], detail);
    const message = detail.jql;
    if (message.endsWith("(This saved Jira filter was not exported)")) totals.absentFilter += tables;
    else if (message.endsWith("(Stoke cannot reproduce this saved Jira filter)")) totals.unsupportedFilter += tables;
    else if (/\(project [^()]+ is not mirrored\)$/.test(message)) totals.absentProject += tables;
    else if (/\(issueFunction has no Stoke field\)$/i.test(message)) totals.unsupportedFunction += tables;
    else continue;
    totals.other -= tables;
  }
  if (totals.other < 0) throw Error("Untranslated query counts exceed total");
  return totals;
}

function attachmentGaps(report: any) {
  // Files on a page, references in prose, and distinct imported Binaries
  // have different denominators. Do not subtract one from another.
  if (!Array.isArray(report.elements) || !Array.isArray(report.perPage)) return;
  const references = (what: string, grade?: string) => report.elements
    .filter((e: any) => e.what === what && (!grade || e.grade === grade))
    .reduce((n: number, e: any) => n + counts(["count"], e).count, 0);
  return {
    listedFiles: report.perPage.reduce((n: number, page: any) => n + counts(["attachments"],page).attachments, 0),
    filesLinkedExternally: references("attachment:link", "approximate"),
    fileReferencesMissing: references("attachment:missing"),
    inlineImagesEmbedded: references("image"),
    inlineImagesLinkOnly: references("image:link-only"),
    inlineImagesMissing: references("image:missing"),
    externalImageUrls: references("image:external"),
  };
}

export function conversion(report: any) {
  const tables = counts(["total", "exact", "approximate", "untranslated"], report.jira.jqlTables);
  if (tables.exact + tables.approximate + tables.untranslated !== tables.total)
    throw Error("Jira table totals disagree");
  return {
    ...counts(["pages", "templates", "comments", "images"], report),
    ...counts(["downloads","sourceVersions"], {downloads:report.downloads ?? 0,sourceVersions:report.sourceVersions ?? 0}),
    pageGrades: counts(["exact", "approximate", "lossy", "dropped"], report.pageGrades),
    tables,
    queryGaps: queryGaps(report, tables.untranslated),
    attachments: attachmentGaps(report),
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
      coverage: existsSync(join(out,"release/coverage.json")) ? await Bun.file(join(out,"release/coverage.json")).json() : undefined,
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
